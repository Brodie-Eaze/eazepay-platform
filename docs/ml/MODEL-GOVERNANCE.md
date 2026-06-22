# Decision Engine — Model Governance (SR 11-7 Applied Here)

> **Audience:** anyone publishing, validating, or activating a config version or
> a propensity model in the EazePay decision engine — data scientists, ML
> engineers, the model-risk reviewer, and the operator who flips the env flag.
> **Scope:** the controlled path from "I have a candidate" to "it serves live
> traffic." **Companion docs:** [DATA-SCIENTIST-ONBOARDING.md](./DATA-SCIENTIST-ONBOARDING.md)
> (how to build a candidate) and [FEATURE-DICTIONARY.md](./FEATURE-DICTIONARY.md)
> (what it may read).

This is **SR 11-7 (Supervisory Guidance on Model Risk Management) applied to
this engine, concretely** — not a restatement of the guidance. Every control SR
11-7 asks for has a named artefact in this repo. Where a control is a code
primitive, this doc cites the file.

---

## 1. The two governed objects

The engine has **two** independently versioned, governed artefacts. Both follow
the same `publish → shadow → fairness → activate` ladder, but they version
different things:

| Object               | What it pins                                                          | Versioned by                                                   | Activated by                                                                        |
| -------------------- | --------------------------------------------------------------------- | -------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| **Engine config**    | Scorer weights, tier bases, APR bands, the hard envelope, the MLA cap | `CONFIG_VERSION` / `configVersion` (config.ts)                 | Publishing a new frozen `EngineConfig` constant + selecting it in the decision path |
| **Propensity model** | The per-lender `P(approve)` function and its weights                  | `version` on `PerLenderPropensity` (lender-propensity.port.ts) | `PROPENSITY_MODEL_VERSION` env via the model registry (model-registry.ts)           |

> **The propensity model governs the live decision (ADR-0036).** The
> catalog-only hot path (`decide()`, decide.ts) scores its single,
> lender-independent propensity (ADR-0031) **through**
> `propensityModelRegistry.resolveActive()` — NOT a direct `scorePropensity()`
> call. So flipping `PROPENSITY_MODEL_VERSION` to a registered, fairness-gated
> version actually moves the served decision; an unconfigured deploy resolves the
> seeded heuristic and is byte-identical to today. (Before ADR-0036 the registry
> was dead code — the hot path called the scorer directly and the env flip
> governed nothing; M-1 in the elevation audit.)
>
> **Two registries, two axes.** `propensityModelRegistry` is the **version
> axis** the env flip selects — "which ONE scoring mechanism is ACTIVE across
> all lenders" — and is what `decide()` routes through. `lenderModelRegistry` +
> `ModelBackedPropensityScorer` are the **lenderId axis** — "is there a TRAINED
> model for THIS lender, else the byte-identical linear fallback" — the World-B
> per-lender routing seam scored per-lender inside the orchestration descent, not
> on the catalog-only single-compute path.

> Why two? The **config** is the coefficient/threshold blob the _heuristic_
> scorer is pure mechanism over (scorer.ts, ADR-0028). The **model** is the
> pluggable per-lender propensity that can _replace_ the heuristic
> (lender-propensity.port.ts). Re-tuning weights is a config rev; swapping the
> scoring _function_ is a model rev. They share one ladder so the governance
> story is identical regardless of which you change.

---

## 2. SR 11-7 mapped to this engine

SR 11-7 rests on three pillars: **(1) robust development & documentation**,
**(2) effective validation**, and **(3) governance, policies & controls.** Here
is each pillar's concrete realisation.

### Pillar 1 — Development, implementation, and documentation

| SR 11-7 expectation                    | How this engine satisfies it                                                                                                                                                                                                                   |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Sound design with a clear purpose      | The engine's purpose, two-stage design (hard eligibility → propensity), and scope boundaries are in **ADR-0028** and the **gap audit** (`docs/DECISION-ENGINE-GAP-AUDIT.md`).                                                                  |
| Documented inputs and theory           | Every feature is documented in **FEATURE-DICTIONARY.md** with type, source, and role. Prohibited bases are excluded by construction (ADR-0029).                                                                                                |
| Reproducible by construction           | **Fixed-point, integer-only scored path** (scorer.ts) — a single labelled float→int boundary, no `Math.pow`/`Math.round`/float. Identical inputs + the same version pins replay **byte-identically** (ADR-0028, `replay.ts`).                  |
| Version everything that affects output | `configVersion` + the four engine version pins + `effectiveCatalogSnapshotId` are recorded on **every** decision (`DecisionRecord`, `DecisionEvent.engine_version`). A behaviour change → new digest → new snapshot id (config.ts header).     |
| Capture the development data           | Every decision writes an immutable `DecisionEvent` (decision-event.ts) — the allow-listed feature vector, the signed score contributions, the disposition, the version pins, and a label hook. This is the training substrate (ONBOARDING §1). |

### Pillar 2 — Validation (independent, before live use)

| SR 11-7 expectation                        | How this engine satisfies it                                                                                                                                                            |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Evaluate conceptual soundness              | Code review of the candidate impl (it must be **pure + deterministic**, return an integer 0..100, and read only `PropensityFeatures` — lender-propensity.port.ts).                      |
| Ongoing monitoring & process verification  | **Shadow comparison** on real traffic (`compareConfigShadow`, config-shadow.ts) quantifies exactly what the candidate moves while served behaviour stays stable.                        |
| Outcomes analysis / benchmarking           | The `DecisionEvent` log + `outcome_status` labels let you benchmark candidate vs served against realised funding/repayment (warehouse-export.ts → the warehouse).                       |
| Disparate-impact / fair-lending validation | The **four-fifths disparate-impact gate** (disparate-impact.ts) run through `evaluateFairnessGate` (fairness-gate.ts) is a **launch gate, not a backlog item** (ADR-0029 §5). §4 below. |
| Reproducible validation                    | The shadow comparator and the fairness gate are themselves **pure** (ADR-0027) — same fixture + config + catalog → same verdict, so a validation result is replayable and auditable.    |

### Pillar 3 — Governance, policies, and controls

| SR 11-7 expectation                     | How this engine satisfies it                                                                                                                                                                                                                                                                                                                                                                                          |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A model inventory                       | `propensityModelRegistry.versions()` is the live inventory of registered models; the frozen `EngineConfig` constants are the config inventory (config.ts). The hot path (`decide()`) resolves the ACTIVE entry from this same registry (ADR-0036), so the inventory is load-bearing, not decorative.                                                                                                                  |
| Controlled activation, not ad-hoc edits | Activation is a **persisted, append-only `model_activations` record** (ADR-0042) — `ModelActivationService.activateModel()` writes the version + actor + fairness verdict + reason. The persisted record is **authoritative**; `PROPENSITY_MODEL_VERSION` env is retained as a break-glass override (incident rollback). A new frozen constant activates a config. Rollback is a new activation row (or an env flip). |
| Fail closed on misconfiguration         | The registry **fails closed**: an unknown/duplicate version throws (model-registry.ts) — a misconfigured activation is loud, never a silent downgrade. `activateModel()` also refuses an unregistered version or a failed fairness gate (ADR-0042).                                                                                                                                                                   |
| Change control & audit trail            | Activation is a **persisted, auditable event** (`model_activations`, ADR-0042: who/what/when + fairness verdict + reason). Plus every decision's version pins are persisted (`DecisionRecord`); the immutable audit chain (ADR-0011) transitively commits to the basis fingerprint (ADR-0033).                                                                                                                        |
| Clear roles                             | Registration = author + code review; validation (shadow + fairness) = the model-risk reviewer; activation = the operator (writes the `model_activations` record). The `shadow → fairness → replay` rungs are **mechanically enforced in CI** (ADR-0042 Part B, `runModelChangeReleaseGate`), not only a manual checklist.                                                                                             |

---

## 3. The promotion ladder — `publish → shadow → fairness → activate`

A propensity model or config version **MUST** clear every rung in order. The
registry enforces the structural invariants; the reviewer enforces the
validation rungs. No rung may be skipped.

```
┌──────────┐   ┌────────────────┐   ┌────────────────┐   ┌──────────┐
│ PUBLISH  │ → │ SHADOW-COMPARE │ → │  FAIRNESS GATE │ → │ ACTIVATE │
│ register │   │ stable served, │   │  four-fifths   │   │ env flip │
│ + review │   │ measured move  │   │ disparate-imp. │   │ (rollbk) │
└──────────┘   └────────────────┘   └────────────────┘   └──────────┘
```

### Rung 1 — PUBLISH (register under an immutable version)

- **Model:** implement `PerLenderPropensity` (lender-propensity.port.ts), assign
  an **immutable, content-addressed `version`** that pins the weights, and
  `register()` it (model-registry.ts:70). A duplicate version throws — a version
  pins weights and must be unique, or replay silently breaks.
- **Config:** add a new **deep-frozen** `EngineConfig` constant with a new
  `CONFIG_VERSION` (config.ts). The freeze makes it immutable at runtime; the new
  digest changes the snapshot id.
- **Gate:** code review. The impl MUST be **pure + deterministic** (no clock,
  network, randomness) and read **only** the allow-listed `PropensityFeatures` /
  `EngineConfig`. Registration does **not** make it active.

### Rung 2 — SHADOW-COMPARE (prove the served outcome is stable)

Run the candidate **alongside** the served config/model on real traffic with
`compareConfigShadow` (config-shadow.ts). The contract:

- **Served outcome MUST stay stable** — `includedSetStable`, `orderStable`,
  `topOfferStable` all true. The consumer-visible included set, ranking order,
  and top offer are ranked by **consumer cost** (ADR-0031), independent of the
  propensity score, so a sound scoring change leaves all three unchanged.
- **Only the propensity score is allowed to move** — `scoreDeltas` /
  `maxAbsScoreDelta` is the signal the operator watches. For a per-lender model,
  this is the World-B _pull order_ moving; the _presented_ offer set does not.
- An operator reviews the deltas before promoting. A candidate that moves the
  _served_ set is not a scoring change — it is a behaviour change and needs its
  own ADR.

### Rung 3 — FAIRNESS GATE (must clear four-fifths)

See §4. **This is the hard launch gate.** A candidate whose decisions fail the
four-fifths disparate-impact test **cannot be activated** (ADR-0029 §5).

### Rung 4 — ACTIVATE (config flip, never a code edit)

- **Model:** set `PROPENSITY_MODEL_VERSION` to the registered version. The hot
  path scores via `propensityModelRegistry.resolveActive()` (decide.ts,
  ADR-0036), which reads the env **at call time** — so activation is an env
  flip, not a restart, and it **governs the live decision** (not a shadow or a
  no-op). **Rollback = flip the env back to the heuristic** (or unset it →
  byte-identical to today).
- **Config:** select the new frozen constant in the decision path. Roll out
  **dual-write → reconcile / behind a flag**, never a hard cutover (ADR-0033,
  gap-audit §5).
- Activation is logged via the decision's version pins on every subsequent row —
  the inventory and the audit chain reflect the change automatically.

---

## 4. The fairness gate — disparate-impact, enforced

ADR-0029 §5 makes disparate-impact testing a **pre-launch gate**, sitting "at the
SR 11-7 × fair-lending intersection." Concretely:

1. **The math** — `disparateImpactGate` (disparate-impact.ts) is the four-fifths
   (80%) rule (EEOC Uniform Guidelines §1607.4(D)): bucket decisions by a
   monitoring group, compute each group's favourable-outcome rate, and take
   `minRate / maxRate`. Below `0.8` is the prima-facie disparate-impact signal
   and flags the affected groups.
2. **The enforced edge** — `evaluateFairnessGate` (fairness-gate.ts) runs
   **representative applicants through the REAL engine** (`runDecision` →
   `aggregateDecision`), derives each one's favourable flag from the live
   disposition (`OFFERS` = favourable; INCOMPLETE / ADVERSE_ACTION / NO_OFFER are
   non-favourable), and feeds those into the gate. `passes` is the launch
   verdict.
3. **The group label is monitoring metadata, never a decision input.** The engine
   never sees the label; each applicant is decided on its canonical prequal
   alone. The gate asks whether the favourable rate differs across the proxy
   buckets (e.g. geography regions) beyond the four-fifths band.
4. **Proxy detection.** A predicate that proxies a prohibited basis (geography
   proxying race) is exactly what the gate flags. `state` and `brand` are the
   live proxy risks (FEATURE-DICTIONARY.md §4) — a config/model that fails the
   gate on these is flagged or removed, not justified away.

**A model or config does not advance past Rung 3 until `evaluateFairnessGate`
returns `passes: true` on the representative fixture.** Because the gate is pure,
its verdict is itself replayable and auditable evidence for a fair-lending exam.

> **Standing limitation (gap-audit §6):** the disparate-impact gate primitive
> exists and is unit-tested, but is **not yet wired into a pre-launch CI check
> over real outcomes** (punch-list #6). Until it is, "fairness-gated" means _run
> `evaluateFairnessGate` over a representative fixture and record the verdict_ —
> it is a manual reviewer step. Do **not** activate any model/config without that
> recorded verdict.

---

## 5. Reproducibility & audit — what an examiner can reconstruct

For any historical decision, an examiner can reconstruct:

- **The inputs** — the allow-listed `featureVector` on the `DecisionEvent` row.
- **The exact engine** — `config_version` + the four version pins +
  `effectiveCatalogSnapshotId` (recorded per decision).
- **The reasoning** — the signed `score_contributions_json` (the §615(a) key
  factors) and the `eligibility_results_json` (per-lender included/excluded +
  honest Reg B code).
- **Byte-identical replay** — `replay.ts` re-derives the stored basis byte-for-
  byte from the pinned versions; a mismatch is surfaced as a drift/tamper signal,
  never silently repaired.

This is the SR 11-7 reproducibility requirement satisfied **mechanically** — the
score is integer math over a frozen config, so a years-old decision reproduces
exactly, which black-box ML competitors cannot do (gap-audit §6).

---

## 6. Governance checklist (copy this into the activation PR)

```
Candidate: <config-version | model-version>
Author: ____   Reviewer (model risk): ____   Operator: ____

[ ] PUBLISH    Registered under an immutable, content-addressed version (no duplicate).
[ ] PUBLISH    Impl is pure + deterministic; reads only allow-listed PropensityFeatures / EngineConfig.
[ ] PUBLISH    Feature changes (if any) bumped FEATURE_SCHEMA_VERSION + shipped a _v2 view + updated FEATURE-DICTIONARY.md.
[ ] SHADOW     compareConfigShadow: includedSetStable && orderStable && topOfferStable all TRUE.
[ ] SHADOW     maxAbsScoreDelta reviewed; only the propensity score moved (served set unchanged).
[ ] FAIRNESS   evaluateFairnessGate over the representative fixture returns passes: true. Verdict attached.
[ ] FAIRNESS   flaggedGroups empty, OR each flagged group justified/removed (no proxy of a prohibited basis).
[ ] ACTIVATE   Activation is an env flip / frozen-constant select — NO hot-path code edit.
[ ] ACTIVATE   Rollback path confirmed (env flip back to the heuristic / prior config).
[ ] AUDIT      Version pins land on every subsequent DecisionEvent row; inventory updated.
```
