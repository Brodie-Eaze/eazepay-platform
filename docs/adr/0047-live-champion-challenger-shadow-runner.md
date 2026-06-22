# ADR-0047: Live champion-challenger shadow runner on the `/v1/decide` hot path

- **Status:** Accepted
- **Date:** 2026-06-22
- **Deciders:** Brodie + Builder Council (model-risk / SR 11-7 seat)
- **Relates to:** ADR-0027 (decision-engine placement / module-first / standalone-pure), ADR-0028 (decision semantics / replay determinism), ADR-0031 (catalog-only prequal fork), ADR-0033 (decision persistence + ports/adapter split), ADR-0034 (decision tenant isolation / RLS), ADR-0036 (governed propensity seam on the hot path), ADR-0042 (persisted model-activation record)
- **Implements:** decision-engine lane B9 (live champion-challenger shadow runner)

## Context

The comparators `config-shadow.ts` (`compareConfigShadow`) and
`shadow-comparator.ts` (`compareToLegacy`) are the pre-activation safety
primitive for changing a load-bearing engine input: they run the same applicant
under a primary (served) and a candidate config and quantify the movement. They
are **pure, in-memory, and unit-tested** — but **nothing invokes them on a real
`/v1/decide` request**. They are dead code on the hot path. An operator can only
exercise a candidate config against hand-written fixtures, never against live
production traffic.

The model-governance ladder (model-registry.ts, ADR-0036/0042) names
SHADOW-COMPARE as rung 2 of every activation, and ADR-0042 made activation
durable and authoritative. But the shadow rung itself had no live signal: the
operator was asked to "watch the deltas on real traffic" with no mechanism that
actually produces those deltas on real traffic.

## Decision

Wire a **live shadow runner**: per real `/v1/decide` request, after the served
(champion) decision is produced and the response is built, run a registered
CHALLENGER config alongside the champion and persist the deltas — **fire-and-
forget, AFTER the response, fully error-isolated**.

### 1. Reuse the existing comparator as the diff primitive

The runner does NOT introduce a new diff. It calls `compareConfigShadow` with
the champion config as `primaryConfig` and the registered challenger config as
`shadowConfig`, over the SAME `prequal` + `products` the champion ran on. The
result (`includedSetStable` / `orderStable` / `topOfferStable` /
`scoreDeltas` / `maxAbsScoreDelta`) is exactly the operator's shadow signal —
now sourced from live traffic instead of fixtures.

### 2. Catalog-only, ADR-0031 compliant

The challenger is another `runDecision` over the catalog — it calls NO real
`LenderAdapter.isEligible/quote`. ADR-0031 is unchanged: this is a second
catalog-only projection of the same inputs, not a live-quote fork.

### 3. The served response is sacred — never affected, never delayed

The runner is invoked **after** `persistDecision` returns and **after** the
`DecideHttpResponse` object is built, via a fire-and-forget call the controller
does NOT `await`. It is wrapped so that:

- a challenger that **throws** is caught and logged at WARN; the served response
  is already returned and is byte-identical;
- a challenger that is **slow** cannot delay the response, because the response
  is returned on the synchronous path before the runner's promise settles;
- a **persistence** failure inside the runner is swallowed (best-effort, like
  DS/ML capture, ADR-0033) — a shadow row is analytics, never the system of
  record.

The shadow run reuses the champion's already-computed `runResult` for the
champion side of the diff (no double champion run), so the only added work is the
single challenger `runDecision`, off the response path.

### 4. Gated behind a flag, default OFF in prod

The runner is registered only when `OrchestrationModule.forRoot({ shadowRunner:
true })` — mirroring the `dsPipelineCron` provider-registration gate. When the
flag is off (the default), the controller injects the runner `@Optional()` and
the call site is a no-op. Independently, the runner is **inert unless a
challenger is registered** in the in-memory `challengerConfigRegistry` (empty by
default), mirroring `propensityModelRegistry`/`lenderModelRegistry`: a registered
challenger is a deliberate, reviewed wire-time act, never a default.

### 5. Tenant-scoped + PII-free persistence

A new `decision_shadow_runs` table holds one row per shadow run: the
`decision_id` join key, the `merchant_id` (the champion's resolved tenant, for
RLS — never a request-supplied value), the challenger `config_version`, the three
stability booleans, `max_abs_score_delta`, and the per-lender `score_deltas` as
JSONB. It carries **NO PII**: lender ids, integer scores, config versions, and
booleans only — the same allow-listed surface as `decision_events`. The table
references no applicant datum and stores no surname/ZIP/FICO/DTI/income. The row
is written under the champion's `merchant_id` RLS GUC (ADR-0034).

### 6. Observability

Every shadow run emits one structured log carrying `decisionId`, `merchantId`,
`challengerConfigVersion`, the stability flags, and `maxAbsScoreDelta` — the
operator's live-traffic shadow signal. Errors emit at WARN with the same context
plus `err` (never the prequal / any PII).

## Consequences

- The shadow comparators are now load-bearing on real traffic, closing the
  model-governance "watch the deltas live" gap without any served-behaviour
  change.
- The added per-request cost is one extra catalog-only `runDecision` plus one
  best-effort INSERT, entirely off the response path and gated off by default.
- A future config/model activation (ADR-0042) can be preceded by a real
  shadow-soak window: register the candidate as the challenger, leave the flag on
  in a canary env, and read `decision_shadow_runs` for the live delta
  distribution before flipping it active.
- `decision_shadow_runs` is purely additive (one CREATE TABLE + indexes); no
  existing table or decision path changes. Brodie runs the migration manually
  (`prisma migrate deploy`).
