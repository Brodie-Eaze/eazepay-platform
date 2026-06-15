-- ============================================================================
-- decision_events — Snowflake external table over the S3 JSONL export.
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
--   line, content-type `application/x-ndjson` (warehouse-export.ts). NOT Parquet.
--   Snowflake's FILE_FORMAT=(TYPE=JSON STRIP_OUTER_ARRAY=FALSE) reads NDJSON as
--   one VARIANT row per line.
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
-- PII: raw bureau PII is NEVER in this table. `highsalesnapshotid` is the only
--   reference to the SEALED soft-pull vault (a UUID) — never decrypt it for
--   training. The allow-listed feature columns ARE the trainable projection.
--
-- CROSS-CLOUD NOTE: Snowflake reads S3 directly via an EXTERNAL STAGE, so this
--   variant has NO cross-cloud copy (unlike the BigQuery variant). Use this if
--   your warehouse is already Snowflake; otherwise prefer the Athena variant
--   (the platform is on AWS S3).
--
-- DESIGN: rather than enumerate every nested field as a Snowflake external-table
--   column (brittle, and Snowflake external tables expose JSON best as VARIANT),
--   the external table exposes the whole row as one VARIANT (`value`) plus a few
--   pruning columns materialised from the JSON. A flattened, typed VIEW on top
--   gives DS the same column surface as the Athena table. This is the idiomatic
--   Snowflake pattern: VARIANT at rest, typed view for querying.
-- ============================================================================

-- 1) Stage over the S3 export prefix. Supply credentials via a STORAGE
--    INTEGRATION (preferred) or stage-level creds — placeholders only here.
CREATE STAGE IF NOT EXISTS decision_events_stage
  URL = 's3://<WAREHOUSE_S3_BUCKET>/decision-events/v1/'
  STORAGE_INTEGRATION = <WAREHOUSE_STORAGE_INTEGRATION>   -- e.g. EAZEPAY_S3_INT
  FILE_FORMAT = (TYPE = JSON STRIP_OUTER_ARRAY = FALSE);

-- 2) External table. One VARIANT row per JSONL line, plus pruning columns
--    (capture date + tenant + config) projected from the JSON for partition
--    pruning and tenant scoping.
CREATE EXTERNAL TABLE IF NOT EXISTS decision_events (
  -- Pruning / scoping columns materialised from the JSON.
  capture_date  DATE   AS TO_DATE(TO_TIMESTAMP_NTZ(VALUE:createdAt::string)),
  merchant_id   STRING AS (VALUE:merchantId::string),
  config_version STRING AS (VALUE:configVersion::string)
)
  LOCATION = @decision_events_stage
  FILE_FORMAT = (TYPE = JSON STRIP_OUTER_ARRAY = FALSE)
  AUTO_REFRESH = FALSE                  -- flip on once an SNS/SQS event channel is wired
  PATTERN = '.*[.]jsonl';

-- ----------------------------------------------------------------------------
-- PARTITIONING — HONEST CAVEAT.
-- The export key (warehouse-export.ts) is:
--     decision-events/v1/<firstCreatedAt>_<batchHash>.jsonl
-- The capture date is in the FILE NAME, not a partition FOLDER. Snowflake
-- external-table partition pruning works best on a folder segment
-- (e.g. METADATA$FILENAME parse, or a `dt=YYYY-MM-DD/` prefix). Here we derive
-- `capture_date` from the JSON `createdAt` so queries can filter on it, but
-- without a date-partitioned key Snowflake still SCANS all files in the prefix.
-- RECOMMENDED future change (owned by the export job, NOT this DDL): write
--     decision-events/v1/dt=YYYY-MM-DD/<firstCreatedAt>_<batchHash>.jsonl
-- and add `PARTITION BY (capture_date)` referencing a METADATA$FILENAME-parsed
-- segment for real pruning.
-- ----------------------------------------------------------------------------

-- 3) Typed flattening view — the column surface DS queries against. Matches the
--    Athena table field-for-field (camelCase JSON → snake_case columns).
CREATE OR REPLACE VIEW decision_events_v1 AS
SELECT
  -- ── Identity / join keys (monitoring-only; never features) ───────────────
  VALUE:decisionId::string                         AS decision_id,
  VALUE:applicationId::string                      AS application_id,
  VALUE:merchantId::string                         AS merchant_id,        -- nullable; TENANT scope
  VALUE:highsaleSnapshotId::string                 AS highsale_snapshot_id, -- nullable; SEALED vault ref, never decrypt

  -- ── Self-describing schema versions ──────────────────────────────────────
  VALUE:featureSchemaVersion::int                  AS feature_schema_version,
  VALUE:eventSchemaVersion::int                    AS event_schema_version,
  VALUE:configVersion::string                      AS config_version,

  -- ── Flattened feature columns (allow-listed; PII-free + prohibited-free) ──
  VALUE:featureVector:tier::string                 AS tier,
  VALUE:featureVector:ficoBand::int                AS fico_band,
  VALUE:featureVector:dti::float                   AS dti,
  VALUE:featureVector:openTradelines::int          AS open_tradelines,
  VALUE:featureVector:approvabilityPct::int        AS approvability_pct,
  VALUE:featureVector:amountCents::number          AS amount_cents,
  VALUE:featureVector:annualIncomeCents::number    AS annual_income_cents,  -- 0 == no signal, not low income
  VALUE:featureVector:state::string                AS state,                -- proxy risk; monitoring/licensing only
  VALUE:featureVector:brand::string                AS brand,
  VALUE:featureVector:priorApprovalRate::float     AS prior_approval_rate,
  VALUE:featureVector:priorIsQualified::boolean    AS prior_is_qualified,
  VALUE:featureVector:priorConfidenceScore::float  AS prior_confidence_score,

  -- ── Nested decision detail kept as VARIANT (query with Snowflake JSON ops) ─
  VALUE:engineVersion                              AS engine_version,        -- VARIANT struct (4 version pins)
  VALUE:eligibilityResults                         AS eligibility_results,   -- VARIANT array<struct>
  VALUE:scoreContributions                         AS score_contributions,   -- VARIANT array<struct>
  VALUE:offers                                     AS offers,                -- VARIANT array<struct>
  VALUE:reasonCodes                                AS reason_codes,          -- VARIANT array<string>
  VALUE:incompleteFields                           AS incomplete_fields,     -- VARIANT array<string>

  -- ── Scoring + disposition (cohort keys; propensity is LEAKAGE as a feature) ─
  VALUE:propensityScore::int                       AS propensity_score,
  VALUE:disposition::string                        AS disposition,           -- OFFERS|INCOMPLETE|ADVERSE_ACTION|NO_OFFER

  -- ── Capture time (watermark dimension) ───────────────────────────────────
  TO_TIMESTAMP_NTZ(VALUE:createdAt::string)        AS created_at,

  -- ── Supervised label (nullable; filled async — labels lag capture) ───────
  VALUE:outcome:outcomeStatus::string              AS outcome_status,        -- funded|declined_post_offer|abandoned|charged_off|repaid|delinquent
  TO_TIMESTAMP_NTZ(VALUE:outcome:outcomeAt::string) AS outcome_at,
  VALUE:outcome:fundedAmountCents::number          AS funded_amount_cents,
  -- Convenience binary target (NULL while unlabelled).
  IFF(VALUE:outcome:outcomeStatus IS NULL, NULL,
      VALUE:outcome:outcomeStatus::string = 'funded') AS label_funded
FROM decision_events;
