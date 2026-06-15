-- ============================================================================
-- 03 — APPROVAL (DISPOSITION) RATES BY SEGMENT  (the core funnel)
-- ============================================================================
-- Dialect: Athena / Presto SQL (primary).
-- Table:   decision_events
-- Purpose: the disposition funnel by tier / vertical / amount band.
--          `disposition` ∈ {OFFERS, INCOMPLETE, ADVERSE_ACTION, NO_OFFER}
--          (aggregate.ts). OFFERS = the favourable outcome (the same flag the
--          in-engine fairness gate uses). This is the decision funnel BEFORE any
--          funding outcome — for funded/repaid labels, see query 04.
--
-- IMPORTANT: this measures the ENGINE's decision (offered vs not), NOT the
--   realised outcome. A high OFFERS rate with a low funded rate (query 04/06) is
--   a routing/conversion problem, not an approval problem.
--
-- FAIR-LENDING: segmenting by `state`/`brand` here is monitoring — never let a
--   segment's rate become a reason to decline on geography/vertical. Query 05 is
--   the formal four-fifths parity check.
-- ============================================================================

-- 3.1 — Overall disposition mix.
SELECT
  disposition,
  count(*)                                          AS events,
  round(100.0 * count(*) / sum(count(*)) OVER (), 1) AS pct
FROM decision_events
WHERE createdat >= '2026-06-01T00:00:00.000Z'
GROUP BY 1
ORDER BY events DESC;

-- 3.2 — Offer rate by tier (the headline funnel). offer_rate = OFFERS / all.
SELECT
  featurevector.tier                                                              AS tier,
  count(*)                                                                         AS events,
  sum(CASE WHEN disposition = 'OFFERS'         THEN 1 ELSE 0 END)                  AS offers,
  sum(CASE WHEN disposition = 'INCOMPLETE'     THEN 1 ELSE 0 END)                  AS incomplete,
  sum(CASE WHEN disposition = 'ADVERSE_ACTION' THEN 1 ELSE 0 END)                  AS adverse_action,
  sum(CASE WHEN disposition = 'NO_OFFER'       THEN 1 ELSE 0 END)                  AS no_offer,
  round(100.0 * sum(CASE WHEN disposition = 'OFFERS' THEN 1 ELSE 0 END) / count(*), 1) AS offer_rate_pct
FROM decision_events
WHERE createdat >= '2026-06-01T00:00:00.000Z'
GROUP BY 1
ORDER BY 1;

-- 3.3 — Offer rate by vertical (brand).
SELECT
  featurevector.brand                                                             AS brand,
  count(*)                                                                         AS events,
  round(100.0 * sum(CASE WHEN disposition = 'OFFERS'         THEN 1 ELSE 0 END) / count(*), 1) AS offer_rate_pct,
  round(100.0 * sum(CASE WHEN disposition = 'INCOMPLETE'     THEN 1 ELSE 0 END) / count(*), 1) AS incomplete_pct,
  round(100.0 * sum(CASE WHEN disposition = 'ADVERSE_ACTION' THEN 1 ELSE 0 END) / count(*), 1) AS adverse_pct,
  round(100.0 * sum(CASE WHEN disposition = 'NO_OFFER'       THEN 1 ELSE 0 END) / count(*), 1) AS no_offer_pct
FROM decision_events
WHERE createdat >= '2026-06-01T00:00:00.000Z'
GROUP BY 1
ORDER BY events DESC;

-- 3.4 — Offer rate by amount band (same banding as query 02.5).
SELECT
  CASE
    WHEN featurevector.amountcents <  100000 THEN 'a. <$1k'
    WHEN featurevector.amountcents <  500000 THEN 'b. $1k-5k'
    WHEN featurevector.amountcents < 1000000 THEN 'c. $5k-10k'
    WHEN featurevector.amountcents < 2500000 THEN 'd. $10k-25k'
    ELSE                                          'e. $25k+'
  END                                                                             AS amount_band,
  count(*)                                                                         AS events,
  round(100.0 * sum(CASE WHEN disposition = 'OFFERS' THEN 1 ELSE 0 END) / count(*), 1) AS offer_rate_pct
FROM decision_events
WHERE createdat >= '2026-06-01T00:00:00.000Z'
GROUP BY 1
ORDER BY 1;

-- 3.5 — Tier × amount-band heat grid (where the funnel leaks).
SELECT
  featurevector.tier                                                              AS tier,
  CASE
    WHEN featurevector.amountcents <  100000 THEN 'a. <$1k'
    WHEN featurevector.amountcents <  500000 THEN 'b. $1k-5k'
    WHEN featurevector.amountcents < 1000000 THEN 'c. $5k-10k'
    WHEN featurevector.amountcents < 2500000 THEN 'd. $10k-25k'
    ELSE                                          'e. $25k+'
  END                                                                             AS amount_band,
  count(*)                                                                         AS events,
  round(100.0 * sum(CASE WHEN disposition = 'OFFERS' THEN 1 ELSE 0 END) / count(*), 1) AS offer_rate_pct
FROM decision_events
WHERE createdat >= '2026-06-01T00:00:00.000Z'
GROUP BY 1, 2
ORDER BY 1, 2;

-- 3.6 — Top adverse-action reasons (why declines happen). reasonCodes is an
--       ARRAY<STRING> of RegBReasonCode; UNNEST to count each. Athena UNNEST;
--       Snowflake: LATERAL FLATTEN(input => reason_codes); BQ: UNNEST(reasonCodes).
SELECT
  reason_code,
  count(*)                                          AS occurrences
FROM decision_events
CROSS JOIN UNNEST(reasoncodes) AS t (reason_code)
WHERE createdat >= '2026-06-01T00:00:00.000Z'
  AND disposition = 'ADVERSE_ACTION'
GROUP BY 1
ORDER BY occurrences DESC;
