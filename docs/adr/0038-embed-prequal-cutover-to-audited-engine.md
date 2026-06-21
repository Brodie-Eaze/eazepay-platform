# ADR-0038: Embed/portal prequal runs the AUDITED catalog engine, not the legacy scorer

- **Status:** Accepted
- **Date:** 2026-06-21
- **Deciders:** Brodie + Builder Council
- **Relates to:** ADR-0027 (placement/ports), ADR-0028 (decision semantics / shadow parity), ADR-0029 (fairness posture — `no_offer` vs `adverse_action`), ADR-0031 (catalog-only prequal), ADR-0033 (decision persistence boundary)
- **Audit finding:** ELEVATION-AUDIT P1-1 ("Two live engines")

## Context

The elevation audit found **two live decision engines**:

1. The **AUDITED** engine in `services/orchestration/src/decision/engine/*`
   (`runDecision` → honest `KNOCKOUT_META`, fixed-point scorer, snapshot-bound,
   replayable). Reachable only via the JWT-guarded, **PII-persisting**
   `POST /v1/decide` controller.
2. The **legacy, un-audited** scorer `apps/partner-portal/lib/decision-engine.ts`
   (`scoreLender` / `SAMPLE_LENDERS`, `internalReasonToRegB`). This is what the
   **live, deployed** merchant-embed surface (`POST /api/embed/prequal`) actually
   runs today.

The embed path was not only running the wrong engine, it fed it **fabricated
inputs**: `tier:'B'`, `state:'US'`, `annualIncomeCents:0` were hardcoded into
`evaluateDecision()` because the embed stage — by design — is the PII boundary
and collects **no** SSN/DOB/address/income (see the iframe contract in
`route.ts`). The legacy engine then:

- injected a fake `tier:'B'` into the band-based scorer (a propensity number
  computed against a guessed tier), and
- emitted `tier_mismatch:*` → `CREDIT_PROFILE_NEGATIVE` and `brand_mismatch:*` →
  **GEOGRAPHY** adverse-action codes — the exact legacy defect ADR-0029 corrects
  (a lender that does not serve a brand vertical is a routing fact, **not** a
  statement that "we do not grant credit in your state").

The embed never surfaces excluded lenders to the consumer (offers are projected
to consumer-best included-only by `toConsumerBestOffers`), so the bad reason
codes were not consumer-visible — but the **included set** was being computed by
an un-audited scorer against a fabricated tier. That is the live-traffic gap.

## Constraint that shapes the fix

`apps/` cannot import `@eazepay/service-orchestration` (the NestJS package pulls
in `express`, `@prisma/client`, BullMQ — the whole runtime — and the codebase
deliberately keeps the apps↔services boundary: `partner-portal` does not depend
on the orchestration package; see `wire.ts:13` and `decision-engine-shadow.ts`).
And `POST /v1/decide` is the **wrong** cutover target for the embed stage:

- it requires a real UUID `applicationId` bound to a DB-backed `Application`
  with an ownership check (F-001), which the embed does **not** have (no PII, no
  application row yet — `applicationId` is `embed_<requestId>`);
- it requires a JWT the public embed key cannot mint;
- it **persists** a credit decision + encrypted §615(a) basis. Driving the embed
  through it would open a **second PII-persistence path** keyed off a synthetic
  application — explicitly a control change requiring human approval
  (`decision-engine-shadow.ts` documents this).

## Decision

**The embed/portal prequal serves the AUDITED engine's pure decision core via a
portal-local server-side adapter — never the legacy `scoreLender`.**

The audited `runDecision(prequal, products, opts)` is **pure, synchronous,
no-IO, no-persist, replayable** (ADR-0031). It is the correct primitive for the
embed: real audited knockouts + honest dispositions, no application row, no PII
write. Because the package cannot be imported, the adapter is a **faithful
portal-local mirror** of `runDecision` + `evaluateProgramEnvelope` +
`evaluateLenderKnockouts` + `KNOCKOUT_META`, applied over `SAMPLE_LENDERS` mapped
to `CatalogProductFingerprint`. This is the **same mirroring discipline** already
sanctioned for `decision-engine-shadow.ts` (which mirrors `shadow-comparator.ts`)
and the wire types (which mirror `wire.ts`). The adapter returns the exact
`DecideResponse` shape `{ rankedLenders }`, so `toConsumerBestOffers` and the
embed response shape are **byte-identical** — no SDK/wire change.

### Real inputs at the embed stage (no more fabrication)

The embed body carries only `amountCents`, `termMonths`, `vertical`, `consent`.
It has **no** tier, state, or income — and must not invent them. So the adapter
runs the **brand + amount** projection of the audited engine, which is exactly
the subset that is valid without a bureau pull:

- **program amount envelope** (audited `evaluateProgramEnvelope`),
- **per-lender brand knockout** → `brand_mismatch` is `no_offer` (suppressed,
  ADR-0029), so brand-locked lenders simply do not appear — no false GEOGRAPHY,
- **per-lender amount envelope** (`amount_below_min` / `amount_above_max`).

The `tier` and `state` knockouts are **SKIPPED at the embed stage** because the
data does not exist. Under FCRA/Reg B a thin/no-hit file is **not** an
adverse-action — fabricating a tier to force a `tier_mismatch` decline (the
legacy behaviour) is the defect, not the fix. Propensity at the embed stage uses
the audited config's neutral tier anchor purely to populate the wire
`estimatedAprBps` band the consumer-best sort keys on; it is never surfaced as a
number (the embed strips `propensityScore`). The authoritative tier/state/income
decision happens later in the booking flow with a real soft pull.

### Flag + rollback

The cutover is gated by `EMBED_DECISION_ENGINE` (default **`audited`** on this
branch). Setting it to `legacy` restores `evaluateDecision()` for instant
rollback. The legacy scorer is **not deleted** — it stays reachable behind the
flag and is also still the baseline the shadow comparator diffs (ADR-0028); it
is marked `@deprecated` with a pointer here.

### What is retired

- `apps/partner-portal/lib/decision-engine.ts` `scoreLender` / `runInternalEngine`
  / the legacy `internalReasonToRegB` brand→GEOGRAPHY mapping: marked
  `@deprecated` (live embed traffic no longer calls them; the legacy
  `evaluateDecision` remains as the flagged rollback + shadow baseline only).
- `services/orchestration/src/decision/decision.service.ts` `assumed_stub`
  affordability duplicate: marked `@deprecated`. It is a second,
  HARD_KNOCKOUTS-based affordability path that duplicates the audited engine's
  `evaluateProgramEnvelope` + the scorer's amount handling, and injects a
  `$6k/$2k` placeholder — the same class of fabricated-input defect as the embed
  `tier:'B'`. It is not on the `/v1/decide` hot path (`decide.controller.ts` uses
  `runDecision`/`aggregateDecision`, not `DecisionService`). Deprecating it
  removes the duplicate without a behaviour change to any served path.

## Consequences

- **Live embed traffic now serves audited decisions.** The served included-set is
  computed by the audited knockouts/dispositions, not the legacy band scorer on a
  fabricated tier. This is a deliberate **behaviour change** to the live surface
  (the response _shape_ is unchanged; the _contents_ are now engine-correct).
- **No new PII path.** The adapter is pure and persists nothing — it does not open
  a second §615(a) basis write, so ADR-0033's persistence boundary is intact.
- **Mirror-drift risk** is the same accepted risk as `decision-engine-shadow.ts`:
  the portal-local adapter must track the audited `KNOCKOUT_META` /
  `evaluateProgramEnvelope` semantics. Mitigated by (a) deriving the catalog rows
  from the same `SAMPLE_LENDERS` the legacy path used, (b) unit tests that pin the
  honest dispositions (brand → suppressed, amount → excluded), and (c) the
  standing shadow comparator that already diffs the two engines pre-cutover.
- **Full convergence later:** when the embed stage gains a real (consented) soft
  pull and a durable application, it should move to the persisting `/v1/decide`
  HTTP path so there is exactly **one** engine _and_ one basis writer. That is a
  larger, human-approved step (new auth/identity + a second persistence path) and
  is out of scope here; this ADR closes the _un-audited-engine_ gap now.

## Alternatives considered

1. **Call `POST /v1/decide` over HTTP from the embed route.** Rejected: requires a
   real application + JWT + ownership row the embed does not have, and opens a
   second PII-persistence path keyed off a synthetic application (control change,
   human approval required).
2. **Add `@eazepay/service-orchestration` as a portal dependency and import
   `runDecision` directly.** Rejected: violates the apps↔services boundary, drags
   the entire NestJS/Prisma/BullMQ runtime into the Next.js bundle, and hits the
   ADR-0033 unresolved-dep problem in this worktree.
3. **Keep the legacy scorer but fix its brand→GEOGRAPHY mapping in place.**
   Rejected: leaves two divergent engines live forever and does not address the
   fabricated-tier input; the audit's ask is one audited engine on the seam.
