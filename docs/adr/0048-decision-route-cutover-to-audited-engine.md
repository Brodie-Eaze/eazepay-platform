# ADR-0048: `POST /api/v1/decision-engine` converges onto the AUDITED persisting engine

- **Status:** Accepted
- **Date:** 2026-06-22
- **Deciders:** Brodie + Builder Council
- **Relates to:** ADR-0031 (catalog-only prequal), ADR-0033 (decision persistence + §615(a) basis), ADR-0038 (embed cutover to audited engine — this ADR closes the case ADR-0038 deferred), ADR-0028 (shadow parity), ADR-0029 (`no_offer` vs `adverse_action`)
- **Audit finding:** ELEVATION-AUDIT P1-1 ("Two live engines") — the **persisting** consumer route, follow-on to ADR-0038's embed cutover.

## Context

ADR-0038 cut the **embed** surface (`POST /api/embed/prequal`) onto the audited
engine via a pure portal-local mirror, and **explicitly deferred** the other
live caller of the legacy un-audited scorer (ADR-0038 §Consequences, "Full
convergence later"):

> when the embed stage gains a real (consented) soft pull and a durable
> application, it should move to the persisting `/v1/decide` HTTP path so there
> is exactly **one** engine _and_ one basis writer. That is a larger,
> human-approved step …

`POST /api/v1/decision-engine` is exactly that case **today** — it is not the
embed stage:

- it already carries **real inputs** (the body's `prequal` supplies the actual
  `tier`/`state`/`income` — there are **no** fabricated `tier:'B'`/`state:'US'`
  placeholders, unlike the pre-ADR-0038 embed);
- it already has a **durable application** (a real UUID `applicationId`), a
  **partner session** + ownership check (`assertResourceOwnership`), and an
  **FCRA permissible-purpose gate** (`verifyFCRAConsent`, SEC-FCRA-02);
- it **persists** the decision to `decisions` + an `application_events` audit row.

But it persists through the **legacy, un-audited** scorer
(`lib/decision-engine.ts` `evaluateDecision` → `scoreLender` →
`internalReasonToRegB` with the `brand_mismatch → GEOGRAPHY` defect ADR-0029
corrects). So a live, consumer-facing route writes **decisions + the §615(a)
basis through an un-audited writer**. That is a first-loan blocker and a control
gap: a regulator replay of these rows reconstructs an un-audited decision, and a
decline can carry the false GEOGRAPHY reason code.

## Constraint that shapes the fix

Same boundary as ADR-0038: `apps/` cannot import
`@eazepay/service-orchestration` (it drags express/Prisma/BullMQ into the
Next.js bundle and the apps↔services separation is deliberate — see `wire.ts:13`
and `decision-engine-shadow.ts`). **Unlike** the embed, the correct cutover
target here **is** the persisting `POST /v1/decide` controller — this route
already satisfies everything `/v1/decide` requires (real UUID application, an
authenticated principal, a persistence contract). The audited engine's whole
point on this surface is that it is the **one persisting writer**: the pure
portal-local mirror used for the embed is the **wrong** primitive here because it
deliberately persists nothing, and this route's audit contract depends on a
durable `decisions`/§615(a) basis row.

Reaching the persisting `/v1/decide` from the portal means an authenticated
service-to-service HTTP call: minting an internal service token and writing a
second §615(a) basis path. ADR-0038 and `decision-engine-shadow.ts` both
document this as a **control change requiring explicit human approval** —
specifically Brodie's prod cutover go (this branch is HELD pre-merge).

## Decision

**Introduce a feature-flagged seam — `DECISION_ROUTE_USE_AUDITED_ENGINE` — that
routes this route's persistence through the AUDITED engine, with the legacy
`evaluateDecision` retained behind the flag as the rollback path. Brodie
approves the production cutover separately; the legacy path is not deleted.**

The audited engine is reached through an **injectable port**
`AuditedDecisionEngine` (`lib/audited-decision-engine.ts`), exactly the
discipline already sanctioned for the shadow seam (`decision-engine-shadow.ts`'s
`ShadowDecisionEngine`). The production default binding is
`notConfiguredAuditedEngine`, which returns `{ configured: false }` rather than
guessing the JWT-guarded, PII-persisting `/v1/decide` HTTP integration. The
real HTTP/JWT/service-token binding is the documented, human-approved next step;
wiring it is a one-file change to the binding, not the route.

### Flag semantics (fail toward safe + reversible)

`isAuditedDecisionRouteEnabled()` mirrors the insecure-flag idiom in
`decision-engine-shadow.ts` / `env.ts` (truthy only for `1|true|yes|on`,
case-insensitive):

- **Non-production:** defaults **ON** (audited) so CI + local dev exercise the
  converged path. Set `DECISION_ROUTE_USE_AUDITED_ENGINE=0` to force legacy
  locally.
- **Production:** defaults **OFF** (legacy) so the live consumer surface does not
  change behaviour until Brodie's explicit go. Set
  `DECISION_ROUTE_USE_AUDITED_ENGINE=1` to cut over.

### Selection logic in the route

1. Auth, ownership, DB-availability, and the FCRA consent gate are **unchanged**
   and run **before** any engine selection — neither engine is reached without a
   verified permissible purpose (SEC-FCRA-02 fail-closed).
2. If the flag is ON **and** the audited engine binding reports `configured`,
   the route calls `auditedEngine.decide(...)` — persistence + the §615(a) basis
   are written by the **audited** writer (the `/v1/decide` controller's
   `persistDecision`, ADR-0033). The route returns the audited
   `DecisionResult`.
3. Otherwise (flag OFF, or flag ON but binding **not** configured — the
   production default), the route falls back to the legacy `evaluateDecision`.
   An audited-requested-but-unbound call is logged
   (`decision_engine.audited.not_configured`) so a flag-ON-but-unwired prod is
   **observable**, never a silent legacy serve.

### Why a port + not-configured default (not a direct HTTP call now)

The HTTP binding requires a service token + a second persistence path — a
control change held for Brodie's go. Shipping the **seam** now (port + flag +
tests + the legacy fallback) makes the cutover a single reviewed binding swap
under the flag, with the rollback already proven. This is the same staged
posture as the shadow seam: land the wiring default-safe, leave the
human-approved integration as the documented next step.

## What is deprecated / retired

- `lib/decision-engine.ts` `evaluateDecision` is **already** `@deprecated`
  (ADR-0038). This ADR adds the route-level note that its **last persisting
  consumer caller** is now behind the `DECISION_ROUTE_USE_AUDITED_ENGINE`
  rollback flag. Remaining callers after this change (verified by grep, see
  Consequences) are: (a) this route's flag-OFF rollback path, (b) the embed
  route's `EMBED_DECISION_ENGINE=legacy` rollback path (ADR-0038), and (c) the
  decision-engine shadow baseline (`decision-engine-shadow.ts`, ADR-0028). All
  three are rollback/validation paths, not new traffic. The function is **not
  deleted** — deletion waits until both prod cutovers (embed + this route) are
  approved and the shadow baseline is retired.

## Consequences

- **No behaviour change in production on merge.** The flag defaults OFF in prod,
  so the live consumer route keeps running the legacy path until Brodie's go.
  Non-prod (CI/dev) defaults ON so the converged path is continuously exercised.
- **One audited writer once cut over.** With the flag ON and the binding wired,
  decisions + §615(a) basis for this route are written by the audited
  `persistDecision` (ADR-0033), idempotent and replayable — closing the
  un-audited-writer gap on the persisting consumer surface.
- **Reversible.** `DECISION_ROUTE_USE_AUDITED_ENGINE=0` (or unsetting it in
  prod) restores the legacy path instantly; the legacy code is retained.
- **Remaining work (human-approved):** wire the real `/v1/decide` HTTP binding
  into `auditedDecisionEngine` (service token + S2S auth) and flip the prod flag.
  Until then the prod default binding is `notConfiguredAuditedEngine`, so even a
  premature prod flag-ON fails **safe** to the legacy path with a loud log line.

## Alternatives considered

1. **Delete the legacy path and hard-cut to the audited engine now.** Rejected:
   this branch is HELD pre-merge; a consumer-facing behaviour change on a money
   surface requires Brodie's explicit prod go, and a rollback path must exist.
2. **Import `@eazepay/service-orchestration` into the portal and call
   `runDecision` directly.** Rejected (same as ADR-0038): violates the
   apps↔services boundary, drags the NestJS/Prisma/BullMQ runtime into the
   Next.js bundle, and — critically — `runDecision` is pure/no-persist, so it
   would **not** write the durable `decisions`/§615(a) basis this route's audit
   contract requires.
3. **Reuse the embed's pure `runEmbedDecision` mirror.** Rejected: it
   deliberately persists nothing and skips the tier/state knockouts that this
   route (which HAS real tier/state) must apply — it is the right primitive for
   the no-PII embed, the wrong one for the persisting, real-input route.
4. **Wire the HTTP binding in this same change.** Rejected: minting a service
   token + opening a second §615(a) persistence path is the control change held
   for Brodie's approval. Shipping the default-safe seam now makes that a single
   reviewed binding swap later.
