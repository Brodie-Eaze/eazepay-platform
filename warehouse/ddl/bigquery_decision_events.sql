-- ============================================================================
-- decision_events — BigQuery external table over the JSONL export.
-- ============================================================================
--
-- SOURCE OF TRUTH (field-for-field):
--   services/orchestration/src/decision/engine/warehouse-export.ts
--     → interface DecisionEventExportRow   (the EXACT JSONL object shape)
--   services/orchestration/src/decision/engine/decision-event.ts
--     → FeatureVector / EligibilityResult / ScoreContribution /
--       DecisionEventOffer / DecisionOutcomeLabel / EngineVersionPins
--
-- EXPORT FORMAT: newline-delimited JSON (JSONL / NDJSON), one DecisionEvent per
--   line, content-type `application/x-ndjson` (warehouse-export.ts). BigQuery
--   reads it with OPTIONS(format = 'NEWLINE_DELIMITED_JSON'). NOT Parquet.
--
-- SCHEMA VERSIONS THIS DDL TARGETS:
--   FEATURE_SCHEMA_VERSION = 1   (feature-vector.ts:38)
--   eventSchemaVersion     = 1   (decision-event.ts DECISION_EVENT_SCHEMA_VERSION)
--   A feature-schema bump ships a NEW upstream view; re-issue this as a `_v2`
--   external table rather than mutating it.
--
-- FAIR-LENDING (ECOA / Reg B, 12 CFR 1002.6): the feature surface is
--   allow-listed and carries NO prohibited-basis column. They are structurally
--   unreachable upstream (feature-vector.ts assertFeatureVectorFairLending).
--
-- PII: raw bureau PII is NEVER in this table. `highsaleSnapshotId` is the only
--   reference to the SEALED soft-pull vault (a UUID) — never decrypt it for
--   training. The allow-listed feature columns ARE the trainable projection.
--
-- ⚠️ CROSS-CLOUD CAVEAT (read first):
--   The export lands in **AWS S3** (`s3://<WAREHOUSE_S3_BUCKET>/decision-events/v1/`).
--   BigQuery's native external tables read from **GCS**, not S3. So this variant
--   assumes ONE of:
--     (a) the JSONL is MIRRORED to a GCS bucket (e.g. a Storage Transfer Service
--         or a small sync job copies `s3://.../decision-events/v1/*.jsonl`
--         → `gs://<WAREHOUSE_GCS_BUCKET>/decision-events/v1/*.jsonl`); OR
--     (b) you use **BigQuery Omni** with a BigLake connection that reads S3
--         directly (Omni is region-restricted and a separate setup — see the
--         BigLake/S3 connection variant at the bottom of this file).
--   On AWS-only infra, the Athena variant (athena_decision_events.sql) is the
--   simpler, zero-copy, RECOMMENDED path. Use BigQuery only if your warehouse
--   already lives in GCP.
-- ============================================================================

-- ── VARIANT A — GCS-mirrored JSONL (the common case) ────────────────────────
-- Assumes the S3 export has been mirrored to GCS. Schema is declared inline so
-- nested STRUCT/ARRAY fields are typed (BigQuery autodetect on JSON is lossy
-- for nullable nested fields; an explicit schema is safer for a training table).

CREATE OR REPLACE EXTERNAL TABLE `<GCP_PROJECT>.<BQ_DATASET>.decision_events`
(
  -- ── Identity / join keys (monitoring-only; never features) ───────────────
  decisionId           STRING,    -- FK → decision_records.id; the label-join key
  applicationId        STRING,
  merchantId           STRING,    -- nullable; TENANT partition — always scope by this
  highsaleSnapshotId   STRING,    -- nullable; ref into the SEALED PII vault — never decrypt

  -- ── Self-describing schema versions ──────────────────────────────────────
  featureSchemaVersion INT64,
  eventSchemaVersion   INT64,
  configVersion        STRING,    -- engine-behaviour cohort key (SR 11-7)

  -- ── The allow-listed feature vector (nested; PII-free + prohibited-free) ──
  featureVector STRUCT<
    featureSchemaVersion INT64,
    tier                 STRING,   -- 'A'..'D'
    ficoBand             INT64,    -- nullable
    dti                  FLOAT64,  -- nullable; [0,1]
    openTradelines       INT64,    -- nullable
    approvabilityPct     INT64,    -- nullable; whole percent
    amountCents          INT64,    -- JSON number, bounded << 2^53 (ADR-0012)
    annualIncomeCents    INT64,    -- 0 == "no income signal", NOT "low income"
    state                STRING,   -- 2-letter US state (proxy risk)
    brand                STRING,   -- tradepay|medpay|coachpay|direct
    priorApprovalRate    FLOAT64,  -- nullable; HighSale prior [0,1]
    priorIsQualified     BOOL,     -- nullable; HighSale prior
    priorConfidenceScore FLOAT64   -- nullable; HighSale prior [0,1]
  >,

  -- ── Version pins (EngineVersionPins; reproduce the decision, SR 11-7) ─────
  engineVersion STRUCT<
    policyVersion              STRING,
    ruleVersion                STRING,
    scorerVersion              STRING,
    effectiveCatalogSnapshotId STRING
  >,

  -- ── Per-lender eligibility results (EligibilityResult[]) ──────────────────
  eligibilityResults ARRAY<STRUCT<
    lenderId       STRING,
    included       BOOL,
    reasonCode     STRING,   -- internal knockout code when excluded; null when included
    regBReasonCode STRING    -- Reg B code when excluded AND adverse; else null
  >>,

  -- ── Scoring (served propensity + its signed, explainable factors) ─────────
  propensityScore      INT64,      -- 0..100; LEAKAGE if used as a model input
  scoreContributions ARRAY<STRUCT<
    factor      STRING,   -- fico_above_floor|dti_penalty|open_tradelines|highsale_approvability|amount_over_penalty
    deltaScaled INT64     -- signed; negative = penalty
  >>,

  -- ── Decision outcome (cohort keys) ───────────────────────────────────────
  disposition          STRING,     -- OFFERS | INCOMPLETE | ADVERSE_ACTION | NO_OFFER
  offers ARRAY<STRUCT<
    lenderId          STRING,
    rank              INT64,
    estimatedAprBps   INT64,
    estimatedMaxCents INT64,
    propensityScore   INT64
  >>,
  reasonCodes          ARRAY<STRING>,   -- RegBReasonCode[]
  incompleteFields     ARRAY<STRING>,   -- IncompleteField[]

  -- ── Capture time (watermark / time-window dimension) ─────────────────────
  createdAt            STRING,     -- ISO-8601 UTC

  -- ── Supervised label (nullable; filled async — labels lag capture) ───────
  outcome STRUCT<
    outcomeStatus     STRING,   -- funded|declined_post_offer|abandoned|charged_off|repaid|delinquent
    outcomeAt         STRING,   -- ISO-8601 UTC
    fundedAmountCents INT64     -- funded principal cents, or null when not funded
  >
)
OPTIONS (
  format = 'NEWLINE_DELIMITED_JSON',
  uris   = ['gs://<WAREHOUSE_GCS_BUCKET>/decision-events/v1/*.jsonl'],
  ignore_unknown_values = TRUE,
  description = 'EazePay decision-engine DecisionEvent capture (feature_schema_version=1, event_schema_version=1). Allow-listed, prohibited-basis-free, no raw PII. JSONL mirrored from s3://<WAREHOUSE_S3_BUCKET>/decision-events/v1/.'
);

-- ----------------------------------------------------------------------------
-- PARTITIONING — HONEST CAVEAT.
-- The export key (warehouse-export.ts) is:
--     decision-events/v1/<firstCreatedAt>_<batchHash>.jsonl
-- The capture date is in the FILE NAME, not a partition FOLDER. BigQuery
-- hive-partitioning needs a `key=value/` path segment. With the current flat
-- key there is no folder to prune on, so a query over `uris=[.../*.jsonl]`
-- scans all objects. RECOMMENDED future change (owned by the export job, NOT
-- this DDL): write `decision-events/v1/dt=YYYY-MM-DD/...jsonl` and add:
--     hive_partition_uri_prefix = 'gs://<WAREHOUSE_GCS_BUCKET>/decision-events/v1'
--     require_hive_partition_filter = TRUE
-- to OPTIONS so `WHERE dt = '2026-06-15'` prunes. Until then, filter on
-- createdAt (keeps result sets small but does not prune file listing).
-- ----------------------------------------------------------------------------

-- ── VARIANT B — BigQuery Omni / BigLake reading S3 directly (no GCS mirror) ──
-- Requires a BigLake CONNECTION to AWS (Omni region) — a separate one-time
-- setup. Schema is identical to Variant A; only the connection + uris change.
-- Uncomment and fill in once the BigLake AWS connection exists.
--
-- CREATE OR REPLACE EXTERNAL TABLE `<GCP_PROJECT>.<BQ_DATASET>.decision_events`
-- WITH CONNECTION `<GCP_PROJECT>.<AWS_OMNI_REGION>.<BIGLAKE_S3_CONNECTION>`
-- OPTIONS (
--   format = 'NEWLINE_DELIMITED_JSON',
--   uris   = ['s3://<WAREHOUSE_S3_BUCKET>/decision-events/v1/*.jsonl'],
--   ignore_unknown_values = TRUE
-- );
-- (Declare the same inline schema as Variant A above.)
