# Decision Engine v2 — Architecture & Build Plan

> How the Skeps / ChargeAfter-grade decisioning layer is built and plugged into the existing platform. Companion to the visual in the architecture pack and to `docs/PLATFORM-MAP.md` §6.3 (decision lens).

## Design principle

The engine is a **pipeline of pure, versioned, testable stages** that lives **inside** `OrchestrationService.evaluate()`, between candidate resolution (`registry.listEnabled`) and the adapter fan-out. Nothing else changes its contract:

- Lender **adapters keep their `quote(ctx)` signature** (`services/lender/src/lender.types.ts`).
- The **application state machine** (`services/application/src/state-machine.ts`) is untouched.
- The **money paths** are untouched.
- The **adverse-action path** is *fixed* (not changed) by inserting a reason-code mapper.

This is what makes it safe to build on a live platform: it's an insertion, not a rewrite.

## The seams it plugs into (verified in code)

| Seam | File | Change |
|---|---|---|
| Orchestrator fan-out | `services/orchestration/src/orchestration.service.ts` (~196–253) | Replace `listEnabled → flat parallel` with the pipeline |
| Adapter eval context | `services/lender/src/lender.types.ts` `LenderEvaluationContext` | Add `features`, `propensity`; **populate `riskScore`** (today read, never written) |
| Adapter port | `LenderAdapter.eligibility/quote` | **Unchanged** |
| Decision policy | `services/orchestration/src/decision/decision.service.ts` | Knockouts/affordability become the first eligibility rule-set |
| Credit input | `HighsaleSnapshot` (`creditTier`, `ficoBand`, sealed `payload`) | Decrypted + normalized in the Feature Assembler |
| Outcome audit | `LenderRoute` | + `propensity`, `tier`, `featureVectorHash` columns |
| AAN | `compliance-doc` `buildAdverseActionNotice` | Route codes through the mapper → never throws |

## The pipeline

1. **Feature Assembler** — `Application + ConsumerProfile + HighsaleSnapshot(decrypt payload) + DecisionInput` → a normalized, typed, **versioned `FeatureVector`** (creditTier, ficoBand, requestedAmount, term, residentState, monthlyIncome, monthlyObligations, **DTI**, tradeline aggregates, category, vertical). Deterministic — same inputs, same vector. Stamped `FEATURE_SCHEMA_VERSION`.

2. **Eligibility Engine (rules-as-data)** — a `LenderRule` matrix (per lender × product): state allow-list, FICO/creditTier band, min/max amount, max term, max DTI, category. Evaluated against the `FeatureVector` → `{ lenderId: eligible | ineligible(reasonCodes[]) }`. **Replaces the boolean `listEnabled`** and the hard knockouts. Editable in the admin console **without a deploy** — this is the "lender rules are data" property.

3. **Propensity Model** — for each eligible lender, `P(approve | lender, features)`.
   - **v1 (P2):** rules-derived prior + **Beta-Bernoulli smoothing** over historical `LenderRoute` outcomes, bucketed by `(lender, creditTier, amount-band)`. No training infra needed; calibrated from day one; improves as outcomes accrue.
   - **v2 (P6):** logistic / gradient-boosted model trained on outcomes, with an eval harness + champion/challenger — **only once outcome volume justifies it.**
   - Emits `PropensityResult { lenderId, pApprove, version, reasons[] }`. Governed under **SR 11-7** (model risk) and an **ECOA disparate-impact monitor**.

4. **EV Router** — `score = P(approve) × economics`, where economics blends expected consumer cost, EazePay take-rate, lender SLA, and conversion. Ranks lenders, assigns tiers → `WaterfallPlan { tiers[], stopRule }`.

5. **Waterfall Executor** — descends tiers **in propensity order**, parallel **within** a tier, and **stops when ≥N qualifying offers** (or budget/latency exhausted). Gates **soft→hard pull escalation** to only fire when EV justifies it. Calls the existing `adapter.quote(ctx)` — adapters unchanged. Writes a `LenderRoute` per outcome. *This is the "hybrid tier waterfall" the orchestrator comment already promises but doesn't yet implement.*

6. **Rank + Persist Offers** — existing `persistResults`: lowest total-repayable first, cap 5 → `Offers`, `status = offers_presented`.

7. **Reason-Code Mapper** *(P0 — fixes a live compliance bug)* — every lender/internal decline code (`affordability_fail`, `amount_above_max`, `term_out_of_range`, `risk_score_below_threshold`, `adapter_exception`, `adapter_timeout`, …) maps to the `ADVERSE_ACTION_REASON_CODES` admin taxonomy. Today an unmapped code makes `buildAdverseActionNotice()` **throw** → a declined consumer gets **no ECOA/FCRA notice**. The mapper closes that.

## World A vs World B (both supported by the same pipeline)

- **World A** = stages 1–4 — **catalog / rules-only prequal**: rank eligible lenders + indicative terms from published rules + propensity, **with no live lender call and no hard pull**. Powers an instant `/v1/decide` prequal surface.
- **World B** = stages 5–7 — **live routing**: actually call adapters in propensity order on consent/hard-pull.

The engine returns a **World-A prequal instantly** and **escalates to World-B live quotes** on consent. This is exactly the Skeps/ChargeAfter pattern: prequalify cheaply, then route the ones worth routing.

## Contracts (the testable boundaries)

- `FeatureVector` — versioned, pure, no I/O.
- `LenderRule` — data (Prisma row), admin-editable.
- `PropensityResult { lenderId, pApprove, version, reasons[] }`.
- `WaterfallPlan { tiers, stopRule }`.
- `DecisionRun` — the full audit record of one decision: inputs hash, `feature@v`, `model@v`, eligibility results, ordering, per-lender outcomes, final decision. **It is the legal basis for the adverse-action notice**, and the training signal for the feedback loop.

## New Prisma models

- `LenderRule` — per (lender, product) hard-eligibility matrix.
- `PropensityScore` — per (decisionRun, lender) score snapshot (or fold into `LenderRoute`).
- `DecisionRun` — the audit spine above.

## Compliance & governance (baked in, not bolted on)

- Every decision writes a `DecisionRun` → immutable audit outbox → AAN basis + 25-month retention.
- Propensity model under **SR 11-7**: documented purpose, validation, monitoring, versioning.
- **Fair-lending**: disparate-impact monitoring on propensity outputs (ECOA / Reg B).
- Reason codes **always** resolve to the taxonomy → compliant AAN every time.

## Build phases (each ships value, behind a flag, on a branch)

| Phase | Deliverable | Why first |
|---|---|---|
| **P0** | Reason-code mapper + write-back `riskScore` | Fixes a **live** compliance bug; tiny, high-value |
| **P1** | Feature Assembler + Eligibility-as-data (`LenderRule` + admin editor) | Makes **World A prequal** real; kills the boolean gate |
| **P2** | Propensity v1 (Beta-Bernoulli) + EV Router | Produces the **ordered** waterfall plan |
| **P3** | Waterfall Executor (tier descent, stop-on-enough, soft→hard) | **World B** live routing — the cost/latency win |
| **P4** | `DecisionRun` audit + admin decision-run inspector + propensity dashboard | Observability + regulator-defensibility |
| **P5** | Outcome feedback loop + recalibration + SR 11-7 + fair-lending monitor | Closes the learning loop |
| **P6** | Propensity v2 (logistic/GBM) + eval harness + champion/challenger | Only once outcome volume justifies it |

## Rails

Build on branches; no merge/deploy without explicit approval. PII-first (the Feature Assembler decrypts inside the trust boundary, never logs raw PII). Every stage is agent-governance-logged. The propensity model is a governed model from day one, not an afterthought.
