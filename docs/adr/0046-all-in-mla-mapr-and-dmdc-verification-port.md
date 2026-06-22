# ADR-0046: True all-in MLA MAPR (32 CFR 232.4) at the offer gate + a DMDC active-duty verification port

- **Status:** Accepted — **with a material caveat (see "Honesty caveat" and "Open items")**
- **Date:** 2026-06-22
- **Amended:** 2026-06-22 (credit/underwriting seat) — corrected the record: the
  all-in MAPR gate is **INERT** until lender adapters emit 32 CFR 232.4(c) covered
  charges into `feesCents`. The original text implied live all-in enforcement; it is
  not live. Added an honesty guard + contract test that surfaces the gap.
- **Deciders:** Brodie + Builder Council (credit/underwriting seat)
- **Implements:** Lane B8 — replace the single-APR MLA filter with an all-in MAPR fold; add a DMDC coverage-verification seam
- **Follows:** ADR-0030 (mlaCovered arrives with the credit pull), ADR-0028 (fixed-point integer-cents determinism), ADR-0012 (string-of-integer cents in hashable config)

## Honesty caveat (READ FIRST)

**The all-in MAPR gate is computationally correct but BEHAVIORALLY INERT today.**
`computeAllInMaprBps` folds `quote.feesCents`, but **no lender adapter populates
`feesCents` with the 32 CFR 232.4(c) covered charges.** Every adapter sets
`feesCents = dollarsToCents(o.originationFee) ?? 0n` — the consumer **origination
fee only** — and `covered-care.adapter.ts` hardcodes `feesCents: 0n` with a comment
that credit-insurance premiums are deliberately not folded in. The covered-charge
categories that actually push the MAPR above the interest APR (credit-insurance /
debt-cancellation premiums, ancillary-product fees, participation/application fees)
are **absent**. With `feesCents == 0` the MAPR **equals** `aprBps`, so for those
offers this gate is **behaviorally identical to the old interest-APR-only filter**.

Therefore: **MAPR enforcement is NOT represented as live.** The arithmetic is real
and tested; the _input_ it needs is not produced. This was "green tests, red
reality" — the tests proved the formula, not the enforcement. The amendment below
adds `maprChargesUnproven` + a contract test so the gap is loud, and the
orchestrator now **excludes** any MLA-covered offer whose `feesCents <= 0` (it
cannot be proven ≤ 36% all-in) rather than silently presenting it.

## Context

10 U.S.C. §987 and 32 CFR 232.4(c) cap the **Military Annual Percentage Rate
(MAPR)** at 36% for an MLA-covered borrower (active-duty servicemember or a
covered dependent). The MAPR is **not** the TILA interest APR. Per
32 CFR 232.4(c)(1), the MAPR must fold in, in addition to interest:

- finance charges associated with the consumer credit,
- credit-insurance premiums and fees for debt cancellation / debt suspension,
- fees for a credit-related ancillary product sold in connection with the credit,
- application fees and (for non-de-minimis cases) participation fees.

The pre-B8 gate (`orchestration.service.ts` `persistResults`) filtered approved
quotes on `quote.aprBps <= 3600` — the **interest APR only**. A lender whose
interest APR is 35% but whose covered application fee + credit-insurance premium
pushes the all-in cost of credit above 36% would have passed that filter and been
presented to a covered borrower. That is a 32 CFR 232.4 violation: the test was
run against the wrong number.

Separately, `mlaCovered` has only ever been a **bureau-supplied flag**
(`CrsSoftPull.mlaCovered`, default `false` when no real pull drives the
decision). The Department of Defense's authoritative source of MLA coverage is
the **DMDC MLA Active-Duty Status database** (the official `mla.dmdc.osd.mil`
service / Covered Borrower Identification). No live DMDC credentials exist in
this environment, so coverage cannot be verified authoritatively today — but the
seam to do so must exist so that binding a real adapter is a non-event, and so
the default (no DMDC, no coverage over-block) is explicit and audited.

## Decision

### 1. Compute a true all-in MAPR before the 36% test

Introduce a pure, deterministic `computeAllInMaprBps(quote, config)` (new module
`decision/engine/mla-mapr.ts`). It returns the all-in MAPR in integer basis
points by folding the quote's **covered charges** (`feesCents` — the lender's
application/participation fees + credit-insurance/debt-cancellation premiums +
other finance charges, all already summed into the quote's `feesCents` field)
onto the interest `aprBps`, annualized over the financed amount and term:

```
maprBps = aprBps + annualizedFeeChargeBps
annualizedFeeChargeBps = round( feesCents * 10000 * 12 / (amountCents * termMonths) )
```

- **Fixed-point only.** All arithmetic is BigInt over integer cents (ADR-0028);
  the include/exclude boundary is byte-identical on replay. The only `Number`
  conversion is the final bps, which is a small bounded integer.
- **Fail-closed on degenerate inputs.** A zero/negative financed amount or term
  cannot annualize a per-period charge; rather than divide-by-zero or silently
  drop the fee, the function returns `Number.POSITIVE_INFINITY` so the > cap test
  excludes the offer. A covered borrower is never shown an offer whose all-in
  cost cannot be proven ≤ 36%.
- **Monotonic vs. the old test.** When `feesCents == 0` the MAPR equals the
  interest APR, so a zero-fee offer that passed the old `aprBps <= 3600` filter
  still passes — no civilian-facing or zero-fee regression. The gate only ever
  becomes _stricter_ (folds in fees), never looser.

The MLA offer gate in `persistResults` now filters
`computeAllInMaprBps(quote) <= config.mlaMaprCapBps` instead of
`quote.aprBps <= 3600`. The cap is read from the pinned `EngineConfig`
(`mlaMaprCapBps: 3600`), not a magic literal, so the cap is owned by the
versioned, hashable config.

**Amendment (honesty guard).** Because `feesCents` does not yet carry covered
charges (see "Honesty caveat"), `computeAllInMaprBps(quote) <= cap` evaluating to
`true` for a `feesCents == 0` offer is **not a proof** that the all-in MAPR is at or
below 36% — it only proves the _interest_ APR is. The gate now additionally calls
`maprChargesUnproven(quote)` (`feesCents <= 0n`) and **excludes** any MLA-covered
offer whose covered charges are absent. An unprovable covered offer is treated
exactly like a cap breach (dropped, routed to `no_offer_mla`), so the pipeline never
presents a covered borrower an offer whose all-in cost it cannot enforce. This is
strictly conservative (it can only exclude more) and forces the gap to surface
instead of passing green.

The disposition is unchanged: an offer set fully excluded by the MAPR cap is
`no_offer_mla` (a **lender-side legal fact**, not an adverse action — the lender
legally cannot lend to a covered borrower at that all-in rate), routed through
`completeAsNoOffer` with `mla_mapr_cap_exceeded` and the `application.declined`
template, never an AAN (ADR-0029, `KNOCKOUT_META`).

### 2. Keep `exceedsMlaMaprCap` as the cheap pre-estimate

`knockouts.ts` `exceedsMlaMaprCap(estimatedAprBps, config)` stays exactly as-is:
a coarse program-envelope pre-filter against the tier's estimated max APR that
short-circuits the waterfall early for a covered borrower whose tier ceiling
already breaches the cap. It is explicitly **not** the definitive gate — its
docstring already says so, and B8 reinforces it: the authoritative all-in test is
the post-quote MAPR filter, which is the only place a concrete fee schedule
exists. The pre-estimate can only ever _over_-include relative to the real gate
(it ignores fees, so it is a lower bound on the all-in MAPR); the real gate is
the backstop.

### 3. A DMDC MLA active-duty verification port (stub adapter, OFF by default)

Add a port `DmdcMlaPort` (`decision/engine/dmdc-mla.port.ts`) and a stub
adapter `StubDmdcMlaAdapter` that mirrors the throw-free `CrsCreditPullAdapter`
discipline:

- `verify(input, { signal })` returns a discriminated `DmdcMlaResult`:
  - `{ status: 'covered' }` / `{ status: 'not_covered' }` — an authoritative
    DMDC determination (a real adapter would set these from the DMDC response).
  - `{ status: 'not_configured'; reason }` — **the stub's only outcome today.**
    No DMDC credentials are bound, so the stub returns this without any network
    call, nothing logged at warn/error (expected steady state).
  - `{ status: 'error'; code }` — network/timeout/non-2xx/parse for a real
    adapter; never PII, never a raw payload.

The orchestrator gains a throw-free `tryDmdcVerify()` helper and an
`@Optional()` injected `DmdcMlaPort`. The coverage resolution becomes:

```
authoritative DMDC 'covered'/'not_covered'  →  use it (overrides the bureau flag)
DMDC 'not_configured' / 'error' / unwired   →  fall back to softPull.mlaCovered ?? false
```

**Default behavior is byte-identical.** With no adapter bound (today),
`tryDmdcVerify()` returns `null`, the coverage falls back to
`softPull?.mlaCovered ?? false`, which — absent a real soft-pull — is `false`.
MLA-covered lenders stay OFF by default; no civilian is over-blocked by the 36%
cap. The same `mlaCovered` value flows into `runDecision`, `persistDecision`,
and `persistResults` so the decision still replays identically (ADR-0030/0033).

The `/v1/decide` World-A handler keeps `mlaCovered = false` (catalog-only
prequal does not pull a bureau or call DMDC — ADR-0031); the DMDC seam lives on
the funded-application orchestration path where a real pull and a real coverage
determination belong. The fork in ADR-0031 is untouched.

## Consequences

- The 36% test runs against the all-in MAPR **formula**, but — until adapters
  emit covered charges (Open item 1) — that formula receives no covered charges,
  so it is **inert** and equal to the interest-APR test for `feesCents == 0`
  offers. Do **not** describe all-in enforcement as live. The honesty guard
  (`maprChargesUnproven`) excludes covered offers whose charges are absent, so a
  covered borrower is not silently shown an offer the pipeline cannot enforce.
- The gate is **strictly conservative**: zero-fee offers are unaffected;
  degenerate quotes fail closed; the cap comes from versioned config.
- DMDC coverage is now a **bindable seam** with an authoritative override, not a
  hardcoded `false`. Binding a real adapter is a DI wiring change only — no call
  site changes — and the default stays civilian-safe and audited.
- No change to the catalog-only `/v1/decide` fork (ADR-0031): it neither pulls a
  bureau nor calls DMDC.

## Alternatives considered

- **Break `feesCents` into itemized covered components (premium, app fee,
  participation fee) on the quote.** Correct long-term, and **required** — see Open
  items. The original ADR claimed "the lender's `feesCents` already represents the
  covered charge total"; **that claim was wrong.** Adapters emit the origination fee
  only (or `0n`), so `feesCents` is NOT the covered-charge total and folding it does
  not implement the MLA methodology. Itemization (or at minimum a populated covered-
  charge total per offer) is a blocking prerequisite, not a "future ADR if".
- **Trust the bureau `mlaCovered` flag alone.** Rejected: the bureau flag is not
  the DoD authoritative source. The DMDC database is. The port makes the
  authoritative source the override while keeping the bureau flag as the
  fallback.
- **Call DMDC from `/v1/decide`.** Rejected: ADR-0031 forbids live external
  calls on the catalog-only prequal fork. DMDC belongs on the funded path.

## Open items — BLOCKING before all-in MAPR can be represented as live

1. **[ADAPTERS] Populate covered charges into the quote.** Each lender adapter must
   emit the 32 CFR 232.4(c) covered-charge total (credit-insurance / debt-
   cancellation premiums + ancillary-product fees + participation/application fees +
   other finance charges) — ideally itemized, at minimum a single covered-charge
   total distinct from the existing `feesCents` (origination fee). Until then the
   all-in gate is inert and `maprChargesUnproven` excludes covered offers.

2. **[LAWYER-REQUIRED] Finance-charge methodology + bona-fide-fee exclusion.** The
   exact set of charges that are "covered" under **32 CFR 232.4(c)** and which
   credit-card fees qualify for the **§232.4(d) bona-fide-fee exclusion** (and the
   "reasonable and customary" comparison) is a legal determination. This ADR does
   **not** implement that methodology and must **not** be read as doing so. The fold
   `maprBps = aprBps + annualized(feesCents)` is a placeholder shape, not a vetted
   MLA finance-charge computation. **Counsel sign-off is required** before any
   methodology is implemented or before MAPR enforcement is described as live.

3. **[VERIFICATION] DMDC live binding.** The DMDC port is a stub
   (`not_configured`); authoritative covered-borrower identification requires bound
   DMDC credentials. Until then coverage relies on the bureau `mlaCovered` flag,
   which defaults `false`.

4. **[DEFAULT-OFF] MLA-covered gating stays OFF by default.** `mlaCovered` defaults
   to `false` (persistResults option default, `/v1/decide` hardcode per ADR-0031,
   and `softPull?.mlaCovered ?? false`). The MLA filter runs only when
   `mlaCovered === true`. This is asserted by `mla-mapr.spec.ts`
   ("MLA coverage default" + "maprChargesUnproven" suites). Do not change the
   default without counsel sign-off on items 1–2.
