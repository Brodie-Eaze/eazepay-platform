-- ============================================================================
-- decision_events — AWS Athena external table over the S3 JSONL export.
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
--   line. NOT Parquet — the export emits `application/x-ndjson` deliberately
--   (warehouse-export.ts header). Each row is self-describing: it carries its
--   own `featureSchemaVersion` and `eventSchemaVersion`.
--
-- SCHEMA VERSIONS THIS DDL TARGETS:
--   FEATURE_SCHEMA_VERSION = 1   (feature-vector.ts:38)
--   eventSchemaVersion     = 1   (decision-event.ts DECISION_EVENT_SCHEMA_VERSION)
--   A feature-schema bump ships a NEW view (decision_features_v2) upstream;
--   re-issue this DDL as `_v2` rather than mutating it, so trained pipelines
--   never break silently.
--
-- FAIR-LENDING (ECOA / Reg B, 12 CFR 1002.6): the feature surface is
--   allow-listed and carries NO prohibited-basis column (gender/race/marital/
--   age/national-origin/…). Those are structurally unreachable upstream
--   (feature-vector.ts assertFeatureVectorFairLending). `region` here, when you
--   add it for fairness monitoring, is a MONITORING PROXY bucket — never a
--   decision input.
--
-- PII: raw bureau PII is NEVER in this table. The only reference to the sealed
--   soft-pull is `highsalesnapshotid` (a UUID into the encrypted vault). You
--   cannot and must not decrypt it for training — the allow-listed feature
--   columns ARE the trainable projection.
--
-- RECOMMENDED ENGINE: this is the primary/recommended path. The platform runs
--   on AWS S3, so Athena reads the JSONL in place with zero data movement and
--   no cross-cloud copy. Prefer this over the Snowflake / BigQuery variants
--   unless your warehouse already lives elsewhere.
--
-- NOTE ON JSON SerDe: the openx JsonSerDe lower-cases struct field names. The
--   export keys are camelCase (e.g. `featureVector`, `highsaleSnapshotId`); we
--   map them with `mapping.<lowercasecol>` SerDe properties so the camelCase
--   JSON key lands in a readable snake/lower column. Where a property is
--   already all-lowercase no mapping is needed.
-- ============================================================================

CREATE EXTERNAL TABLE IF NOT EXISTS decision_events (
  -- ── Identity / join keys (all monitoring-only; never model features) ──────
  decisionid             string,   -- DecisionEventExportRow.decisionId        (FK → decision_records.id; the label-join key)
  applicationid          string,   -- DecisionEventExportRow.applicationId
  merchantid             string,   -- DecisionEventExportRow.merchantId  (nullable; TENANT partition — always scope by this)
  highsalesnapshotid     string,   -- DecisionEventExportRow.highsaleSnapshotId (nullable; ref into the SEALED PII vault — never decrypt)

  -- ── Self-describing schema versions ──────────────────────────────────────
  featureschemaversion   int,      -- DecisionEventExportRow.featureSchemaVersion
  eventschemaversion     int,      -- DecisionEventExportRow.eventSchemaVersion
  configversion          string,   -- DecisionEventExportRow.configVersion  (engine-behaviour cohort key; SR 11-7 reproducibility)

  -- ── The allow-listed feature vector (nested; PII-free + prohibited-free) ──
  -- FeatureVector (feature-vector.ts). Kept as a struct so you read it typed.
  featurevector struct<
    featureschemaversion : int,
    tier                 : string,          -- 'A'..'D'
    ficoband             : int,             -- nullable (thin file)
    dti                  : double,          -- nullable; [0,1]
    opentradelines       : int,             -- nullable
    approvabilitypct     : int,             -- nullable; whole percent [0,100]
    amountcents          : bigint,          -- JSON number, bounded << 2^53 (ADR-0012)
    annualincomecents    : bigint,          -- 0 == "no income signal", NOT "low income"
    state                : string,          -- 2-letter US state (quasi-id / proxy risk)
    brand                : string,          -- tradepay|medpay|coachpay|direct
    priorapprovalrate    : double,          -- nullable; HighSale prior [0,1]
    priorisqualified     : boolean,         -- nullable; HighSale prior
    priorconfidencescore : double           -- nullable; HighSale prior [0,1]
  >,

  -- ── Version pins (EngineVersionPins; reproduce the decision, SR 11-7) ─────
  engineversion struct<
    policyversion              : string,
    ruleversion                : string,
    scorerversion              : string,
    effectivecatalogsnapshotid : string
  >,

  -- ── Per-lender eligibility results (EligibilityResult[]) ──────────────────
  eligibilityresults array<
    struct<
      lenderid       : string,
      included       : boolean,
      reasoncode     : string,   -- internal knockout code when excluded; null when included
      regbreasoncode : string    -- Reg B adverse-action code when excluded AND adverse; else null
    >
  >,

  -- ── Scoring (the served propensity + its signed, explainable factors) ─────
  propensityscore        int,      -- DecisionEventExportRow.propensityScore  (0..100; LEAKAGE if used as a model input)
  -- ScoreContribution[] — signed per-factor breakdown (explainability ground truth)
  scorecontributions array<
    struct<
      factor       : string,   -- fico_above_floor|dti_penalty|open_tradelines|highsale_approvability|amount_over_penalty
      deltascaled  : int       -- signed delta in scoreScale units; negative = penalty
    >
  >,

  -- ── Decision outcome (the mechanical/aggregated result; cohort keys) ──────
  disposition            string,   -- OFFERS | INCOMPLETE | ADVERSE_ACTION | NO_OFFER
  -- DecisionEventOffer[]
  offers array<
    struct<
      lenderid          : string,
      rank              : int,
      estimatedaprbps   : int,
      estimatedmaxcents : bigint,
      propensityscore   : int
    >
  >,
  reasoncodes            array<string>,   -- RegBReasonCode[]  (e.g. DTI_EXCESSIVE, LOAN_AMOUNT_TOO_LARGE)
  incompletefields       array<string>,   -- IncompleteField[] (e.g. annualIncomeCents)

  -- ── Capture time (the watermark / time-window dimension) ──────────────────
  createdat              string,   -- DecisionEventExportRow.createdAt  (ISO-8601 UTC)

  -- ── The supervised label (nullable; filled async by the labelling job) ────
  -- DecisionOutcomeLabel. NULL at capture; LabelBackfillJob fills it later, so
  -- recently-captured rows may still be unlabelled (labels lag one cycle).
  outcome struct<
    outcomestatus     : string,   -- funded | declined_post_offer | abandoned | charged_off | repaid | delinquent
    outcomeat         : string,   -- ISO-8601 UTC instant the outcome was observed
    fundedamountcents : bigint    -- funded principal in cents, or null when not funded
  >
)
ROW FORMAT SERDE 'org.openx.data.jsonserde.JsonSerDe'
WITH SERDE PROPERTIES (
  'ignore.malformed.json'         = 'true',
  'dots.in.keys'                  = 'false',
  'case.insensitive'              = 'true',
  -- Map camelCase JSON keys → our lower-cased columns (top-level only; the
  -- SerDe matches nested struct fields case-insensitively via case.insensitive).
  'mapping.decisionid'            = 'decisionId',
  'mapping.applicationid'         = 'applicationId',
  'mapping.merchantid'            = 'merchantId',
  'mapping.highsalesnapshotid'    = 'highsaleSnapshotId',
  'mapping.featureschemaversion'  = 'featureSchemaVersion',
  'mapping.eventschemaversion'    = 'eventSchemaVersion',
  'mapping.configversion'         = 'configVersion',
  'mapping.featurevector'         = 'featureVector',
  'mapping.engineversion'         = 'engineVersion',
  'mapping.eligibilityresults'    = 'eligibilityResults',
  'mapping.propensityscore'       = 'propensityScore',
  'mapping.scorecontributions'    = 'scoreContributions',
  'mapping.disposition'           = 'disposition',
  'mapping.offers'                = 'offers',
  'mapping.reasoncodes'           = 'reasonCodes',
  'mapping.incompletefields'      = 'incompleteFields',
  'mapping.createdat'             = 'createdAt',
  'mapping.outcome'               = 'outcome'
)
LOCATION 's3://<WAREHOUSE_S3_BUCKET>/decision-events/v1/'
TBLPROPERTIES (
  'classification' = 'json'
);

-- ============================================================================
-- PARTITIONING — HONEST CAVEAT (read before you scale).
--
-- The current export key convention is, from warehouse-export.ts:
--     decision-events/v1/<firstCreatedAt>_<batchHash>.jsonl
-- i.e. the capture date is in the FILE NAME, but the objects are NOT laid out
-- in date-partitioned FOLDERS (no `.../dt=YYYY-MM-DD/...` prefix). So a naive
-- `CREATE EXTERNAL TABLE` here is UNPARTITIONED: every query scans the whole
-- `v1/` prefix. That is fine at low volume and correct today; it gets expensive
-- as the export grows.
--
-- TWO honest paths to partition pruning (pick one when volume warrants):
--
--   OPTION A — Partition projection on the in-filename timestamp (NO key change).
--   Athena can project a date partition from the object KEY via a storage
--   location template, even though the folder isn't physically partitioned,
--   IF the export key is changed to embed a parseable date segment. With the
--   CURRENT flat key this does NOT work cleanly (the timestamp is a filename
--   prefix, not a path segment), so Option A realistically REQUIRES the
--   Option B key change first. Documented here so the limitation is explicit,
--   not papered over.
--
--   OPTION B — Change the export key to a Hive-style date path (RECOMMENDED
--   future change; OWNED BY THE EXPORT JOB, not this DDL). Have
--   WarehouseExportJob write to:
--       decision-events/v1/dt=YYYY-MM-DD/<firstCreatedAt>_<batchHash>.jsonl
--   then re-create this table WITH `PARTITIONED BY (dt string)` and enable
--   projection:
--       TBLPROPERTIES (
--         'projection.enabled'      = 'true',
--         'projection.dt.type'      = 'date',
--         'projection.dt.range'     = '2026-06-01,NOW',
--         'projection.dt.format'    = 'yyyy-MM-dd',
--         'projection.dt.interval'  = '1',
--         'projection.dt.interval.unit' = 'DAYS',
--         'storage.location.template' =
--           's3://<WAREHOUSE_S3_BUCKET>/decision-events/v1/dt=${dt}/'
--       )
--   so `WHERE dt BETWEEN '2026-06-01' AND '2026-06-30'` prunes to a month of
--   prefixes and never lists the whole bucket.
--
-- Until the key changes, prefer narrow `createdat` filters anyway — they don't
-- prune S3 listing, but they keep result sets small. The query pack assumes the
-- unpartitioned layout and filters on `createdat`.
-- ============================================================================
