-- F-002 / ADR-0034 — Row-Level Security on the decision tables.
--
-- Closes the structural half of the /v1/decide cross-tenant gap: even if an
-- ownership check is ever bypassed or a future query forgets its tenant
-- predicate, Postgres refuses to read or write a decision row that does not
-- belong to the request's tenant. RLS is the defense-in-depth backstop BEHIND
-- the F-001 application-layer ownership check, not a replacement for it.
--
-- Tenant source: a per-request GUC `app.current_merchant`, set
-- TRANSACTION-LOCALLY (`set_config(…, true)`) at the top of every decision
-- write/read transaction in services/orchestration/src/decision/
-- persistence.prisma.ts. Transaction-local is mandatory on a pooled
-- connection: the setting resets at COMMIT/ROLLBACK so it can never leak onto
-- the next request that reuses the same physical connection.
--
-- The GUC value is:
--   * a merchant UUID  → policy matches rows with that merchant_id
--   * '' (empty)       → policy matches rows with merchant_id IS NULL
--                        (the World A / consumer-direct, no-merchant decisions)
-- We normalise '' → NULL via NULLIF and compare with IS NOT DISTINCT FROM so a
-- NULL GUC matches NULL merchant_id and a UUID GUC matches that UUID. An
-- unset GUC also reads as NULL (current_setting(…, true) returns NULL when
-- missing), so a connection that never set the GUC sees only no-merchant rows
-- — fail-closed, never "see everything".
--
-- FORCE ROW LEVEL SECURITY is REQUIRED: the application connects as the table
-- owner, and a table owner BYPASSES plain RLS. Without FORCE the policies below
-- would be silently inert for exactly the role that matters. This is the most
-- common RLS footgun; we close it explicitly.

-- ── helper: the active tenant as a nullable uuid ─────────────────────────────
-- A STABLE SQL function so each policy reads identically and the planner can
-- cache it within a statement. SECURITY INVOKER (default) — it only reads the
-- caller's own GUC, holds no elevated rights.
CREATE OR REPLACE FUNCTION app_current_merchant() RETURNS uuid
  LANGUAGE sql
  STABLE
AS $$
  SELECT NULLIF(current_setting('app.current_merchant', true), '')::uuid
$$;

-- ── decision_records ─────────────────────────────────────────────────────────
ALTER TABLE "decision_records" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "decision_records" FORCE ROW LEVEL SECURITY;

CREATE POLICY decision_records_tenant_isolation ON "decision_records"
  USING ("merchant_id" IS NOT DISTINCT FROM app_current_merchant())
  WITH CHECK ("merchant_id" IS NOT DISTINCT FROM app_current_merchant());

-- ── decision_bases ───────────────────────────────────────────────────────────
-- decision_bases has no merchant_id column of its own (it is the encrypted
-- §615(a) basis, 1:1 with its record). It inherits tenancy through its parent
-- decision_records row: a basis is visible only when its decision_record is
-- visible under the active tenant. The EXISTS subquery is itself RLS-checked
-- (the policy on decision_records applies inside it), so this transitively
-- scopes the basis without duplicating a denormalised merchant_id.
ALTER TABLE "decision_bases" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "decision_bases" FORCE ROW LEVEL SECURITY;

CREATE POLICY decision_bases_tenant_isolation ON "decision_bases"
  USING (
    EXISTS (
      SELECT 1 FROM "decision_records" dr
       WHERE dr."id" = "decision_bases"."decision_id"
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM "decision_records" dr
       WHERE dr."id" = "decision_bases"."decision_id"
    )
  );

-- ── decision_events ──────────────────────────────────────────────────────────
ALTER TABLE "decision_events" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "decision_events" FORCE ROW LEVEL SECURITY;

CREATE POLICY decision_events_tenant_isolation ON "decision_events"
  USING ("merchant_id" IS NOT DISTINCT FROM app_current_merchant())
  WITH CHECK ("merchant_id" IS NOT DISTINCT FROM app_current_merchant());
