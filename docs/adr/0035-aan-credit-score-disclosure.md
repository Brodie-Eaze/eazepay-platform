# ADR-0035: Adverse-action notice carries the FCRA §615(a)(1)/§1100F credit-score disclosure when a score drove the decline

- **Status:** Accepted
- **Date:** 2026-06-21
- **Deciders:** Brodie + Builder Council (credit/underwriting seat)
- **Implements:** ELEVATION-AUDIT finding **G1**

## Context

FCRA §615(a)(1) (as amended by Dodd-Frank §1100F) requires that when a
**numerical credit score** was used in taking adverse action on a credit
application, the notice must disclose:

1. the score the creditor used,
2. the range of possible scores under the model used (e.g. 300–850),
3. up to four **key factors** that adversely affected the score
   (FCRA §609(f)(2)/§615(a)), ordered by impact, and
4. the identity and contact details of the consumer reporting agency that
   furnished the score.

This is distinct from the **Reg B / ECOA §1002.9** _principal reasons for the
action_ (the decline reason codes). Conflating the two — or omitting the score
block when a score was used — is a standalone statutory defect.

### The defect (G1)

The CRS adapter already computes every §615(a) field — `score`,
`scoreRangeLow/High` (300/850), `keyFactors` (≤4, impact-ordered), and
`bureauName: 'crs'` — in `mapResult()`
(`services/orchestration/src/decision/engine/credit-pull.crs.adapter.ts:335-351`).

But those fields are **dropped at three points** before the notice:

1. `attemptPull()` narrows the rich `CreditPullResult` down to the
   engine-facing `CrsSoftPull` projection, which carries only
   `fico/vantage/dti/openTradelines/mlaCovered/permissiblePurpose/snapshotId`
   — **not** the score-range, key-factors, or bureau identity
   (`credit-pull.crs.adapter.ts:170-178`).
2. The orchestration AAN call site invokes
   `generateAdverseActionNoticeForApplication(applicationId)` with **no
   `bureau` opt** (`orchestration.service.ts` ~line 194).
3. The renderer emits the bureau / score / key-factors block **only when
   `content.bureau` is present** — so with no opt threaded, the block never
   renders (`compliance-doc.service.ts:131-155`,
   `render/adverse-action-pdf.ts:88-117`).

Net: on every score-driven decline the §615(a)(1) disclosure is silently
absent. The data exists; it is unwired.

### The seam constraint

At `generateAdverseActionNoticeForApplication` time the score is **not
retrievable as plaintext**:

- The numeric score + key-factors are not persisted to any plaintext queryable
  column. They live only inside the **encrypted** `DecisionBasis` (the
  `CanonicalPrequal` echo carries `ficoBand`; the basis score block carries the
  _propensity_ model factors, not the bureau §615(a) key-factors) and inside the
  **encrypted** `HighsaleSnapshot.payloadCiphertext`. Reading either requires a
  vault unmask (ADR-0017), which the AAN call site cannot perform.
- The engine-facing `CrsSoftPull` projection the orchestrator holds live in
  `evaluate()` **omits** the score-range, key-factors, and bureau identity by
  design (it carries only what the engine reasons over).

So the value reaches the renderer along exactly one clean path: **threaded
in-process at decline time, from the live pull, through the AAN call site**,
without persisting consumer credit data to the queryable spine or any log.

## Decision

**1. The bureau/score disclosure is an explicit, typed input to the AAN
generator.** `generateAdverseActionNoticeForApplication(applicationId, opts)`
already accepts an optional `bureau: BureauContributor`. We keep that as the
single channel and define a dedicated `AanBureauDisclosure` input plus a
`bureauContributorFromDisclosure()` resolver in compliance-doc that fills the
CRA **identity + contact** from a vetted per-bureau registry (the consumer never
receives a blank or fabricated CRA address) and formats the
`scoreRangeDisplay` from `scoreRangeLow/High`.

**2. The score block renders MANDATORILY when a score was used — not
optionally.** Previously the renderer printed the score sub-block only if
`score !== undefined && scoreRangeDisplay`. We split the contract:

- When a score **was used in the decision** (`scoreWasUsed: true` on the
  disclosure), the bureau block AND the credit-score sub-block are **required**;
  the builder throws if the numeric score or range is missing rather than
  shipping a notice that claims a score was used but omits it.
- When **no score was used** (thin-file / fallback path), the bureau block may
  still render to name the CRA (if a report was pulled) but the score sub-block
  is correctly absent — there is no score to disclose, and inventing one is
  itself an FCRA defect.

**3. PII-first.** The score and key-factors are consumer credit data. They ride
**only** on the in-process notice path into the rendered PDF (which already has
25-month retention and presigned-only access). They are **never** logged and
**never** written to the queryable decision spine or any audit `after` payload.

**4. No invented Reg B reasons.** The §615(a) key-factors are the
**score-impacting factors from the bureau**, rendered in their own labelled
sub-block. They are explicitly NOT mapped into, mixed with, or substituted for
the Reg B principal-reason codes (which continue to flow through
`normalizeDeclineCodes`). The two lists stay separate on the notice, as the
statutes require.

## The score-value seam (documented, not papered over)

This change makes the AAN renderer **correctly disclose the score whenever the
disclosure is supplied**, and wires the call site to supply everything available
**in-process without an unmask**: the bureau identity (`crs`), the score range
(300–850 for FICO), and `scoreWasUsed`.

The **numeric score value and the key-factors** are computed by the read-only
CRS adapter but currently discarded at the `attemptPull()` narrowing. Two seams
own the last mile and are **out of this change's file ownership**:

- **Preferred (one-line, adapter-owned):** widen the `CrsSoftPull` projection +
  the `attemptPull()` 'ok' mapping to also surface `score`, `scoreRangeLow`,
  `scoreRangeHigh`, `keyFactors`, `bureauName` (the adapter already has them in
  `result`). The orchestration call site is already written to forward these
  straight into the disclosure the moment the projection carries them.
- **Alternate (persistence/vault-owned):** read the §615(a) fields back from the
  encrypted basis / HighsaleSnapshot via a JIT unmask at notice time (ADR-0017),
  mirroring the existing `recipientOverride` unmask seam.

Until one of those lands, the call site supplies the disclosure with
`scoreWasUsed` keyed off whether a real CRS pull drove the decision and
populates the score/key-factors **only if the projection carries them** — it
**never hardcodes or fabricates a score**. When the score is unavailable, the
notice still names the CRA and the Reg B reasons; it does not assert a score it
cannot substantiate. The wiring is complete and inert-safe: the day the adapter
projection widens, the full §615(a)(1) disclosure renders with **zero further
changes** to compliance-doc or the call site.

## Consequences

- A score-driven decline now produces a notice that satisfies §615(a)(1)/§1100F
  the instant the upstream projection carries the score — the renderer and call
  site no longer drop it.
- The mandatory-when-used contract means a future regression that omits the
  score on a `scoreWasUsed: true` disclosure fails **loud** (builder throw) in
  the same fail-closed spirit as the ECOA-02 reason-code mapper.
- One residual seam remains (the adapter projection / unmask), explicitly scoped
  and owned elsewhere, with the wiring on this side already complete.

## Code references

- `services/compliance-doc/src/notices/adverse-action.types.ts` — `AanBureauDisclosure`, mandatory-score contract.
- `services/compliance-doc/src/notices/bureau-contributor.ts` — CRA registry + `bureauContributorFromDisclosure()`.
- `services/compliance-doc/src/notices/adverse-action-builder.ts` — mandatory score validation.
- `services/compliance-doc/src/render/adverse-action-pdf.ts` — score sub-block (required when used).
- `services/compliance-doc/src/compliance-doc.service.ts` — threads `disclosure` → `bureau`.
- `services/orchestration/src/orchestration.service.ts` — AAN call site supplies the disclosure on score-driven declines.
