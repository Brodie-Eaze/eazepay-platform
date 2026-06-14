-- Wave 1 — DS/ML data-capture substrate (decision_events).
--
-- One immutable, append-only row per /v1/decide call: the allow-listed
-- feature vector (PII-key-free + prohibited-basis-free), eligibility results,
-- propensity + signed contributions, disposition/offers/reason-codes, the
-- version pins the decision ran under, a REFERENCE to the encrypted
-- HighsaleSnapshot (raw bureau PII never re-stored), and a NULLABLE outcome
-- label filled later by the funding/repayment labelling job.
--
-- Purely additive: one CREATE TABLE + indexes + two FKs (decision_records,
-- highsale_snapshots). No ALTER/DROP/TRUNCATE. Sorts after
-- 20260601_decision_engine_p7b which created decision_records.

CREATE TABLE "decision_events" (
  "id"                       UUID                  NOT NULL DEFAULT gen_random_uuid(),
  -- FK → decision_records.id. UNIQUE: one capture row per decision (append-only).
  "decision_id"              UUID                  NOT NULL,
  "application_id"           UUID                  NOT NULL,
  "merchant_id"              UUID,
  -- FK → highsale_snapshots.id. Raw bureau PII stays sealed there; this only
  -- references it. NULL on a portal-signal run with no soft-pull snapshot.
  "highsale_snapshot_id"     UUID,

  -- Allow-listed, fair-lending-asserted feature vector — the column DS trains
  -- on. PII-key-free + prohibited-basis-free by construction (12 CFR 1002.6).
  "feature_vector_json"      JSONB                 NOT NULL,
  "feature_schema_version"   INTEGER               NOT NULL,

  -- Version pins: same input + these reproduce the decision (SR 11-7).
  "config_version"           TEXT                  NOT NULL,
  "engine_version"           JSONB                 NOT NULL,

  -- Per-lender eligibility results (included flag + honest internal/Reg B code).
  "eligibility_results_json" JSONB                 NOT NULL,

  -- Propensity (0..100) + the signed per-factor breakdown (explainable).
  "propensity_score"         INTEGER               NOT NULL,
  "score_contributions_json" JSONB                 NOT NULL,

  -- Aggregated consumer disposition (ADR-0032) + the decision detail blobs.
  "disposition"              "DecisionDisposition" NOT NULL,
  "offers_json"              JSONB                 NOT NULL,
  "reason_codes_json"        JSONB                 NOT NULL,
  "incomplete_fields_json"   JSONB                 NOT NULL,

  -- Outcome label — NULL at decide time; filled by the labelling job keyed on
  -- decision_id. The authoritative money lives in the funding ledger; these
  -- are denormalised training labels.
  "outcome_status"          TEXT,
  "outcome_at"              TIMESTAMPTZ,
  "funded_amount_cents"     BIGINT,

  "event_schema_version"    INTEGER               NOT NULL,
  "created_at"              TIMESTAMPTZ           NOT NULL DEFAULT now(),

  CONSTRAINT "decision_events_pkey"            PRIMARY KEY ("id"),
  CONSTRAINT "decision_events_decision_id_key" UNIQUE      ("decision_id"),
  CONSTRAINT "decision_events_decision_id_fkey"
    FOREIGN KEY ("decision_id") REFERENCES "decision_records" ("id") ON DELETE CASCADE,
  -- SET NULL (not CASCADE): a snapshot purge must not delete the analytics
  -- row; the feature vector + label survive even after the encrypted PII is
  -- gone, so the model substrate is durable across retention sweeps.
  CONSTRAINT "decision_events_highsale_snapshot_id_fkey"
    FOREIGN KEY ("highsale_snapshot_id") REFERENCES "highsale_snapshots" ("id") ON DELETE SET NULL
);

-- DS query patterns: time-window training pulls, per-config cohorts,
-- disposition cohorts, label-join (where outcome filled), per-application.
CREATE INDEX "decision_events_created_at_idx"
  ON "decision_events" ("created_at");

CREATE INDEX "decision_events_config_version_created_at_idx"
  ON "decision_events" ("config_version", "created_at");

CREATE INDEX "decision_events_disposition_created_at_idx"
  ON "decision_events" ("disposition", "created_at");

CREATE INDEX "decision_events_application_id_idx"
  ON "decision_events" ("application_id");

CREATE INDEX "decision_events_outcome_status_outcome_at_idx"
  ON "decision_events" ("outcome_status", "outcome_at");

-- ───────────────────────────────────────────────────────────────────────────
-- decision_features_v1 — the flat, ML-friendly TRAINING view.
--
-- Flattens one decision_events row into ONE row of feature columns + the
-- (nullable) label, so DS can `SELECT * FROM decision_features_v1` and feed it
-- straight into a training pipeline without parsing JSON. The feature columns
-- are projected out of feature_vector_json via the JSONB `->>` operator and
-- cast; the label columns come straight off the row. Versioned (`_v1`): a
-- feature-schema change ships a `_v2` view rather than mutating this one, so
-- existing pipelines never break silently.
-- ───────────────────────────────────────────────────────────────────────────
CREATE VIEW "decision_features_v1" AS
SELECT
  e."id"                                                      AS decision_event_id,
  e."decision_id",
  e."application_id",
  e."merchant_id",
  e."highsale_snapshot_id",
  e."feature_schema_version",
  e."config_version",
  e."created_at",

  -- Flattened feature columns (allow-listed; no PII, no prohibited basis).
  e."feature_vector_json"->>'tier'                            AS tier,
  (e."feature_vector_json"->>'ficoBand')::INTEGER             AS fico_band,
  (e."feature_vector_json"->>'dti')::DOUBLE PRECISION         AS dti,
  (e."feature_vector_json"->>'openTradelines')::INTEGER       AS open_tradelines,
  (e."feature_vector_json"->>'approvabilityPct')::INTEGER     AS approvability_pct,
  (e."feature_vector_json"->>'amountCents')::BIGINT           AS amount_cents,
  (e."feature_vector_json"->>'annualIncomeCents')::BIGINT     AS annual_income_cents,
  e."feature_vector_json"->>'state'                           AS state,
  e."feature_vector_json"->>'brand'                           AS brand,
  (e."feature_vector_json"->>'priorApprovalRate')::DOUBLE PRECISION   AS prior_approval_rate,
  (e."feature_vector_json"->>'priorIsQualified')::BOOLEAN             AS prior_is_qualified,
  (e."feature_vector_json"->>'priorConfidenceScore')::DOUBLE PRECISION AS prior_confidence_score,

  -- Decision outputs DS may use as auxiliary signals / cohort keys.
  e."propensity_score",
  e."disposition",

  -- The supervised label (NULL until the labelling job fills it).
  e."outcome_status",
  e."outcome_at",
  e."funded_amount_cents",
  -- Convenience binary target: did it fund? NULL while unlabelled.
  CASE
    WHEN e."outcome_status" IS NULL THEN NULL
    ELSE (e."outcome_status" = 'funded')
  END                                                         AS label_funded
FROM "decision_events" e;

-- ───────────────────────────────────────────────────────────────────────────
-- export_cursors — the warehouse-export watermark.
--
-- One row per export STREAM (keyed by `name`), holding the last fully-exported
-- DecisionEvent's (created_at, id). The job reads rows strictly past this and
-- upserts it AFTER the object write lands (ON CONFLICT (name) DO UPDATE), so a
-- crashed/retried run resumes from the last durable page — never skips, never
-- double-counts. Generic (a `name` per stream) so future jobs reuse it.
-- ───────────────────────────────────────────────────────────────────────────
CREATE TABLE "export_cursors" (
  "name"            TEXT        NOT NULL,
  "last_created_at" TIMESTAMPTZ NOT NULL,
  "last_id"         UUID        NOT NULL,
  "updated_at"      TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT "export_cursors_pkey" PRIMARY KEY ("name")
);
