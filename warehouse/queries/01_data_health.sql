-- ============================================================================
-- 01 — DATA HEALTH  (run this FIRST, every day)
-- ============================================================================
-- Dialect: Athena / Presto SQL (primary). Snowflake / BigQuery differ slightly
--   (date functions + the unnest/flatten syntax) — notes inline where they do.
-- Table:   decision_events  (external table over s3://.../decision-events/v1/)
-- Purpose: prove the capture pipeline is healthy before you trust any analysis.
--          Row counts by day, capture-rate sanity, null-rate per key column,
--          schema-version distribution, label-fill lag.
--
-- Reminder: `merchant_id` is the TENANT column. The platform-wide rollups below
--   are deliberately un-scoped for pipeline health; any business analysis must
--   filter or GROUP BY merchant_id.
-- ============================================================================

-- 1.1 — Daily capture volume (the heartbeat). A sudden drop = capture or export
--       outage. Athena: date(from_iso8601_timestamp(...)). BQ: DATE(TIMESTAMP(createdAt)).
SELECT
  date(from_iso8601_timestamp(createdat))          AS capture_day,
  count(*)                                          AS events,
  count(distinct decisionid)                        AS distinct_decisions,   -- should == events (one row per decision)
  count(distinct applicationid)                     AS distinct_applications,
  count(distinct merchantid)                        AS distinct_merchants
FROM decision_events
WHERE createdat >= '2026-06-01T00:00:00.000Z'        -- widen/parameterise as needed
GROUP BY 1
ORDER BY 1 DESC;

-- 1.2 — Append-only sanity: decisionId must be unique (one capture row per
--       /v1/decide). Any group with cnt > 1 is a pipeline bug (double-export or
--       a broken watermark). Expect ZERO rows.
SELECT decisionid, count(*) AS cnt
FROM decision_events
GROUP BY decisionid
HAVING count(*) > 1
ORDER BY cnt DESC;

-- 1.3 — Null-rate per key column. The feature columns are legitimately nullable
--       on a thin file (ficoBand/dti/openTradelines/approvabilityPct/priors);
--       the IDENTITY + REQUIRED columns below should be ~0% null. A spike in a
--       required column means a malformed export row.
SELECT
  count(*)                                                              AS total,
  -- Required (expect 0% null):
  round(100.0 * avg(CASE WHEN decisionid     IS NULL THEN 1 ELSE 0 END), 2) AS pct_null_decisionid,
  round(100.0 * avg(CASE WHEN applicationid  IS NULL THEN 1 ELSE 0 END), 2) AS pct_null_applicationid,
  round(100.0 * avg(CASE WHEN configversion  IS NULL THEN 1 ELSE 0 END), 2) AS pct_null_configversion,
  round(100.0 * avg(CASE WHEN disposition    IS NULL THEN 1 ELSE 0 END), 2) AS pct_null_disposition,
  round(100.0 * avg(CASE WHEN createdat       IS NULL THEN 1 ELSE 0 END), 2) AS pct_null_createdat,
  -- Tenant (null only on no-merchant runs):
  round(100.0 * avg(CASE WHEN merchantid     IS NULL THEN 1 ELSE 0 END), 2) AS pct_null_merchantid,
  -- Snapshot ref (null on a portal-signal World-A run — EXPECTED, not an error):
  round(100.0 * avg(CASE WHEN highsalesnapshotid IS NULL THEN 1 ELSE 0 END), 2) AS pct_null_snapshotid,
  -- Feature nulls (thin-file rate — informational, not a defect):
  round(100.0 * avg(CASE WHEN featurevector.ficoband       IS NULL THEN 1 ELSE 0 END), 2) AS pct_null_ficoband,
  round(100.0 * avg(CASE WHEN featurevector.dti            IS NULL THEN 1 ELSE 0 END), 2) AS pct_null_dti,
  round(100.0 * avg(CASE WHEN featurevector.opentradelines IS NULL THEN 1 ELSE 0 END), 2) AS pct_null_opentradelines,
  round(100.0 * avg(CASE WHEN featurevector.approvabilitypct IS NULL THEN 1 ELSE 0 END), 2) AS pct_null_approvabilitypct
FROM decision_events
WHERE createdat >= '2026-06-01T00:00:00.000Z';

-- 1.4 — Schema-version distribution. You PIN training pulls to a version
--       (feature_schema_version + event_schema_version). A mix means a schema
--       migration happened mid-window — cohort the two versions separately and
--       do NOT train across a bump.
SELECT
  featureschemaversion,
  eventschemaversion,
  count(*)                                          AS events,
  min(createdat)                                    AS first_seen,
  max(createdat)                                    AS last_seen
FROM decision_events
GROUP BY 1, 2
ORDER BY 1, 2;

-- 1.5 — config_version distribution (the engine-behaviour cohort). Train within
--       one config_version; a window spanning two configs is two cohorts.
SELECT
  configversion,
  count(*)                                          AS events,
  min(createdat)                                    AS first_seen,
  max(createdat)                                    AS last_seen
FROM decision_events
GROUP BY 1
ORDER BY events DESC;

-- 1.6 — LABEL FILL & LAG. Labels are filled ASYNCHRONOUSLY by the
--       LabelBackfillJob (~every 15 min) — so recently-captured rows are
--       legitimately unlabelled. This shows the labelled fraction by capture
--       day and the median lag (label time − capture time). A day near "now"
--       with a low labelled fraction is EXPECTED, not a bug. See query 04.
SELECT
  date(from_iso8601_timestamp(createdat))                                          AS capture_day,
  count(*)                                                                          AS events,
  count(outcome.outcomestatus)                                                      AS labelled,
  round(100.0 * count(outcome.outcomestatus) / count(*), 1)                         AS pct_labelled,
  -- median label lag in hours (Athena approx_percentile over the date diff)
  round(approx_percentile(
    CASE WHEN outcome.outcomeat IS NOT NULL
         THEN date_diff('second', from_iso8601_timestamp(createdat),
                                  from_iso8601_timestamp(outcome.outcomeat)) / 3600.0
    END, 0.5), 1)                                                                   AS median_label_lag_hours
FROM decision_events
WHERE createdat >= '2026-06-01T00:00:00.000Z'
GROUP BY 1
ORDER BY 1 DESC;
