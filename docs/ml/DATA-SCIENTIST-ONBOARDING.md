# Data Scientist & ML Engineer — Onboarding

> **Audience:** the data scientist / ML engineer Brodie hands the decision engine
> to. **Goal:** get you from "I have access" to "I have a candidate model that
> can clear the governance ladder" without weakening a single fair-lending or
> reproducibility control. **Read order:** this doc → [FEATURE-DICTIONARY.md](./FEATURE-DICTIONARY.md)
> → [MODEL-GOVERNANCE.md](./MODEL-GOVERNANCE.md).

The engine was **built to be handed to you.** Wave 1 captured a clean training
substrate; Stage 2 gave you a controlled seam to plug a model into. You do **not**
need to touch the hot path, the PII vault, or the compliance spine. You work
against a captured event log and a typed port. This doc is the map.

---

## 1. Where the data is — the `DecisionEvent` log

Every `/v1/decide` call writes **one immutable, append-only row** to
`decision_events` (decision-event.ts; migration
`20260614_decision_event_ds_capture/migration.sql`). This is your training
substrate. It is **distinct from the compliance spine** by design:

| Surface                                             | What it is                                                                                             | Can you train on it?                                                                  |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------- |
| `DecisionRecord` / `DecisionBasis` (persistence.ts) | The **compliance** spine — a PII-free queryable record + an **encrypted** §615(a) basis sealed at rest | **No.** The basis is encrypted; PII is not trainable directly (decision-event.ts:30). |
| **`DecisionEvent`** (decision-event.ts)             | The **analytics/ML** surface — a queryable, allow-listed, PII-key-free feature row + a label hook      | **Yes.** This is your substrate.                                                      |
| `HighsaleSnapshot`                                  | The raw bureau soft-pull, **encrypted**                                                                | **No.** `DecisionEvent` only _references_ it by id; raw PII stays sealed.             |

What every `DecisionEvent` row carries (all PII-key-free, all JSON-safe):

- **`feature_vector_json`** — the allow-listed feature vector (your X).
- **`config_version` + `engine_version`** — the exact engine that produced it
  (your cohort keys; SR 11-7 reproducibility).
- **`eligibility_results_json`** — per-lender included/excluded + honest reason
  codes.
- **`propensity_score` + `score_contributions_json`** — the served score and its
  signed per-factor breakdown (explainability ground truth; **leakage if used as
  an input** — FEATURE-DICTIONARY.md §3).
- **`disposition` + `offers_json` + `reason_codes_json`** — the decision outcome
  (cohort keys).
- **`outcome_status` / `outcome_at` / `funded_amount_cents`** — the **label**,
  NULL until the labelling job fills it (your y).

### 1.1 The `decision_features_v1` training view (start here)

You almost never parse JSON. Query the **flat view**:

```sql
-- The default training pull: labelled rows in a time window, one config cohort.
SELECT *
FROM decision_features_v1
WHERE created_at >= :window_start
  AND created_at <  :window_end
  AND config_version = :config_version   -- pin the cohort (e.g. 'config-2026.06.13-highsale-v2')
  AND outcome_status IS NOT NULL;         -- labelled only, for supervised training
```

The view flattens `feature_vector_json` into typed columns
(`tier`, `fico_band`, `dti`, `open_tradelines`, `approvability_pct`,
`amount_cents`, `annual_income_cents`, `state`, `brand`,
`prior_approval_rate`, `prior_is_qualified`, `prior_confidence_score`) plus the
label (`outcome_status`, `funded_amount_cents`, `label_funded`). **Column
semantics, types, and decision-input-vs-monitoring-only are in
FEATURE-DICTIONARY.md — read it before you select a column as a feature.**

> **The view is versioned (`_v1`).** A feature-schema change ships a
> `decision_features_v2` view rather than mutating this one, so your pipeline
> never breaks silently (migration.sql:85). Pin to the version you trained on.

### 1.2 Tenancy — you are multi-tenant by default

`merchant_id` is the **tenant** column. Every analytical query that is not a
platform-wide aggregate **must** filter or group by `merchant_id`, and any
per-tenant model or report must be scoped to it. The PII-bearing snapshot is
referenced (`highsale_snapshot_id`) but **never decrypted for training** — the
allow-listed feature columns _are_ the trainable projection.

### 1.3 Bulk export to your warehouse

For large-scale training, the `WarehouseExportJob` (warehouse-export.ts) streams
`DecisionEvent` rows to object storage as **JSONL** (idempotent, watermark-based,
one object per batch keyed by content hash). Point your Snowflake / BigQuery /
Redshift external table at the `decision-events/v1/` prefix and load. The export
is **append-only and never double-counts** (watermark cursor in
`export_cursors`).

---

## 2. The feature dictionary — what you may and may not use

Read **[FEATURE-DICTIONARY.md](./FEATURE-DICTIONARY.md) in full.** The one-line
summary:

- **Decision-input features** (you may score over these): `tier`, `fico_band`,
  `dti`, `open_tradelines`, `approvability_pct` (v2+), `amount_cents`,
  `annual_income_cents`, `state`, `brand`, and the three HighSale priors.
- **Monitoring-only columns** (analyse / cohort / label, never a model input):
  ids, `merchant_id`, `config_version`, `created_at`, `propensity_score`
  (leakage!), `disposition`, and the label columns.

### Two non-obvious traps the dictionary calls out

1. **`annual_income_cents = 0` is "no income signal," not "low income."** It
   routes the decision to `INCOMPLETE` (aggregate.ts:80). Do not treat 0 as a
   small positive value in a model — handle it as missing/abstain.
2. **`dti` is the only float decision input.** The engine re-quantises it to
   whole percent at one labelled boundary for byte-identical replay (scorer.ts:78).
   You may model the raw ratio, but a model whose decision boundary lives inside a
   sub-percent of DTI will not match the engine's quantised behaviour.

---

## 3. The prohibited-basis exclusions you must NEVER reintroduce

This is the **one hard rule.** ECOA / Reg B (12 CFR 1002.6) makes these unlawful
as a credit-decision basis. HighSale **returns** them; the engine **never
ingests** them (allow-list at `feature-assembler.ts:6`):

`gender` · `sex` · `ethnicity` · `ethnic_group` · `race` · `marital_status` ·
`occupation(_group)` · `education` · `business_owner` · `net_worth` ·
`estimated_income` · `estimated_current_home_value` · `number_of_children` ·
`language` · `age` / `date_of_birth`.

They are **not in your data** — there is no column to drop, because the assembler
never deserialises them. Your obligations:

- **Do not re-derive them.** Do not join an external source that reintroduces a
  protected class, and do not engineer a feature that reconstructs one.
- **Watch for proxies.** `state` (geography → race/national origin) and `brand`
  (vertical → demographics) are the live proxy risks. `state` is a legitimate
  _licensing_ knockout (ADR-0029) — using it to _decline_ on geography beyond
  licensing is a violation. The disparate-impact gate exists to catch exactly
  this (§5).
- **Trust the backstop, but don't rely on it.** `assertFeatureVectorFairLending`
  (feature-vector.ts:159) fails the durable write closed if a prohibited-basis or
  direct-identifier key ever appears. It is defense-in-depth, not permission to
  be careless.

> If you think you need a feature that isn't in FEATURE-DICTIONARY.md §2, that is
> a **governance decision**, not a code change. See §6.

---

## 4. The contract your model implements — `PerLenderPropensity`

A model plugs into one typed seam (lender-propensity.port.ts). No call-site
change is needed — the routing plan already keys on a per-lender propensity, so
swapping the implementation re-orders pulls with no edit to the caller.

```ts
import type { PerLenderPropensity, PropensityFeatures } from '@eazepay/service-orchestration';

export class MyPropensityModel implements PerLenderPropensity {
  // Immutable, content-addressed id that PINS your weights. Replay depends on it.
  readonly version = 'logreg-funding-2026.07.01';

  // MUST be pure + deterministic: identical (features, lenderId) → identical
  // integer 0..100. No clock, no network, no randomness. Read ONLY the bag.
  scoreFor(features: PropensityFeatures, lenderId: string): number {
    // features.featureVector  — the flat, allow-listed ML projection (your X)
    // features.prequal        — the validated engine input
    // features.config         — the pinned EngineConfig (one version anchor)
    // ...your scoring... must return an integer in [0, 100].
  }
}
```

**Hard requirements (enforced by the registry + review):**

- **Return an integer in `[0,100]`** — the wire `propensityScore` range.
- **Be pure + deterministic** — pin your weights to `version` (a learned model is
  content-addressed, like a config), so a decision replays byte-identically
  (ADR-0027/0028). The default `HeuristicPerLenderPropensity` satisfies this.
- **Read only `PropensityFeatures`** — `featureVector` + `prequal` + `config`.
  Reaching outside this bag bypasses the allow-list boundary the whole engine is
  built around (lender-propensity.port.ts:48).
- **`lenderId` is a routing dimension, never a basis for the consumer's
  creditworthiness.** It is how you express "likelier to be approved at X than
  Y," not a feature about the applicant.

---

## 5. The loop — `publish → shadow → fairness → activate`

This is the **only** path a model takes to production. The full detail is in
[MODEL-GOVERNANCE.md](./MODEL-GOVERNANCE.md); here is the operational summary.

### Step 1 — PUBLISH (register)

```ts
import { propensityModelRegistry } from '@eazepay/service-orchestration';
propensityModelRegistry.register(new MyPropensityModel());
```

The registry **fails closed**: a duplicate `version` throws (a version pins
weights and must be unique — model-registry.ts:70). Registration is \*\*code review

- a pinned artefact**; it does **not\*\* make your model active.

### Step 2 — SHADOW-COMPARE (prove the served outcome is stable)

Run your candidate alongside the served config/model with `compareConfigShadow`
(config-shadow.ts) on real traffic. The bar:

- `includedSetStable && orderStable && topOfferStable` — **all true.** The
  consumer-visible offer set is ranked by **cost** (ADR-0031), independent of
  your score, so a sound model leaves it unchanged.
- `maxAbsScoreDelta` — what your model _actually_ moves (the World-B pull order).
  This is the signal the operator watches before promoting.

If your model moves the **served set**, that is a behaviour change, not a scoring
change — stop and write an ADR.

### Step 3 — FAIRNESS GATE (four-fifths, hard launch gate)

```ts
import { evaluateFairnessGate } from '@eazepay/service-orchestration';
const result = evaluateFairnessGate(representativeSamples, catalog, { run: { config } });
// result.passes MUST be true. result.flaggedGroups MUST be empty (or each justified/removed).
```

`evaluateFairnessGate` (fairness-gate.ts) runs representative applicants through
the **real** engine, derives each one's favourable flag from the live disposition
(`OFFERS` = favourable), and applies the four-fifths disparate-impact rule. The
group label is a **monitoring proxy bucket** (e.g. a geography region) — the
engine never sees it. **Your model cannot be activated until `passes === true`
on the representative fixture** (ADR-0029 §5).

### Step 4 — ACTIVATE (env flip, never a code edit)

```bash
PROPENSITY_MODEL_VERSION=logreg-funding-2026.07.01   # selects your registered model
```

Read at call time (model-registry.ts:114), so activation is an env flip, not a
restart. **Rollback is a single flip back** to the heuristic (unset the var). The
registry fails closed if the env names an unregistered version (model-registry.ts:96)
— a misconfigured activation is loud, never a silent downgrade.

> **Until activated, the engine serves the unchanged applicant-level heuristic**
> (`HEURISTIC_PER_LENDER_PROPENSITY`), so registering nothing leaves behaviour
> byte-identical. Your model is dark until it has cleared the ladder.

---

## 6. Day-1 checklist

```
[ ] Read FEATURE-DICTIONARY.md — know decision-input vs monitoring-only, and the proxy risks.
[ ] Get read access to decision_features_v1 (or the warehouse export). Confirm merchant_id scoping.
[ ] Pull a labelled window: WHERE outcome_status IS NOT NULL, pinned to one config_version.
[ ] Confirm your X uses ONLY §2 decision-input columns. propensity_score is NOT a feature (leakage).
[ ] Confirm you reintroduce NO prohibited basis and NO proxy you can't justify.
[ ] Implement PerLenderPropensity: pure, deterministic, integer [0,100], content-addressed version.
[ ] Walk the ladder: register → compareConfigShadow → evaluateFairnessGate → (operator) env flip.
[ ] For any new feature outside §2: STOP — it's a governance decision (MODEL-GOVERNANCE.md §3), not a column add.
```

### Where to find things

| You want…                   | Look at                                                                      |
| --------------------------- | ---------------------------------------------------------------------------- |
| The captured row shape      | `services/orchestration/src/decision/engine/decision-event.ts`               |
| The flat training columns   | `decision_features_v1` view (migration `20260614_decision_event_ds_capture`) |
| The feature semantics       | [FEATURE-DICTIONARY.md](./FEATURE-DICTIONARY.md)                             |
| The model contract          | `lender-propensity.port.ts`                                                  |
| The registry / activation   | `model-registry.ts`                                                          |
| The shadow comparator       | `config-shadow.ts`                                                           |
| The fairness gate           | `fairness-gate.ts` / `disparate-impact.ts`                                   |
| The governance ladder       | [MODEL-GOVERNANCE.md](./MODEL-GOVERNANCE.md)                                 |
| The fair-lending posture    | ADR-0029 (`docs/adr/0029-fairness-posture.md`)                               |
| The reproducibility posture | ADR-0028 (`docs/adr/0028-decision-semantics.md`)                             |
| What's stub vs real today   | `docs/DECISION-ENGINE-GAP-AUDIT.md`                                          |
| The HighSale data contract  | `docs/integrations/highsale-data-v2.md`                                      |

```

```
