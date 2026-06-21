# ADR-0041: Reserve multi-tenant catalog scope in the snapshot fingerprint, and version + RFC-7807-harden the `/v1/decide` contract

- **Status:** Accepted
- **Date:** 2026-06-21
- **Deciders:** Brodie + Long-Horizon / Reversibility Council
- **Relates to:** ADR-0012 (money as string-of-integer cents), ADR-0014 (RFC-7807 problem details), ADR-0024 (ownership mismatch → 404), ADR-0027 (decision-engine placement / standalone-pure), ADR-0028 (decision semantics / replay / content-addressed snapshot id), ADR-0031 (catalog-only prequal seam), ADR-0033 (decision persistence + §615(a) basis), ADR-0034 (decision tenant isolation — JWT claim + RLS)
- **Closes:** ELEVATION-AUDIT recs #1 (GAP-1, near-permanent) and #2 (GAP-2, hard-to-reverse) — the two "reversibility-before-merge" items

## Context

The elevation audit scored architecture/reversibility 82/100 — strong ports,
replay, and durability — but flagged two seams that are **cheap to widen now**
and **expensive to widen after the engine is live**:

- **GAP-1 (near-permanent).** The catalog fingerprint
  (`CatalogProductFingerprint` → `fingerprintCatalog` → `buildSnapshot`) has **no
  notion of which tenant's catalog was evaluated.** Today there is a single
  global catalog, so this is invisible. But `effectiveCatalogSnapshotId` is the
  content-addressed id that every `DecisionEvent` and every replayed §615(a)
  basis is bound to (ADR-0028), and decisions accumulate against it for the
  **25-month FCRA/ECOA retention window.** The moment a per-merchant or
  per-marketplace catalog is introduced, two different tenants with byte-identical
  catalog _content_ would collide onto the **same** `effectiveCatalogSnapshotId`
  — which is an audit lie: "this decision saw catalog X" would no longer
  uniquely identify _whose_ catalog X. Adding tenancy to the fingerprint _after_
  millions of decisions are retained against the current ids would **re-mean
  every prior id** and break replay/audit continuity. This is a schema-shaped,
  near-permanent decision.

- **GAP-2 (hard-to-reverse).** The `POST /v1/decide` contract has two soft spots
  that harden cheaply now and ripple once a partner integrates against them:
  1. **The `/v1/` version segment is owned by the bootstrap, not the route.** The
     controller is `@Controller()` + `@Post('decide')`; the `/v1/` prefix exists
     only because `apps/api/src/main.ts` and `decide-service.main.ts` both call
     `app.setGlobalPrefix('v1')`. The version a partner depends on is therefore a
     **silent, invisible dependency** on a bootstrap line the controller can't
     see — a refactor of either bootstrap could silently re-version a live
     contract with no compile-time signal.
  2. **Error bodies are ad-hoc.** The controller throws
     `BadRequestException({ message, errors })` and
     `InternalServerErrorException('catalog_unavailable')`. The global
     `ProblemExceptionFilter` (ADR-0014) _does_ coerce these into problem+json,
     but only via its **lossy status→code fallback** (`bad_request`,
     `internal_error`) — so the contract a partner parses carries **no stable
     machine `code`** for "validation failed" vs "catalog unavailable" vs
     "persist failed," and the field-error shape (`fieldErrors` map) does not
     match the RFC-7807 `errors: [{ path, message, code }]` shape ADR-0014
     mandates. Once a partner branches on these shapes, every drift is a breaking
     change.

Both are pre-merge fixes precisely because the cost of being wrong scales with
time and integration: a 25-month-retained fingerprint and a partner reading the
wire contract are exactly the two clocks that make "we'll refactor later" false.

## Decision

### 1. Reserve tenant scope in the catalog fingerprint seam (GAP-1) — reserve, do NOT implement

- Add **nullable** `merchantId?: string | null` and `marketplaceId?: string | null`
  to `CatalogProductFingerprint` (`snapshot.ts`).
- Add the same nullable scope to `CatalogSourcePort.listEnabled(opts?)`
  (`catalog-source.port.ts`).
- Add an optional, nullable `catalogScope` to `buildSnapshot()` and fold it into
  the snapshot id **only when present**, and into the `LenderCatalogService`
  cache key.
- **Byte-identical invariant (behaviorChanged=false).** With `merchantId` /
  `marketplaceId` **absent or `null`** — i.e. today's single global catalog —
  the catalog fingerprint, the snapshot id, the cache key, and therefore every
  `effectiveCatalogSnapshotId` and decision MUST be **byte-identical** to the
  pre-ADR behaviour. This is enforced by a dedicated test that pins the literal
  fingerprint/snapshot hashes for the unscoped path. We do **not** implement
  multi-catalog routing, per-tenant queries, or scope resolution. We only make
  the seam _admit_ tenancy so adding it later is additive, never re-meaning.

How the byte-identical guarantee is achieved: the scope is folded in **only when
a non-null scope value exists.** An all-null / absent scope contributes nothing
to the hashed payload, so `stableJsonSha256` and `sha256Hex` see the exact same
bytes they see today. (Equivalently: null scope ≡ "the global catalog," which is
the one catalog that exists, so its id must not move.)

### 2. Version + RFC-7807-harden the `/v1/decide` contract (GAP-2)

- **Version segment owned by the route/controller.** Introduce a controller-local
  `DECIDE_API_VERSION = 'v1'` and `DECIDE_ROUTE = 'decide'`, assert the controller
  is mounted under that version, and document that the bootstrap global prefix
  MUST equal `DECIDE_API_VERSION`. The version a partner depends on is now a
  **named, testable contract constant** in the controller's own file, not an
  invisible bootstrap side-effect. We deliberately do **not** move the literal
  into the controller path string (which under `setGlobalPrefix('v1')` would
  double to `/v1/v1/decide`); instead the constant is the single source of truth
  the contract test pins, so a bootstrap change that re-versions the route fails a
  test rather than silently shipping.
- **RFC-7807 problem+json with stable codes.** Replace the ad-hoc
  `BadRequestException`/`InternalServerErrorException` bodies with `ProblemError`
  from `@eazepay/shared-utils` (the ADR-0014 helper the platform already uses),
  carrying stable machine `code`s:
  - `decide_request_invalid` (422) — Zod parse failure; field errors mapped to
    the RFC-7807 `errors: [{ path, message, code }]` shape.
  - `catalog_unavailable` (503) — catalog load failed; transient, retryable.
  - `decision_persist_failed` (500) — basis dead-lettered inside
    `persistDecision`.
    The IDOR/tenant 404 path (ADR-0024/0034) is left as `NotFound`-shaped
    problem+json — the opaque, no-existence-leak 404 is a deliberate security
    contract and stays a single `not_found` code.
- **Contract test that fails on response-shape drift.** A spec pins the
  problem+json envelope (`type`/`title`/`status`/`code` + the `errors` element
  shape) and the success envelope keys, so any field rename, code change, or
  status change is a red test, not a silent partner break.

### 3. DEFER the JSON-number → string cents change

The success response still serialises money as JSON numbers (`estimatedAprBps`,
`estimatedMaxCents`, `propensityScore`). ADR-0012 says money is string-of-integer
cents on the wire, and the long-term contract should follow. **We defer this**
because it ripples into the partner-portal embed adapter
(`apps/partner-portal/lib/decision-engine.ts`, mirrored by `wire.ts`), which
currently reads these as numbers — changing it here without the adapter is a
two-sided break. This is the **next deliberate contract step** and is owned by a
future ADR once the embed cutover (ADR-0038) lands; it is intentionally NOT in
this slice.

## Alternatives considered

- **Do nothing now, add tenancy when multi-catalog ships (GAP-1).** Rejected.
  By then decisions are retained against tenancy-blind ids for up to 25 months;
  retrofitting re-means every prior `effectiveCatalogSnapshotId` and breaks
  replay/audit. The whole point is that the seam is cheap _only_ before data
  accumulates.
- **Make scope non-nullable / always-present (GAP-1).** Rejected — it would
  change every current id (there is no tenant today), violating the
  byte-identical invariant and re-meaning the one catalog that exists.
- **Bake `'v1'` into the controller path (GAP-2).** Rejected — doubles to
  `/v1/v1/decide` under the existing global prefix; the constant-as-contract +
  test is the non-fragile equivalent.
- **Rely on the global `ProblemExceptionFilter` fallback (GAP-2).** Rejected —
  it produces generic status-derived codes and the wrong field-error shape, so
  partners get no stable `code` taxonomy, exactly what ADR-0014 exists to prevent.
- **Do the string-cents change now (GAP-2).** Deferred, not rejected — it is a
  real contract improvement but a two-sided break without the embed adapter.

## Consequences

- **Easier:** introducing a per-merchant / per-marketplace catalog later is now
  purely additive — pass a non-null scope and the new ids are distinct, while
  every historical (null-scope) id is provably unchanged.
- **Easier:** a partner integrating against `/v1/decide` gets a stable,
  documented error taxonomy and a version segment that is a named contract, not a
  bootstrap accident; drift is caught by CI.
- **Harder / discipline:** new error codes must be added to the controller's code
  set and the contract test, not invented inline (same discipline ADR-0014 asks
  for platform-wide).
- **Deferred debt, tracked:** the JSON-number → string-cents migration is the
  explicit next contract step; until then the success body remains number-typed
  and the embed adapter is unchanged.

## Compliance / risk notes

- **PII-first (FCRA/ECOA):** no PII or credit data enters the fingerprint, the
  cache key, or any problem+json `detail`/`errors`. `merchantId`/`marketplaceId`
  are tenant identifiers, not consumer data. Problem `detail` never echoes the
  request body (ADR-0014 PII rule); validation errors carry only field paths +
  Zod codes, never values.
- **Audit continuity:** the byte-identical invariant test is the guardrail that
  proves no historical `effectiveCatalogSnapshotId` moved — the property the
  25-month retention window depends on.
- **Reversibility:** this ADR's whole purpose is to _preserve optionality_ — it
  reserves the tenancy seam and pins the wire contract so the genuinely
  hard-to-reverse decisions (tenant-scoped catalogs; the wire shape a partner
  depends on) can be made deliberately later instead of by accident now.
