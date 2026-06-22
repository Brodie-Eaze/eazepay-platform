-- SR 11-7 model-ACTIVATION trail (ADR-0042) — model_activations.
--
-- One APPEND-ONLY row per activation event: the operator action that promoted a
-- model version to ACTIVE. The persisted, AUTHORITATIVE source of truth for
-- "which version is active"; the PROPENSITY_MODEL_VERSION env var is retained
-- only as a break-glass override / incident rollback (ADR-0036, ADR-0042).
--
-- The examiner's first question, answered durably: who activated which version,
-- when, on what fairness-gate evidence, and why. A deactivation / rollback is a
-- NEW row (a later activated_at for the same kind), never an UPDATE — the row
-- history IS the change-control trail. The latest row per kind names the ACTIVE
-- version.
--
-- Carries NO PII: model versions, the fairness-gate verdict (pass flag + ratio
-- + threshold + flagged GROUP labels, never applicant data), actor ids, and a
-- free-text reason the operator MUST keep PII-free (same contract as
-- decision_dlq.failure_reason).
--
-- Purely additive: one CREATE TABLE + one index. No ALTER/DROP/TRUNCATE. Sorts
-- after 20260621_decision_rls.
--
-- NOTE: Brodie must run this migration manually: prisma migrate deploy

CREATE TABLE "model_activations" (
  "id"                       UUID        NOT NULL DEFAULT gen_random_uuid(),
  -- Governance axis. PROPENSITY today; reusable for config / per-lender axes.
  -- The latest row per kind is the ACTIVE version for that axis.
  "kind"                     TEXT        NOT NULL,
  -- The activated model version (content-addressed artefact id). Resolves
  -- through propensityModelRegistry.get() — fail-closed if unregistered.
  "model_version"            TEXT        NOT NULL,
  -- Actor who/what performed the activation (SR 11-7 change control).
  "activated_by_type"        TEXT        NOT NULL,
  "activated_by_id"          TEXT        NOT NULL,
  -- Did the activated version clear the four-fifths gate? FALSE is never written
  -- — activateModel() fails closed (ADR-0042), mirroring register().
  "fairness_gate_passed"     BOOLEAN     NOT NULL,
  -- adverse-impact ratio + threshold as INTEGER fixed point ×10000 (no floats
  -- persisted): e.g. 0.83 → 8300. Mirrors the APR-as-bps convention.
  "fairness_ratio_bps"       INTEGER     NOT NULL,
  "fairness_threshold_bps"   INTEGER     NOT NULL,
  -- Group labels (proxy buckets) flagged sub-threshold; empty on a clean pass.
  -- Monitoring dimensions, never applicant data (ADR-0029).
  "fairness_flagged_groups"  TEXT[]      NOT NULL DEFAULT ARRAY[]::TEXT[],
  -- Human-readable activation rationale. MUST be PII-free (operator contract).
  "reason"                   TEXT        NOT NULL,
  "activated_at"             TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT "model_activations_pkey" PRIMARY KEY ("id")
);

-- Resolve the ACTIVE version per kind = the latest activated_at. Serves the
-- ORDER BY activated_at DESC LIMIT 1 read on the hot entry path.
CREATE INDEX "model_activations_kind_activated_at_idx"
  ON "model_activations" ("kind", "activated_at" DESC);
