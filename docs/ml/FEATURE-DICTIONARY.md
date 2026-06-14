# Decision Engine — Feature Dictionary

> **Audience:** data scientists and ML engineers building models on the EazePay
> decision engine. **Scope:** every column a model may read, where it comes
> from, and whether it is a decision input or monitoring-only.
> **Source of truth:** `services/orchestration/src/decision/engine/feature-vector.ts`
> (`FeatureVector`) and `apps/api/prisma/migrations/20260614_decision_event_ds_capture/migration.sql`
> (the `decision_features_v1` view). If this doc and the code disagree, the code wins — open a PR to fix the doc.

This dictionary is **versioned with the feature schema.** It describes
`FEATURE_SCHEMA_VERSION = 1`. A column add / remove / rename bumps
`FEATURE_SCHEMA_VERSION` (feature-vector.ts:38), ships a `decision_features_v2`
view, and adds a new section here. **Never edit a shipped version's column
meaning** — that silently corrupts every model trained on it.

---

## 1. How to read this dictionary

Each feature carries five facts:

| Field         | Meaning                                                                                                                                                                                                     |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Column**    | The name in `decision_features_v1` (snake_case) and the `FeatureVector` JSON key (camelCase).                                                                                                               |
| **Type**      | The SQL type in the view / JSON type in `feature_vector_json`.                                                                                                                                              |
| **Source**    | Where the value originates: the HighSale soft-pull (`highsale-data-v2.md`), the application context (verified, not bureau), or HighSale's own model outputs (priors).                                       |
| **Role**      | **decision-input** = read by the scorer / knockouts / propensity model and therefore part of the decision. **monitoring-only** = captured for analysis / labels / cohorts; never read in the decision path. |
| **Null when** | The exact condition that yields `NULL` (thin file, no-hit, stub fallback).                                                                                                                                  |

**The cardinal rule for a feature's role:** a **decision-input** feature is one a
production model is _allowed_ to score over. A **monitoring-only** column is one
you may analyse, join, and cohort on, but **must not feed into a served
propensity or eligibility decision.** Crossing that line is how a proxy for a
prohibited basis sneaks into a decision — see §4.

---

## 2. Decision-input features (the model may score over these)

These are the allow-listed `CanonicalPrequal` + `HighSalePriors` fields. They are
the **only** columns a registered propensity model receives, via
`PropensityFeatures` (lender-propensity.port.ts). Every one is sourced **by name**
from the already-allow-listed feature surface — the demographic block is
structurally unreachable (feature-vector.ts header).

### 2.1 Credit signals (from the HighSale soft-pull)

| Column (view / JSON)                     | Type               | Source                                                                          | Role                          | Null when                             | Notes                                                                                                                                                                                                                                          |
| ---------------------------------------- | ------------------ | ------------------------------------------------------------------------------- | ----------------------------- | ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tier` / `tier`                          | TEXT (`'A'`–`'D'`) | HighSale `score` → `deriveTier()` (feature-assembler.ts:84)                     | decision-input                | never (thin file → `'D'`)             | A–D, best→worst. Anchors the scorer's tier base (scorer.ts:110). **Not a decline by itself** — `'D'` is the lowest tier, not a knockout.                                                                                                       |
| `fico_band` / `ficoBand`                 | INTEGER \| NULL    | HighSale `score`, clamped to [300,850] (feature-assembler.ts:93)                | decision-input                | thin / no-hit file (`score === null`) | FICO8-style band. Scorer credits points _above_ a floor (scorer.ts:115); null contributes nothing, never a penalty.                                                                                                                            |
| `dti` / `dti`                            | DOUBLE \| NULL     | HighSale `trended_debt / trended_income` (feature-assembler.ts:104)             | decision-input                | either side missing or income ≤ 0     | Debt-to-income [0,1]. The **only float decision input**; the scorer re-quantises to whole percent at one labelled boundary (scorer.ts:78) for byte-identical replay — model the raw ratio, but know the engine uses whole percent.             |
| `open_tradelines` / `openTradelines`     | INTEGER \| NULL    | HighSale `total_revolving_lines` (feature-assembler.ts:189)                     | decision-input                | thin file                             | Open revolving tradeline count. Scorer credit is capped (`maxTradelineCredit`) so a deep file cannot dominate (scorer.ts:129).                                                                                                                 |
| `approvability_pct` / `approvabilityPct` | INTEGER \| NULL    | HighSale `approval_rate`, quantised to whole percent (feature-assembler.ts:169) | decision-input **(v2+ only)** | thin / no-hit file                    | HighSale's **own** approval probability as a scored factor. **Ignored under `ENGINE_CONFIG_V1`** (weight omitted); only `ENGINE_CONFIG_V2` reads it (config.ts:133). Lets the score discriminate _within_ a tier — the v1 gap the audit flags. |

### 2.2 Loan / application-context signals (verified application, NOT bureau)

| Column (view / JSON)                        | Type                                           | Source                                                                                                                 | Role           | Null when           | Notes                                                                                                                                                                                                                                                     |
| ------------------------------------------- | ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | -------------- | ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `amount_cents` / `amountCents`              | BIGINT                                         | application context `requestedAmountCents` (feature-assembler.ts:191)                                                  | decision-input | never               | Requested loan size, integer cents (ADR-0012). Drives the program envelope + per-lender amount knockouts (knockouts.ts) and the soft amount-over penalty. JSON number bounded ≪ 2^53.                                                                     |
| `annual_income_cents` / `annualIncomeCents` | BIGINT                                         | HighSale `trended_income`/`verifiable_income` → cents, **0 when only the stub would apply** (feature-assembler.ts:156) | decision-input | never (0, not null) | **`0` is load-bearing:** `affordabilityAssessable` (aggregate.ts:80) routes a 0-income file to `INCOMPLETE` rather than scoring on a guess. Do **not** treat 0 as "low income" — treat it as "no income signal."                                          |
| `state` / `state`                           | TEXT (2-letter)                                | verified application (feature-assembler.ts:35), never bureau                                                           | decision-input | never               | US state. A **licensing knockout** (ADR-0029) — a lender not permitted in the state cannot lend. **Quasi-identifier and a known proxy risk for race/national origin** — see §4. Surfaced honestly as availability, never a credit-characteristic decline. |
| `brand` / `brand`                           | TEXT (`tradepay`/`medpay`/`coachpay`/`direct`) | verified application context (feature-assembler.ts:35)                                                                 | decision-input | never               | Vertical the application came through. Routes per-lender brand allow-lists, but a brand mismatch is a **no-offer**, never an adverse-action reason (ADR-0029). Treat as a routing/cohort dimension, not a creditworthiness signal.                        |

### 2.3 HighSale model priors (carried as priors only — never a §615(a) basis)

These are HighSale's **own** model outputs. They are **priors a propensity model
may weight**, not bureau §615(a) key factors and not a prohibited basis
(feature-assembler.ts:38). Kept in a separate bag so they never masquerade as
canonical credit attributes.

| Column (view / JSON)                              | Type            | Source                                                 | Role                       | Null when | Notes                                                                                                                                                                                |
| ------------------------------------------------- | --------------- | ------------------------------------------------------ | -------------------------- | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `prior_approval_rate` / `priorApprovalRate`       | DOUBLE \| NULL  | HighSale `approval_rate` (feature-assembler.ts:210)    | decision-input **(prior)** | thin file | HighSale's raw approval probability [0,1]. The quantised whole-percent form (`approvability_pct`) is the one the v2 scorer reads; this raw form is for the model to weight directly. |
| `prior_is_qualified` / `priorIsQualified`         | BOOLEAN \| NULL | HighSale `is_qualified` (feature-assembler.ts:211)     | decision-input **(prior)** | thin file | HighSale's qualified flag.                                                                                                                                                           |
| `prior_confidence_score` / `priorConfidenceScore` | DOUBLE \| NULL  | HighSale `confidence_score` (feature-assembler.ts:212) | decision-input **(prior)** | thin file | HighSale's confidence in its own estimate [0,1]. Useful as a sample-weight / abstention signal, not as a creditworthiness feature.                                                   |

---

## 3. Monitoring-only columns (analyse, never feed into a decision)

These ride on the `decision_events` row / `decision_features_v1` view alongside
the features. They are **outputs, keys, labels, and cohort dimensions** — not
model inputs. A model that reads any of these as a feature is training on the
engine's own decision (leakage) or on data it must not act on.

| Column                   | Type                | Source                                     | Role                                           | Notes                                                                                                                                                                                                                                            |
| ------------------------ | ------------------- | ------------------------------------------ | ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `decision_event_id`      | UUID                | `decision_events.id`                       | monitoring-only                                | Row id / export watermark tie-break.                                                                                                                                                                                                             |
| `decision_id`            | UUID                | FK → `decision_records.id`                 | monitoring-only                                | Join key to the compliance spine. **The label-join key.**                                                                                                                                                                                        |
| `application_id`         | UUID                | the application                            | monitoring-only                                | Per-application analysis. Not a feature (identifier).                                                                                                                                                                                            |
| `merchant_id`            | UUID \| NULL        | denormalised tenant                        | monitoring-only                                | **Tenant partition / RLS dimension.** Cohort by merchant; never a creditworthiness feature.                                                                                                                                                      |
| `highsale_snapshot_id`   | UUID \| NULL        | FK → `highsale_snapshots.id`               | monitoring-only                                | Reference to the **encrypted** soft-pull PII. You cannot and must not decrypt it for training — the allow-listed features above are the trainable projection. `SET NULL` on snapshot purge, so the feature row survives the PII retention sweep. |
| `feature_schema_version` | INTEGER             | `FEATURE_SCHEMA_VERSION`                   | monitoring-only                                | Pin your training pull to a version; a bump is an explicit migration.                                                                                                                                                                            |
| `config_version`         | TEXT                | the pinned `EngineConfig` digest           | monitoring-only                                | **Which engine config produced this row.** Essential for cohorting (`config-2026.05.31` vs `config-2026.06.13-highsale-v2`) and for SR 11-7 reproducibility.                                                                                     |
| `created_at`             | TIMESTAMPTZ         | capture time                               | monitoring-only                                | The **watermark / time-window** dimension. Train on a window; never a feature.                                                                                                                                                                   |
| `propensity_score`       | INTEGER (0–100)     | the served propensity (scorer.ts)          | monitoring-only **(leakage if used as input)** | The engine's _own_ score. A useful **auxiliary signal / sanity baseline**, but feeding it back as a model input is target leakage — it is a function of the same features.                                                                       |
| `disposition`            | ENUM                | `aggregateDecision` (aggregate.ts)         | monitoring-only                                | `OFFERS`/`INCOMPLETE`/`ADVERSE_ACTION`/`NO_OFFER`. A **cohort key**, and the fairness gate's favourable-outcome source (`OFFERS` = favourable). Not a feature.                                                                                   |
| `outcome_status`         | TEXT \| NULL        | the labelling job                          | **label (target)**                             | `funded`/`declined_post_offer`/`abandoned`/`charged_off`/`repaid`. NULL until the funding/repayment labelling job fills it (decision-event.ts:76). This is the **supervised target**, not an input.                                              |
| `outcome_at`             | TIMESTAMPTZ \| NULL | the labelling job                          | label metadata                                 | When the outcome was observed. Use for time-aware splits / survival analysis.                                                                                                                                                                    |
| `funded_amount_cents`    | BIGINT \| NULL      | the labelling job                          | label (regression target)                      | Funded principal, or NULL when not funded. Denormalised — the funding ledger is authoritative.                                                                                                                                                   |
| `label_funded`           | BOOLEAN \| NULL     | view-derived (`outcome_status = 'funded'`) | **convenience binary target**                  | NULL while unlabelled. The default classification target.                                                                                                                                                                                        |

> **Also on the raw `decision_events` row** (not flattened into the view, but
> available for richer analysis): `eligibility_results_json` (per-lender
> included/excluded + honest reason codes), `score_contributions_json` (the
> signed per-factor breakdown — explainability ground truth), `offers_json`,
> `reason_codes_json`, `incomplete_fields_json`, `engine_version` (the four
> version pins). These are decision _outputs_ — monitoring-only, never inputs.

---

## 4. Prohibited-basis exclusions — the features that DO NOT EXIST here

ECOA / Reg B (12 CFR 1002.6) makes certain bases unlawful to use in a credit
decision. HighSale **returns** several of them (`highsale-data-v2.md` §"⚠️
FAIR-LENDING"), but the **Feature Assembler is allow-list only** — it reads a
fixed named set and **never deserialises the demographic block**
(feature-assembler.ts:6). They are therefore absent from every layer below by
construction; there is **no column to exclude** because there is **no column.**

**Prohibited bases you must never reintroduce as a feature** (HighSale field names):

`gender` · `sex` · `ethnicity` · `ethnic_group` · `race` · `marital_status` ·
`occupation` · `occupation_group` · `education` · `business_owner` · `net_worth` ·
`estimated_income` · `estimated_current_home_value` · `number_of_children` ·
`language` · `age` / `date_of_birth`.

Three structural guarantees enforce this — understand them before you build a feature:

1. **Allow-list at ingest.** `assembleFeatures` (feature-assembler.ts:182) reads
   only credit / income / model fields by name. The prohibited keys are never
   read. The output types have **no member** able to hold one — emitting a
   prohibited field is a **compile error**, not a runtime hope.
2. **Type-level unreachability downstream.** `FeatureVector`,
   `PropensityFeatures`, and the `decision_features_v1` view are all built _from_
   the already-allow-listed surface. A protected class is on none of their
   inputs, so a model literally cannot consume one (feature-vector.ts:19,
   lender-propensity.port.ts:20).
3. **Durable-boundary backstop.** `assertFeatureVectorFairLending`
   (feature-vector.ts:159) re-checks at the write: every key must be in
   `ALLOWED_FEATURE_KEYS`, and **no** key may match the prohibited-basis or
   direct-identifier regex (feature-vector.ts:145). A renamed leak or a
   hand-built vector fails **closed** before the row is durably written.

### Proxy risk — the subtler trap

A feature can be lawful on its face yet **proxy** a prohibited basis. The two
live proxy risks in this feature set:

- **`state` (and any future geography feature)** can proxy race / national
  origin (redlining shape). It is a legitimate **licensing** knockout (ADR-0029),
  but a model that learns to _decline_ based on geography beyond licensing is the
  exact violation the disparate-impact gate exists to catch.
- **`brand`** correlates with the vertical's customer demographics. Use it as a
  routing / cohort dimension; do not let it become a creditworthiness signal.

The **disparate-impact gate** (disparate-impact.ts, fairness-gate.ts) validates
you are **not proxying** — it buckets decisions by a monitoring group (a proxy
bucket like a geography region, _never_ a decision input) and applies the
four-fifths rule. **Every model must clear this gate before activation**
(ADR-0029, MODEL-GOVERNANCE.md §4). The group label is metadata for the gate
only; the engine never sees it.

> **If you believe you need a feature not in §2, STOP.** Do not widen the
> allow-list to chase accuracy. Bring the proposal to the model-governance
> review (MODEL-GOVERNANCE.md §2): a new feature is a fair-lending decision, a
> `FEATURE_SCHEMA_VERSION` bump, a new view, and a disparate-impact re-test —
> never a quiet column add.

---

## 5. Schema versioning contract

- **`FEATURE_SCHEMA_VERSION`** (feature-vector.ts:38) is stamped on every row
  (`feature_schema_version`). Pin your training pulls to it.
- A column add/remove/rename is a **single reviewed edit** to `FeatureVector` +
  `ALLOWED_FEATURE_KEYS` + a `FEATURE_SCHEMA_VERSION` bump + a new
  `decision_features_v2` view. The old view is never mutated, so shipped
  pipelines never break silently.
- **`config_version`** versions the _engine behaviour_ (weights, bands,
  envelope), independent of the feature schema. A row's features can be schema-v1
  while produced under config-v2. Cohort on both.
