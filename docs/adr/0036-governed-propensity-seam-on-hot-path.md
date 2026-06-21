# ADR-0036: The governed propensity-model seam governs the live `decide()` scoring path

- **Status:** Accepted
- **Date:** 2026-06-21
- **Deciders:** Brodie + Builder Council (model-risk / SR 11-7 seat)
- **Implements:** ELEVATION-AUDIT finding **M-1**

## Context

SR 11-7 model governance for this engine is documented in
`docs/ml/MODEL-GOVERNANCE.md`: a model inventory (`propensityModelRegistry`), a
`publish → shadow → fairness → activate` ladder, and a controlled activation
that is an **env flip** (`PROPENSITY_MODEL_VERSION`) rather than a hot-path code
edit. The whole point of that ladder is that the ACTIVE propensity model is the
one the runtime actually scores with.

### The defect (M-1)

It did not. The catalog-only prequal hot path scored propensity with a **direct
function call** —

```ts
const propensityScore = scorePropensity(prequal, config).propensityScore; // decide.ts:169
```

— bypassing the registry entirely. `PropensityModelRegistry` (the version /
env-flip axis), `LenderModelRegistry` + `ModelBackedPropensityScorer` (the
per-lender axis), `HEURISTIC_PER_LENDER_PROPENSITY`, and the
`PROPENSITY_MODEL_VERSION` env were referenced **only by their own specs**.

Consequence: the documented model inventory, the activation ladder, and the
`PROPENSITY_MODEL_VERSION` flip **governed nothing the runtime called**. An
operator could "activate" a registered model via the env var and the live
decision would not move — a governed seam that is dead code is worse than no
seam, because the governance doc asserts a control that does not exist. That is
exactly the SR 11-7 finding: primitives at the 80th percentile, operating
control at the 30th.

### Why two registries, and which one `decide()` must route through

The engine has **two** independent, complementary propensity registries
(documented in MODEL-GOVERNANCE.md §1 and model-registry.ts):

| Registry                                                  | Axis         | Key        | Activated by                   | Question it answers                                               |
| --------------------------------------------------------- | ------------ | ---------- | ------------------------------ | ----------------------------------------------------------------- |
| `propensityModelRegistry`                                 | **version**  | `version`  | `PROPENSITY_MODEL_VERSION` env | "Which ONE scoring mechanism is ACTIVE across all lenders?"       |
| `lenderModelRegistry` (via `ModelBackedPropensityScorer`) | **lenderId** | `lenderId` | wire-time registration         | "Is there a TRAINED model for THIS lender, else linear fallback?" |

`decide()` (ADR-0031, catalog-only prequal) computes a **single,
lender-independent** propensity once, before the per-lender loop — propensity is
applicant-level at v1. The governance axis that controls that single
applicant-level score is the **version axis** (`propensityModelRegistry`): it is
what the `PROPENSITY_MODEL_VERSION` env flip selects, and it is pre-seeded with
the heuristic so an unconfigured deploy is byte-identical to today. The
**lenderId axis** (`ModelBackedPropensityScorer` / `lenderModelRegistry`) is the
World-B per-lender routing seam — it scores per-lender inside the orchestration
descent, a different shape from the catalog-only single-compute path, and it
remains the seam a per-lender trained model lands in (its specs continue to
exercise it).

So the correct wiring for **this** finding is: route the single applicant-level
propensity in `decide()` through `propensityModelRegistry.resolveActive()`.

## Decision

**1. `decide()` scores via the governed version-axis seam, not a direct call.**
The line that computed `scorePropensity(prequal, config).propensityScore`
directly now resolves the ACTIVE propensity model from the registry and scores
through it:

```ts
const active = registry.resolveActive(); // env-flip governed
const features = { prequal, config, featureVector }; // allow-listed bag
const propensityScore = active.scoreFor(features, APPLICANT_LEVEL_LENDER_AXIS); // applicant-level
```

The default ACTIVE model is `HEURISTIC_PER_LENDER_PROPENSITY`
(`HeuristicPerLenderPropensity`), already pre-seeded in the registry
constructor. Its `scoreFor` returns **exactly**
`scorePropensity(prequal, config).propensityScore`
(lender-propensity.port.ts:95) — so with no env override the score is
byte-identical to the old direct call.

**2. Byte-identical, proven.** Three facts make the score byte-identical with no
env override:

- The heuristic delegates verbatim to `scorePropensity(prequal, config)` — same
  `(prequal, config)` in, same integer out.
- `resolveActive()` wraps `scoreFor` with `Math.round(min(100, max(0, raw)))`.
  `scorePropensity` already returns an integer in `[0,100]` (it floor-divides a
  value clamped to `[0, 100·scoreScale]` by `scoreScale`), so the wrap is a
  **no-op** on the heuristic's output — never a re-rounding, never a re-clamp.
- The heuristic ignores `lenderId`, so the single lender-independent compute
  (ADR-0031) is preserved exactly; every included lender still shares one score.

A new regression spec (`engine-decide-governed-seam.spec.ts`) asserts the FULL
decision is byte-identical pre vs post over a spread of profiles
(approve / thin-file / each knockout / program-gate / MLA): same disposition,
same ranked lenders, same scores, deep-equal `response` and `snapshot`. The
existing `engine-decide`, `engine-scorer`, fairness-gate, and replay specs all
pass unchanged — the decision outcome did not move.

**3. The env flip now governs the real decision.** Setting
`PROPENSITY_MODEL_VERSION` to a registered, fairness-gated model version makes
`resolveActive()` return that model, and `decide()` scores with it — the
documented inventory + activation ladder are now load-bearing on the live path.
An unknown version fails **closed** (throws), exactly as MODEL-GOVERNANCE.md §2
promises; this is now a real runtime property, not a spec-only one.

**4. Determinism + standalone-purity preserved (ADR-0027/0028).** The registry
singleton is injectable through `RunDecisionOpts.propensityRegistry`, defaulting
to the module singleton. `decide()` reads the active version at call time (an
env flip needs no restart), takes no clock / network / randomness, and stays
importable without the DI container. The feature vector is built from
allow-listed inputs (`buildFeatureVector`, priors omitted → nulls); the
heuristic does not read it, so it cannot perturb the score.

**5. Fair-lending boundary unchanged (ECOA / Reg B, 12 CFR 1002.6).** A model
scores over `PropensityFeatures` only — the allow-listed bag with no
prohibited-basis member. `lenderId` is the routing dimension, never a basis for
creditworthiness. This change adds no new input surface; it routes the existing
inputs through the existing port.

## Why preferred (wire), not fallback (decommission)

The wiring was achievable with **zero decision-outcome change** (proven
byte-identical), so the PREFERRED fix applies: the seam now governs the live
path rather than being deleted. Decommissioning would have thrown away a
correctly-designed, fully-specced governance control that the governance doc
(and an SR 11-7 examiner) relies on. We keep the control and make it real.

## Consequences

- `decide()` propensity is now produced by the **ACTIVE registered model**; the
  `PROPENSITY_MODEL_VERSION` activation ladder governs the live decision.
- An operator activating a model via env now moves the runtime; rollback is a
  single env flip back to the heuristic (unset / empty → heuristic).
- A misconfigured activation (unknown version) fails **closed** on the hot path,
  not silently — the fail-closed property is now real, not spec-only.
- No decision outcome changed: same dispositions, same ranked lenders, same
  scores, byte-identical `response` + `snapshot`. The fairness gate and replay
  invariants hold unchanged.
- The **lenderId axis** (`ModelBackedPropensityScorer` / `lenderModelRegistry`)
  remains the World-B per-lender routing seam — still specced, still the landing
  spot for a per-lender trained model — and is intentionally NOT on the
  catalog-only single-compute path. MODEL-GOVERNANCE.md is corrected to describe
  the path that actually runs.

## Code references

- `services/orchestration/src/decision/engine/decide.ts` — routes the single
  applicant-level propensity through `propensityModelRegistry.resolveActive()`;
  `propensityRegistry` injectable via `RunDecisionOpts`.
- `services/orchestration/src/decision/engine/model-registry.ts` — the version
  registry resolved on the hot path (unchanged behaviour; now reachable from
  the runtime).
- `services/orchestration/test/engine-decide-governed-seam.spec.ts` — the
  byte-identical pre/post regression + env-flip governance proof.
- `docs/ml/MODEL-GOVERNANCE.md` — §2/§3 corrected to state that the version-axis
  seam governs `decide()`.
