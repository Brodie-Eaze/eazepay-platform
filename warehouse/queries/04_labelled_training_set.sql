-- ============================================================================
-- 04 — LABELLED TRAINING SET  ★ THE MONEY QUERY ★
-- ============================================================================
-- Dialect: Athena / Presto SQL (primary).
-- Table:   decision_events
-- Purpose: produce a SUPERVISED training set — the allow-listed feature columns
--          (X) joined to the outcome label (y) — filtered to LABELLED rows.
--          This is the default pull a data scientist feeds into a training
--          pipeline. It mirrors the in-Postgres `decision_features_v1` view, but
--          over the warehouse JSONL so it scales.
--
-- ─────────────────────────────────────────────────────────────────────────────
-- ⚠️ LABELS LAG CAPTURE — READ THIS BEFORE YOU TRUST A RECENT WINDOW.
--   The outcome label (outcome.outcomeStatus / outcomeAt / fundedAmountCents) is
--   NULL at /v1/decide time. It is filled ASYNCHRONOUSLY by the LabelBackfillJob
--   (~every 15 min) from funding/decline events; repayment-performance labels
--   (repaid / delinquent / charged_off) arrive LATER still, from servicing. So:
--     • Rows captured very recently are LEGITIMATELY unlabelled — they are not
--       missing, they just haven't been labelled yet. (See query 01.6 for lag.)
--     • Do the label-join HERE, on the warehouse side, filtering to
--       `outcome.outcomestatus IS NOT NULL`. Never assume a fresh window is fully
--       labelled.
--     • For a clean supervised set, end the window comfortably BEFORE "now"
--       (e.g. capture cutoff ≥ the median label lag from query 01.6) so the
--       labelled fraction is high and you are not biasing toward fast-to-label
--       outcomes (survivorship).
-- ─────────────────────────────────────────────────────────────────────────────
--
-- FAIR-LENDING: X is the §2 decision-input set ONLY (FEATURE-DICTIONARY.md §2).
--   propensity_score is NOT included as a feature — it is the engine's own score
--   (target leakage). `state`/`brand` are kept for cohorting/fairness, flagged
--   as proxy-risk; do not let a model decline on geography beyond licensing.
-- PII: no raw bureau data. highsale_snapshot_id is a sealed-vault ref, not a
--   feature.
-- ============================================================================

-- 4.1 — THE TRAINING PULL. Pin ONE config_version + ONE feature_schema_version,
--        a closed capture window that ends before "now", and labelled rows only.
SELECT
  -- ── Keys / cohort (monitoring-only; NOT model features) ──────────────────
  e.decisionid                                      AS decision_id,        -- label-join / dedup key
  e.merchantid                                      AS merchant_id,        -- TENANT — scope or cohort by this
  e.configversion                                   AS config_version,     -- engine cohort (pin one)
  e.featureschemaversion                            AS feature_schema_version,
  from_iso8601_timestamp(e.createdat)               AS created_at,         -- time-aware split dimension

  -- ── X: the allow-listed feature vector (§2 decision-input columns) ───────
  e.featurevector.tier                              AS tier,
  e.featurevector.ficoband                          AS fico_band,
  e.featurevector.dti                               AS dti,                -- raw float; engine quantises to whole %
  e.featurevector.opentradelines                    AS open_tradelines,
  e.featurevector.approvabilitypct                  AS approvability_pct,  -- decision-input v2+ only
  e.featurevector.amountcents                       AS amount_cents,
  e.featurevector.annualincomecents                 AS annual_income_cents,-- 0 == NO signal, not low income
  e.featurevector.state                             AS state,              -- PROXY RISK — cohort/licensing only
  e.featurevector.brand                             AS brand,              -- PROXY RISK — routing/cohort only
  e.featurevector.priorapprovalrate                 AS prior_approval_rate,
  e.featurevector.priorisqualified                  AS prior_is_qualified,
  e.featurevector.priorconfidencescore              AS prior_confidence_score,

  -- ── Auxiliary engine outputs (cohort / baseline only — NOT features) ─────
  e.disposition                                     AS disposition,        -- engine decision (leakage as a feature)
  e.propensityscore                                 AS propensity_score,   -- engine's own score (leakage as a feature; use only as a calibration baseline, query 06)

  -- ── y: the supervised label ──────────────────────────────────────────────
  e.outcome.outcomestatus                           AS outcome_status,     -- funded|declined_post_offer|abandoned|charged_off|repaid|delinquent
  from_iso8601_timestamp(e.outcome.outcomeat)       AS outcome_at,
  e.outcome.fundedamountcents                       AS funded_amount_cents,-- NULL when not funded (regression target)
  -- Convenience binary classification target.
  CASE WHEN e.outcome.outcomestatus = 'funded' THEN 1 ELSE 0 END           AS label_funded
FROM decision_events e
WHERE e.configversion        = :config_version            -- e.g. 'config-2026.06.13-highsale-v2'
  AND e.featureschemaversion = :feature_schema_version    -- e.g. 1
  AND e.createdat >= :window_start                        -- e.g. '2026-06-01T00:00:00.000Z'
  AND e.createdat <  :window_end                          -- END BEFORE now() so labels have landed
  AND e.outcome.outcomestatus IS NOT NULL;                -- LABELLED ROWS ONLY

-- 4.2 — Label balance check (run before training). Class imbalance on
--        label_funded drives your sampling / weighting choice.
SELECT
  e.outcome.outcomestatus                           AS outcome_status,
  count(*)                                          AS rows,
  round(100.0 * count(*) / sum(count(*)) OVER (), 1) AS pct
FROM decision_events e
WHERE e.configversion = :config_version
  AND e.createdat >= :window_start
  AND e.createdat <  :window_end
  AND e.outcome.outcomestatus IS NOT NULL
GROUP BY 1
ORDER BY rows DESC;

-- 4.3 — Labelled-vs-unlabelled coverage for the SAME window (so you know how
--        much you're dropping by requiring a label, and whether the drop is
--        recency-biased). A large unlabelled tail near window_end = move
--        window_end earlier.
SELECT
  CASE WHEN e.outcome.outcomestatus IS NULL THEN 'unlabelled (lag/pending)' ELSE 'labelled' END AS label_state,
  count(*)                                                                                       AS rows,
  min(e.createdat)                                                                               AS earliest_capture,
  max(e.createdat)                                                                               AS latest_capture
FROM decision_events e
WHERE e.configversion = :config_version
  AND e.createdat >= :window_start
  AND e.createdat <  :window_end
GROUP BY 1;
