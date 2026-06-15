-- ============================================================================
-- 05 — FAIRNESS MONITOR  (continuous four-fifths parity check)
-- ============================================================================
-- Dialect: Athena / Presto SQL (primary).
-- Table:   decision_events
-- Purpose: a warehouse-side version of the in-engine disparate-impact gate
--          (disparate-impact.ts / fairness-gate.ts). It applies the four-fifths
--          (80%) rule (EEOC Uniform Guidelines §1607.4(D)): bucket decisions by
--          a MONITORING proxy dimension, compute each bucket's favourable-outcome
--          rate (OFFERS = favourable, same as the engine), and take
--          min_rate / max_rate. A ratio below 0.80 is the prima-facie
--          disparate-impact signal. A DS runs this CONTINUOUSLY, mirroring the
--          pre-launch gate the model-governance ladder enforces.
--
-- ─────────────────────────────────────────────────────────────────────────────
-- ⚠️ READ THIS — THE DIMENSION IS A MONITORING PROXY, NOT A PROHIBITED BASIS.
--   There is NO prohibited-basis field in this data (gender/race/marital/age/
--   national-origin are structurally absent — feature-vector.ts, FEATURE-
--   DICTIONARY.md §4). This check therefore CANNOT and DOES NOT bucket by a
--   protected class. It buckets by `state` rolled up to a GEOGRAPHY REGION —
--   a monitoring proxy the engine never sees as a decision input. The engine
--   uses `state` only as a licensing knockout; a parity gap here flags a POSSIBLE
--   geography-proxy (redlining-shape) disparate impact to investigate, exactly
--   what the in-engine gate exists to catch. The region label is metadata for
--   THIS query only.
-- ─────────────────────────────────────────────────────────────────────────────
--
-- Favourable-outcome definition MATCHES the engine: OFFERS = favourable;
--   INCOMPLETE / ADVERSE_ACTION / NO_OFFER = non-favourable (fairness-gate.ts).
-- ============================================================================

-- 5.1 — Region rollup of state → the monitoring proxy bucket. (US Census-style
--        4-region map; adjust to your monitoring taxonomy. NOT a credit input.)
WITH regioned AS (
  SELECT
    CASE
      WHEN featurevector.state IN ('CT','ME','MA','NH','RI','VT','NJ','NY','PA')                          THEN 'Northeast'
      WHEN featurevector.state IN ('IL','IN','MI','OH','WI','IA','KS','MN','MO','NE','ND','SD')           THEN 'Midwest'
      WHEN featurevector.state IN ('DE','FL','GA','MD','NC','SC','VA','DC','WV','AL','KY','MS','TN','AR','LA','OK','TX') THEN 'South'
      WHEN featurevector.state IN ('AZ','CO','ID','MT','NV','NM','UT','WY','AK','CA','HI','OR','WA')       THEN 'West'
      ELSE 'Other/Unknown'
    END                                               AS region,
    CASE WHEN disposition = 'OFFERS' THEN 1 ELSE 0 END AS favourable
  FROM decision_events
  WHERE createdat >= '2026-06-01T00:00:00.000Z'
),

-- 5.2 — Per-region favourable (OFFERS) rate. Suppress tiny buckets (< 30) — a
--        four-fifths ratio off a handful of rows is noise, not a finding.
rates AS (
  SELECT
    region,
    count(*)                                          AS decisions,
    sum(favourable)                                   AS favourable,
    round(1.0 * sum(favourable) / count(*), 4)        AS favourable_rate
  FROM regioned
  GROUP BY region
  HAVING count(*) >= 30
)

-- 5.3 — The four-fifths verdict. min_rate / max_rate across regions; PASS iff
--        ≥ 0.80. Also lists each region's rate so you can see who is low.
SELECT
  r.region,
  r.decisions,
  r.favourable,
  r.favourable_rate,
  (SELECT min(favourable_rate) FROM rates)            AS min_rate_all_regions,
  (SELECT max(favourable_rate) FROM rates)            AS max_rate_all_regions,
  round(
    (SELECT min(favourable_rate) FROM rates) /
    nullif((SELECT max(favourable_rate) FROM rates), 0), 4)        AS four_fifths_ratio,
  CASE
    WHEN (SELECT min(favourable_rate) FROM rates) /
         nullif((SELECT max(favourable_rate) FROM rates), 0) >= 0.80
    THEN 'PASS (>= 0.80)'
    ELSE 'FLAG (< 0.80 — investigate geography proxy; mirror evaluateFairnessGate)'
  END                                                 AS four_fifths_verdict
FROM rates r
ORDER BY r.favourable_rate ASC;       -- lowest-rate region first = the flagged one

-- 5.4 — (Optional) the same parity check by `brand` — the OTHER live proxy risk
--        (vertical → demographics). Same four-fifths logic; brand is a
--        routing/cohort dimension, never a creditworthiness signal.
WITH brand_rates AS (
  SELECT
    featurevector.brand                               AS brand,
    count(*)                                          AS decisions,
    round(1.0 * sum(CASE WHEN disposition = 'OFFERS' THEN 1 ELSE 0 END) / count(*), 4) AS favourable_rate
  FROM decision_events
  WHERE createdat >= '2026-06-01T00:00:00.000Z'
  GROUP BY featurevector.brand
  HAVING count(*) >= 30
)
SELECT
  brand,
  decisions,
  favourable_rate,
  round((SELECT min(favourable_rate) FROM brand_rates) /
        nullif((SELECT max(favourable_rate) FROM brand_rates), 0), 4) AS four_fifths_ratio,
  CASE
    WHEN (SELECT min(favourable_rate) FROM brand_rates) /
         nullif((SELECT max(favourable_rate) FROM brand_rates), 0) >= 0.80
    THEN 'PASS' ELSE 'FLAG (< 0.80)'
  END                                                 AS four_fifths_verdict
FROM brand_rates
ORDER BY favourable_rate ASC;
