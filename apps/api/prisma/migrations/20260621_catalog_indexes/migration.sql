-- ELEVATION-AUDIT perf R1 — catalog read-path composite indexes.
--
-- Hot query (services/orchestration/src/decision/catalog.service.ts):
--
--   SELECT ...
--   FROM lender_products lp
--   JOIN lenders         l  ON l.id = lp.lender_id
--   WHERE lp.enabled = true
--     AND l.enabled  = true
--   ORDER BY l.priority ASC, lp.id ASC
--
-- Pre-fix there was no index whose leading column is `enabled` and that
-- carries `lender_id` for the join, so Postgres sequential-scanned
-- `lender_products`; `lenders.enabled` was likewise unindexed and
-- `lenders.priority` (the ORDER BY key) was not covered. The partial
-- indexes from 20260616_aan_deadline_no_offer_indexes lead with `id`, so
-- they do NOT serve the enabled-filter + lender_id-join + priority-sort
-- shape — these two composite indexes do.
--
--   1. lender_products (enabled, lender_id) — drives the WHERE lp.enabled
--      filter and feeds the hash/merge join key on lender_id from the
--      filtered side without touching the heap for the predicate.
--   2. lenders (enabled, priority) — drives WHERE l.enabled and supplies
--      the ORDER BY l.priority ordering from the index.
--
-- Both are created CONCURRENTLY so we never take an ACCESS EXCLUSIVE lock
-- on these admin-written tables. CONCURRENTLY CANNOT run inside a
-- transaction block — Prisma runs each statement in its own implicit
-- transaction, so do NOT wrap these in BEGIN/COMMIT.
--
-- NOTE: Brodie must run this migration manually: prisma migrate deploy

CREATE INDEX CONCURRENTLY IF NOT EXISTS "lender_products_enabled_lender_id_idx"
  ON "lender_products" ("enabled", "lender_id");

CREATE INDEX CONCURRENTLY IF NOT EXISTS "lenders_enabled_priority_idx"
  ON "lenders" ("enabled", "priority");
