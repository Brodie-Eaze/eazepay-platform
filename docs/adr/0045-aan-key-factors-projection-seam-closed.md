# ADR-0045: Close the §615(a)(1) key-factors seam — widen `CrsSoftPull` so the score, range, and ≤4 key factors reach the adverse-action notice

- **Status:** Accepted
- **Date:** 2026-06-22
- **Deciders:** Brodie + Builder Council (credit/underwriting seat)
- **Implements:** ELEVATION-AUDIT finding **G1** (last mile) — first-loan compliance blocker
- **Follows:** ADR-0035 (which scoped this exact seam as "Preferred (one-line, adapter-owned)")

## Context

ADR-0035 wired the FCRA §615(a)(1)/§1100F credit-score disclosure end-to-end
through the adverse-action-notice path: the disclosure type
(`AanBureauDisclosure`), the CRA registry resolver
(`bureauContributorFromDisclosure`), the mandatory-when-used builder
validation, and the PDF renderer (which already prints a labelled **key
factors** sub-block) are all complete and consume `keyFactors`.

ADR-0035 left **one residual seam open and explicitly scoped to a follow-on**:

> **Preferred (one-line, adapter-owned):** widen the `CrsSoftPull` projection +
> the `attemptPull()` 'ok' mapping to also surface `score`, `scoreRangeLow`,
> `scoreRangeHigh`, `keyFactors`, `bureauName` (the adapter already has them in
> `result`). The orchestration call site is already written to forward these
> straight into the disclosure the moment the projection carries them.

The CRS adapter's `mapResult()` already computes all five §615(a) fields, but
`attemptPull()` narrowed the rich `CreditPullResult` down to a five-signal
`CrsSoftPull` projection (`fico/vantage/dti/openTradelines/mlaCovered` +
`permissiblePurpose/snapshotId`) that **dropped** `score`/`scoreRangeLow`/
`scoreRangeHigh`/`keyFactors`/`bureauName`. As a result, a score-driven decline
shipped the adverse-action notice **without the statutory §609(f) key factors**
— the data existed but was unwired at this one narrowing.

This is the **first-loan compliance blocker**: a §615(a)(1) notice that asserts
a score was used but omits the impact-ordered key factors is a standalone
statutory defect.

## Decision

Land exactly the "Preferred (one-line, adapter-owned)" path ADR-0035 blessed.
No new statutory semantics are introduced; this closes a wiring seam an existing
accepted ADR already specified. It is recorded as an ADR only because it clears a
named first-loan compliance blocker.

**1. Widen the `CrsSoftPull` projection.** Add the §615(a) disclosure fields
(`score`, `scoreModel`, `scoreRangeLow`, `scoreRangeHigh`, `keyFactors`,
`bureauName`) to `CrsSoftPull`. These are the bureau's §615(a) disclosure
inputs, **distinct** from the engine signals (`fico/dti/...`) and **distinct**
from the Reg B principal-reason codes. `fico` stays as the engine-facing alias of
`score` (the tier derivation already reads `pull.fico`), so the engine path is
byte-identical.

**2. Surface them in `attemptPull()`'s 'ok' mapping.** Forward
`result.score/scoreModel/scoreRangeLow/scoreRangeHigh/keyFactors/bureauName`
into the projection (the adapter already holds them in `result`). The ≤4 cap is
already enforced in `mapResult()`; nothing new is computed.

**3. Forward them in `toAanDisclosure()`.** The call site now reads the score,
range, and key factors straight from the (now-wider) projection instead of
hardcoding 300/850 and omitting key factors. It still **never fabricates**: the
disclosure carries only what a real pull returned; `scoreWasUsed` remains keyed
off a finite FICO; a thin-file pull discloses no score.

## PII-first (unchanged from ADR-0035)

The score and key factors are consumer credit data. They ride **only** on the
in-process notice path into the rendered PDF (25-month retention, presigned-only
access). They are **never** logged and **never** written to the queryable
decision spine or any audit `after` payload. The existing PII-first regression
(no `fico`/`score`/`580` in any audit row) is retained and extended to assert no
key-factor strings leak into audit rows either.

## No invented Reg B reasons (unchanged)

The §615(a) key factors are the bureau's score-impacting factors, rendered in
their own labelled sub-block. They are NOT mapped into, mixed with, or
substituted for the Reg B principal-reason codes (fixed Model Form C-1 set),
which continue to flow through `normalizeDeclineCodes` unchanged.

## Consequences

- A score-driven decline now produces a §615(a)(1)/§1100F-complete notice: CRA
  identity + contact, the score the decision used, its range, AND the ≤4
  impact-ordered key factors. The first-loan compliance blocker is cleared.
- The mandatory-when-used builder throw (ADR-0035) still fails loud on any
  future regression that marks `scoreWasUsed: true` but drops the score/range.
- No residual seam: the adapter computes, the projection carries, the call site
  forwards, the renderer prints. The alternate vault-unmask path (ADR-0035) is
  no longer needed for the CRS aggregator and is not implemented.

## Code references

- `services/orchestration/src/decision/engine/credit-pull.crs.adapter.ts` — widen `CrsSoftPull` + `attemptPull()` 'ok' mapping.
- `services/orchestration/src/orchestration.service.ts` — `toAanDisclosure()` forwards score/range/key factors from the projection.
- `services/compliance-doc/src/notices/bureau-contributor.ts` — already resolves key factors (unchanged).
- `services/compliance-doc/src/render/adverse-action-pdf.ts` — already renders the key-factors sub-block (unchanged).
