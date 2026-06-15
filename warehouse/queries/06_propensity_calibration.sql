-- ============================================================================
-- 06 — PROPENSITY CALIBRATION  (is the linear scorer worth replacing?)
-- ============================================================================
-- Dialect: Athena / Presto SQL (primary).
-- Table:   decision_events
-- Purpose: compare the CAPTURED `propensity_score` (the served linear scorer's
--          0..100 output, scorer.ts) against the ACTUAL funded outcome. This is
--          the calibration evidence the ML engineer uses to decide whether to
--          register a trained per-lender model (propensity-scorer.ts /
--          model-registry.ts) to replace the linear fallback.
--
--          A WELL-CALIBRATED scorer: within each propensity bucket, the observed
--          funded rate ≈ the bucket's mean score / 100. Systematic over/under-
--          prediction, poor monotonicity, or a flat reliability curve are the
--          signal that a learned model could do better.
--
-- ⚠️ Labels lag capture (see query 04). Use a window that ends well before "now"
--   and labelled rows only, or the funded rate is biased toward fast-to-fund.
--
-- Note on leakage: propensity_score is a VALID y-axis here (we are auditing the
--   served score against truth). It is NOT a valid MODEL INPUT — see query 04 /
--   FEATURE-DICTIONARY.md §3.
-- ============================================================================

-- 6.1 — RELIABILITY CURVE. Bucket the served score into deciles (0-9,10-19,…),
--        compare mean predicted (score/100) to observed funded rate per bucket.
--        |observed − predicted| large or non-monotonic => recalibrate / replace.
WITH labelled AS (
  SELECT
    e.propensityscore                                                       AS propensity_score,
    CASE WHEN e.outcome.outcomestatus = 'funded' THEN 1 ELSE 0 END          AS funded
  FROM decision_events e
  WHERE e.configversion = :config_version                  -- pin one engine cohort
    AND e.createdat >= :window_start
    AND e.createdat <  :window_end                         -- END BEFORE now()
    AND e.outcome.outcomestatus IS NOT NULL                -- labelled only
)
SELECT
  cast(floor(propensity_score / 10) * 10 AS integer)                        AS score_decile_floor,  -- 0,10,20,...,100
  count(*)                                                                  AS n,
  round(avg(propensity_score) / 100.0, 4)                                   AS mean_predicted_rate, -- score as a probability
  round(avg(1.0 * funded), 4)                                               AS observed_funded_rate,
  round(avg(1.0 * funded) - avg(propensity_score) / 100.0, 4)              AS calibration_gap      -- + = scorer under-predicts funding
FROM labelled
GROUP BY 1
ORDER BY 1;

-- 6.2 — RANK ORDERING (discrimination, not calibration). Does a higher score
--        actually fund more often? Split at the median served score; the high
--        half should fund materially more than the low half. A small lift =
--        weak discrimination = a learned model has headroom.
WITH labelled AS (
  SELECT
    e.propensityscore                                                       AS propensity_score,
    CASE WHEN e.outcome.outcomestatus = 'funded' THEN 1 ELSE 0 END          AS funded
  FROM decision_events e
  WHERE e.configversion = :config_version
    AND e.createdat >= :window_start
    AND e.createdat <  :window_end
    AND e.outcome.outcomestatus IS NOT NULL
),
med AS (SELECT approx_percentile(propensity_score, 0.5) AS median_score FROM labelled)
SELECT
  CASE WHEN l.propensity_score >= m.median_score THEN 'high_half (>= median)' ELSE 'low_half (< median)' END AS score_half,
  count(*)                                                                  AS n,
  round(avg(l.propensity_score), 1)                                         AS mean_score,
  round(avg(1.0 * l.funded), 4)                                             AS observed_funded_rate
FROM labelled l CROSS JOIN med m
GROUP BY 1
ORDER BY 1 DESC;

-- 6.3 — CALIBRATION BY TIER. The scorer anchors on tier; calibration can be fine
--        overall but skewed within a tier (where a learned model helps most —
--        discriminating WITHIN a tier, the v1 gap the audit flags). Per tier:
--        mean predicted vs observed funded.
WITH labelled AS (
  SELECT
    e.featurevector.tier                                                    AS tier,
    e.propensityscore                                                       AS propensity_score,
    CASE WHEN e.outcome.outcomestatus = 'funded' THEN 1 ELSE 0 END          AS funded
  FROM decision_events e
  WHERE e.configversion = :config_version
    AND e.createdat >= :window_start
    AND e.createdat <  :window_end
    AND e.outcome.outcomestatus IS NOT NULL
)
SELECT
  tier,
  count(*)                                                                  AS n,
  round(avg(propensity_score) / 100.0, 4)                                   AS mean_predicted_rate,
  round(avg(1.0 * funded), 4)                                               AS observed_funded_rate,
  round(avg(1.0 * funded) - avg(propensity_score) / 100.0, 4)              AS calibration_gap
FROM labelled
GROUP BY 1
ORDER BY 1;

-- 6.4 — FUNDED-AMOUNT REGRESSION SANITY. For funded rows, does a higher score
--        correlate with a larger funded principal? (corr is a quick directional
--        read, not a model.) Useful when the ML target is amount, not just P(fund).
SELECT
  count(*)                                                                  AS funded_rows,
  round(corr(cast(propensityscore AS double),
             cast(outcome.fundedamountcents AS double)), 4)                 AS corr_score_vs_funded_amount,
  round(avg(outcome.fundedamountcents) / 100.0, 2)                          AS mean_funded_usd
FROM decision_events
WHERE configversion = :config_version
  AND createdat >= :window_start
  AND createdat <  :window_end
  AND outcome.outcomestatus = 'funded'
  AND outcome.fundedamountcents IS NOT NULL;
