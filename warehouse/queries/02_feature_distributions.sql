-- ============================================================================
-- 02 — FEATURE DISTRIBUTIONS  (the EDA starting point)
-- ============================================================================
-- Dialect: Athena / Presto SQL (primary). Snowflake/BQ differ on histogram
--   helpers (width_bucket exists in all three; approx_percentile naming varies).
-- Table:   decision_events
-- Purpose: understand the shape of the allow-listed feature surface before
--          modelling — FICO band, DTI, requested amount, tier, brand, priors.
--          These are the §2 DECISION-INPUT columns (FEATURE-DICTIONARY.md §2).
--
-- FAIR-LENDING: every column below is allow-listed and prohibited-basis-free.
--   `state`/`brand` are PROXY RISKS — analyse them, but they are licensing/
--   routing dimensions, not creditworthiness signals (FEATURE-DICTIONARY.md §4).
--
-- TRAPS the dictionary calls out, repeated here so you don't miss them:
--   • annual_income_cents = 0 means "NO income signal" (routes to INCOMPLETE),
--     NOT "low income." It is excluded from the income distribution below.
--   • dti is the only float decision input; the engine quantises it to whole
--     percent (scorer.ts) — model the raw ratio knowing the engine uses %.
-- ============================================================================

-- 2.1 — Tier distribution (A→D best→worst). The scorer's primary anchor.
SELECT
  featurevector.tier                                AS tier,
  count(*)                                          AS events,
  round(100.0 * count(*) / sum(count(*)) OVER (), 1) AS pct
FROM decision_events
WHERE createdat >= '2026-06-01T00:00:00.000Z'
GROUP BY 1
ORDER BY 1;

-- 2.2 — FICO band distribution (50-pt buckets). Null = thin file (informational).
SELECT
  CASE
    WHEN featurevector.ficoband IS NULL THEN 'NULL (thin file)'
    ELSE cast(cast(floor(featurevector.ficoband / 50) * 50 AS integer) AS varchar)
         || '-' ||
         cast(cast(floor(featurevector.ficoband / 50) * 50 + 49 AS integer) AS varchar)
  END                                               AS fico_bucket,
  count(*)                                          AS events
FROM decision_events
WHERE createdat >= '2026-06-01T00:00:00.000Z'
GROUP BY 1
ORDER BY 1;

-- 2.3 — DTI distribution (decile-ish, 0.05 buckets over [0,1]). Float input.
SELECT
  CASE
    WHEN featurevector.dti IS NULL THEN 'NULL (no DTI signal)'
    ELSE cast(width_bucket(featurevector.dti, 0.0, 1.0, 20) AS varchar)  -- 20 buckets of 0.05
  END                                               AS dti_bucket_idx,
  count(*)                                          AS events,
  round(min(featurevector.dti), 3)                  AS bucket_min,
  round(max(featurevector.dti), 3)                  AS bucket_max
FROM decision_events
WHERE createdat >= '2026-06-01T00:00:00.000Z'
GROUP BY 1
ORDER BY 1;

-- 2.4 — Requested-amount distribution + key percentiles ($ from cents).
SELECT
  count(*)                                                            AS events,
  round(min(featurevector.amountcents)        / 100.0, 2)            AS min_usd,
  round(approx_percentile(featurevector.amountcents, 0.25) / 100.0, 2) AS p25_usd,
  round(approx_percentile(featurevector.amountcents, 0.50) / 100.0, 2) AS median_usd,
  round(approx_percentile(featurevector.amountcents, 0.75) / 100.0, 2) AS p75_usd,
  round(approx_percentile(featurevector.amountcents, 0.95) / 100.0, 2) AS p95_usd,
  round(max(featurevector.amountcents)        / 100.0, 2)            AS max_usd
FROM decision_events
WHERE createdat >= '2026-06-01T00:00:00.000Z';

-- 2.5 — Amount banded (the band used in the funnel query 03), with mean tier mix.
SELECT
  CASE
    WHEN featurevector.amountcents <  100000 THEN 'a. <$1k'
    WHEN featurevector.amountcents <  500000 THEN 'b. $1k-5k'
    WHEN featurevector.amountcents < 1000000 THEN 'c. $5k-10k'
    WHEN featurevector.amountcents < 2500000 THEN 'd. $10k-25k'
    ELSE                                          'e. $25k+'
  END                                               AS amount_band,
  count(*)                                          AS events
FROM decision_events
WHERE createdat >= '2026-06-01T00:00:00.000Z'
GROUP BY 1
ORDER BY 1;

-- 2.6 — Income distribution, EXCLUDING the load-bearing 0 (= no signal).
--       The count of 0-income rows is reported separately so you can see how
--       many route to INCOMPLETE rather than treating 0 as a small income.
SELECT
  'has_income_signal'                                                 AS cohort,
  count(*)                                                            AS events,
  round(approx_percentile(featurevector.annualincomecents, 0.50) / 100.0, 0) AS median_income_usd,
  round(approx_percentile(featurevector.annualincomecents, 0.90) / 100.0, 0) AS p90_income_usd
FROM decision_events
WHERE createdat >= '2026-06-01T00:00:00.000Z'
  AND featurevector.annualincomecents > 0
UNION ALL
SELECT
  'no_income_signal (income=0 → INCOMPLETE)'                          AS cohort,
  count(*)                                                            AS events,
  NULL, NULL
FROM decision_events
WHERE createdat >= '2026-06-01T00:00:00.000Z'
  AND featurevector.annualincomecents = 0;

-- 2.7 — Brand × tier cross-tab (routing/cohort view; brand is NOT a credit signal).
SELECT
  featurevector.brand                               AS brand,
  featurevector.tier                                AS tier,
  count(*)                                          AS events
FROM decision_events
WHERE createdat >= '2026-06-01T00:00:00.000Z'
GROUP BY 1, 2
ORDER BY 1, 2;

-- 2.8 — HighSale priors coverage + central tendency (priorApprovalRate, qualified,
--       confidence). Null = thin file. These are PRIORS a model may weight.
SELECT
  count(*)                                                              AS events,
  round(100.0 * count(featurevector.priorapprovalrate) / count(*), 1)   AS pct_with_prior,
  round(avg(featurevector.priorapprovalrate), 3)                        AS avg_prior_approval_rate,
  round(100.0 * avg(CASE WHEN featurevector.priorisqualified THEN 1.0 ELSE 0.0 END), 1) AS pct_prior_qualified,
  round(avg(featurevector.priorconfidencescore), 3)                     AS avg_prior_confidence
FROM decision_events
WHERE createdat >= '2026-06-01T00:00:00.000Z'
  AND featurevector.priorapprovalrate IS NOT NULL;
