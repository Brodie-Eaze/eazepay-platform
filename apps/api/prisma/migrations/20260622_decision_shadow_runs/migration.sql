-- Live champion-challenger shadow run (ADR-0047, lane B9) — decision_shadow_runs.
--
-- One row per /v1/decide request for which a CHALLENGER config was registered
-- and shadow-run alongside the served (champion) config. Written best-effort
-- AFTER the served decision is durable, fully off the response path — a shadow
-- row is ANALYTICS, never the system of record. The decision_id join key is
-- UNIQUE so a retried/double shadow run writes at most one row per decision
-- (the writer uses ON CONFLICT (decision_id) DO NOTHING).
--
-- Carries NO PII: the join key + champion's tenant, the challenger config
-- version, the three stability booleans, the largest absolute propensity move,
-- and the per-lender INTEGER score deltas as JSONB. Same allow-listed surface as
-- decision_events — no surname/ZIP/FICO/DTI/income.
--
-- F-002 / ADR-0034 — RLS-scoped to the champion's merchant_id, mirroring
-- decision_events. The app_current_merchant() helper already exists (created in
-- 20260621_decision_rls). FORCE ROW LEVEL SECURITY is required because the app
-- connects as the table owner, which bypasses plain RLS.
--
-- Purely additive: one CREATE TABLE + two indexes + one FK + RLS. No
-- ALTER/DROP/TRUNCATE of any existing table. Sorts after
-- 20260622_model_activation_record.
--
-- NOTE: Brodie must run this migration manually: prisma migrate deploy

CREATE TABLE "decision_shadow_runs" (
  "id"                        UUID        NOT NULL DEFAULT gen_random_uuid(),
  -- FK → decision_records.id — the champion decision this run shadowed.
  "decision_id"               UUID        NOT NULL,
  -- Champion's resolved tenant (RLS scope); null on the World-A path.
  "merchant_id"               UUID,
  -- The challenger config the candidate ran under (content digest version).
  "challenger_config_version" TEXT        NOT NULL,
  -- Stability of the served outcome under champion vs challenger.
  "included_set_stable"       BOOLEAN     NOT NULL,
  "order_stable"              BOOLEAN     NOT NULL,
  "top_offer_stable"          BOOLEAN     NOT NULL,
  -- Largest absolute propensity move across included lenders (0 if none moved).
  "max_abs_score_delta"       INTEGER     NOT NULL,
  -- Per-lender propensity movement (champion → challenger), sorted by lender.
  "score_deltas_json"         JSONB       NOT NULL,
  "created_at"                TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT "decision_shadow_runs_pkey" PRIMARY KEY ("id"),
  -- Idempotent on the champion decision: at most one shadow row per decision.
  CONSTRAINT "decision_shadow_runs_decision_id_key" UNIQUE ("decision_id"),
  CONSTRAINT "decision_shadow_runs_decision_id_fkey"
    FOREIGN KEY ("decision_id") REFERENCES "decision_records" ("id") ON DELETE CASCADE
);

-- Operator reads: per-challenger soak windows + instability triage.
CREATE INDEX "decision_shadow_runs_challenger_config_version_created_at_idx"
  ON "decision_shadow_runs" ("challenger_config_version", "created_at");
CREATE INDEX "decision_shadow_runs_created_at_idx"
  ON "decision_shadow_runs" ("created_at");

-- ── RLS (F-002 / ADR-0034) — mirror decision_events ─────────────────────────
ALTER TABLE "decision_shadow_runs" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "decision_shadow_runs" FORCE ROW LEVEL SECURITY;

CREATE POLICY decision_shadow_runs_tenant_isolation ON "decision_shadow_runs"
  USING ("merchant_id" IS NOT DISTINCT FROM app_current_merchant())
  WITH CHECK ("merchant_id" IS NOT DISTINCT FROM app_current_merchant());
