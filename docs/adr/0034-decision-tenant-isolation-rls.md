# ADR-0034: Decision-engine tenant isolation — JWT tenant claim + Postgres RLS

- **Status:** Accepted
- **Date:** 2026-06-21
- **Deciders:** Brodie + Security/Hardening Council
- **Relates to:** ADR-0011 (immutable audit via outbox), ADR-0015 (idempotency keys), ADR-0016 (PII-vault envelope encryption), ADR-0024 (ownership mismatch → 404), ADR-0027 (decision-engine placement / module-first), ADR-0028 (decision semantics / replay), ADR-0033 (decision persistence + §615(a) basis)
- **Closes:** ELEVATION-AUDIT P0 #1 — F-001 (IDOR), F-002 (tenant claim + isolation), F-003 (principal-scoped idempotency)

## Context

`POST /v1/decide` runs and **durably persists** a real FCRA/ECOA credit
decision plus an encrypted §615(a) basis. The shipped handler (P7b) had three
compounding gaps, all found by multiple independent audit agents:

1. **F-001 — IDOR / no ownership check.** The handler keyed entirely off the
   body's `applicationId` with **no verification that the application belongs to
   the caller** — while the sibling `booking.controller.ts` does it correctly 30
   lines away. Any authenticated user could run + persist a decision (and a
   forged compliance record) against **any** application id, and read another
   consumer's stored decision back via the idempotent replay path.
2. **F-002 — no tenant identity, no isolation.** `merchantId` was hardcoded
   `null` on every durable row; the access JWT carried **no tenant claim**; and
   there were **no RLS policies** on any `decision_*` table. Tenancy was not
   reserved at the seam at all — the only thing between merchant A's decisions
   and merchant B was application code that wasn't even checking.
3. **F-003 — caller-unbound idempotency.** The replay key was
   `applicationId:sha256(inputs)` with **no caller binding**, so a replay could
   surface a decision created by a different principal.

This is the highest-confidence P0 in the elevation audit. The fix is
load-bearing (a new security posture + a new tenant identity that the runtime
relies on), so it gets an ADR per the worktree rails.

## Decision

Defense-in-depth tenant isolation in **three layers**, application-layer first,
database-layer as the backstop:

### Layer 1 — application-layer ownership (F-001)

`DecideController` now performs the same ownership check as
`BookingController`, **before** the engine runs or anything is written:

- Look up the `Application` by `applicationId`, selecting `userId` + `merchantId`.
- Reject with an **identical 404** (`ADR-0024`) when the application is absent
  **or** is not owned by `req.user` — no existence leak between "doesn't exist"
  and "not yours".
- Pass the owning application's **real `merchantId`** into `persistDecision`
  (was hardcoded `null`), so every durable row carries its true tenant.

### Layer 2 — a tenant claim on the access JWT (F-002)

The access token gains a `mid` claim (the merchant the session is scoped to, or
`null` for consumer-direct / unscoped platform sessions). It is:

- Minted server-side in `TokenService.mint(userId, sessionId, merchantId?)` from
  the user's resolved membership — **never** from a request body.
- Read back in `verifyAccess` (undefined → `null` for tokens minted before the
  claim existed) and attached to `SessionContext.merchantId` by `JwtAuthGuard`.

`DecideController` then adds a tenant cross-check: when the session is
merchant-scoped, the application's `merchant_id` MUST equal the session's — a
merchant-B token can never decide on a merchant-A application, same opaque 404.

### Layer 3 — Postgres Row-Level Security (F-002 backstop)

`decision_records`, `decision_bases`, and `decision_events` get `ENABLE` +
**`FORCE ROW LEVEL SECURITY`** with a policy scoped by a per-request GUC
`app.current_merchant` (migration `20260621_decision_rls`).

- `FORCE` is mandatory: the app connects as the table owner, who **bypasses**
  plain RLS. Without `FORCE` the policies are silently inert for the one role
  that matters. (This is the classic RLS footgun; we close it explicitly.)
- The GUC is set **transaction-locally** (`set_config('app.current_merchant',
$mid, true)`) as the first statement of every decision write/read transaction
  in `persistence.prisma.ts`. Transaction-local is the only correct scope on a
  **pooled** PrismaClient connection — the setting resets at COMMIT/ROLLBACK so
  it can never leak onto the next request that reuses the same socket.
- An unset / empty GUC reads as `NULL` (`current_setting(…, true)` +
  `NULLIF(…, '')`), and the policy compares with `IS NOT DISTINCT FROM`, so a
  NULL tenant matches the no-merchant (World A) rows and a connection that never
  set the GUC sees **only** no-merchant rows — fail-closed, never "see all".
- `decision_bases` carries no `merchant_id` of its own; its policy is an
  `EXISTS` against `decision_records` (itself RLS-checked), so it inherits
  tenancy from its parent decision 1:1.

### Layer 4 — principal-scoped idempotency (F-003)

`deriveIdempotencyKey(request, merchantId?)` now binds the tenant into the key:
`merchant:<mid>:<applicationId>:<inputsHash>` when a merchant scope applies,
falling back to the legacy `<applicationId>:<inputsHash>` for the unscoped
World A path (so existing rows + the pure-core tests are stable). A foreign
tenant replaying the exact same body derives a **different** key → cache miss →
a fresh decision under its own scope, never a read of the original. The key is
also the AAD seed for the sealed basis (ADR-0033), so the basis is transitively
tenant-bound too. The Prisma adapter recovers the tenant from this key to set
the RLS GUC on the replay read.

## Alternatives considered

- **RLS only (no app-layer check).** Rejected: a forgotten `set_config` on a new
  query path would fail _open to the owner role under plain RLS_, and RLS gives a
  worse error surface (empty result vs explicit 404). App-layer ownership is the
  primary control; RLS is the backstop, per `pii-first-design` defense-in-depth.
- **App-layer check only (no RLS).** Rejected: leaves tenancy unreserved at the
  data seam — exactly the structural gap the audit flagged. One missed predicate
  on a future analytics/reporting query re-opens cross-tenant reads.
- **Session-level GUC (`set_config(…, false)`) set in an interceptor.**
  Rejected: PrismaClient pools connections, so a session-scoped GUC set outside
  the writing transaction is not guaranteed to land on the same physical
  connection as the write, and would **leak** onto the next request on that
  socket. Transaction-local set inside the writing transaction is the only
  pooling-safe option.
- **Denormalise `merchant_id` onto `decision_bases`.** Rejected as redundant:
  the basis is strictly 1:1 with its record; the `EXISTS` policy is exact and
  avoids a second source of truth that could drift.

## Consequences

- Every decision write/read now opens (or already is) a transaction so the GUC
  can be set transaction-locally. `findByIdempotencyKey` and `captureEvent`
  gain a wrapping `$transaction`; `persist` already had one. Negligible cost
  (one extra round-trip-free `set_config` per decision).
- The `mid` claim is additive and back-compatible: pre-rotation tokens with no
  `mid` resolve to `null` (consumer-direct scope), so the change ships without a
  forced re-login. Merchant-portal sessions populate `mid` at their next login.
- Idempotency keys for **merchant-scoped** decisions change shape. This is safe:
  the decision tables are new (P7b, unmerged), so there is no historical key to
  preserve; World A (unscoped) keys are unchanged.
- RLS is now load-bearing for the decision tables. Any future job that reads
  `decision_*` MUST set `app.current_merchant` (or run as a role granted
  `BYPASSRLS` for cross-tenant analytics) — documented here as the contract.

## Compliance notes

- FCRA §615(a) basis confidentiality (ADR-0016/0033): RLS adds a database-level
  guarantee that one tenant cannot read another's encrypted basis row even via a
  query that forgets its tenant predicate.
- ECOA/Reg B record integrity: the forged-compliance-record write vector
  (F-001) is closed — a decision can only be persisted against an application
  the caller owns, with that application's true merchant on the row.
- SOC 2 (logical access / tenant separation): tenant identity is now asserted by
  a signed claim and enforced at both the application and storage layers.

## Load-bearing code references

- `services/orchestration/src/decide.controller.ts` — F-001 ownership check +
  tenant cross-check; passes real `merchantId` into `persistDecision`.
- `services/auth/src/internal/token.service.ts` — `mid` claim mint + verify.
- `services/auth/src/auth.types.ts` — `SessionContext.merchantId`.
- `services/auth/src/guards/jwt-auth.guard.ts` — attaches `merchantId` to `req.user`.
- `services/orchestration/src/decision/engine/persistence.ts` — F-003
  tenant-bound `deriveIdempotencyKey`.
- `services/orchestration/src/decision/persistence.prisma.ts` — transaction-local
  GUC plumbing (`setMerchantGuc`, `merchantIdFromKey`).
- `apps/api/prisma/migrations/20260621_decision_rls/migration.sql` — the policies.
