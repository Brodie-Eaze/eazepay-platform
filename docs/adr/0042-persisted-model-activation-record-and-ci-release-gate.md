# ADR-0042: Persisted model-activation record + CI model-change release gate

- **Status:** Accepted
- **Date:** 2026-06-22
- **Deciders:** Brodie + Builder Council (model-risk / SR 11-7 seat)
- **Relates to:** ADR-0027 (decision-engine placement / module-first / standalone-pure), ADR-0028 (decision semantics / replay determinism), ADR-0029 (fairness posture / four-fifths launch gate), ADR-0033 (decision persistence + ports/adapter split), ADR-0034 (decision tenant isolation / RLS), ADR-0036 (governed propensity seam on the hot path)
- **Implements:** model-governance lane B4 (a) + (b)

## Context

ADR-0036 made the `propensityModelRegistry` version-axis seam load-bearing on the
live `decide()` path: the ACTIVE propensity model is the one the runtime scores
with, selected by the `PROPENSITY_MODEL_VERSION` env var and resolved per-decision
by `resolveActive()` (model-registry.ts:137-142).

Two gaps remained that an SR 11-7 examiner (or a fair-lending auditor) will fault.

### Gap 1 — activation has no durable, auditable trail

Activation is **env-only**. There is no persisted answer to the examiner's first
question: _"who activated this model version, when, on what evidence, and why?"_
MODEL-GOVERNANCE.md §2 ("Change control & audit trail") could only point at the
**per-decision** version pins on `DecisionRecord` — i.e. it can prove _which_
model decided a given application, but not the **activation event itself**: the
operator action that promoted a version to ACTIVE, the fairness-gate verdict it
cleared, and the human-readable reason. SR 11-7 §V (governance, policies,
controls) wants the activation **decision** recorded, not just its downstream
effects. An env var is mutable, unsigned, and leaves no history — it is config,
not a control record.

### Gap 2 — the fairness gate is enforced in code but not in CI

`model-registry.ts:80-86` throws on `register()` unless the fairness gate passed,
and `evaluateFairnessGate` (fairness-gate.ts) is a runnable four-fifths check
(ADR-0029 §5). But nothing **fails the build** when a model or scorecard change
regresses fairness, perturbs the served outcome (shadow), or breaks replay
determinism. The promotion ladder's `shadow → fairness` rungs were a _manual_
reviewer checklist (MODEL-GOVERNANCE.md §4, §6). A manual checklist is the 30th
percentile of operating control; an examiner expects the gate enforced
mechanically on every model/scorecard change.

## Decision

### Part A — `model_activations`: the persisted, authoritative activation record

**1. New durable table `model_activations` (append-only activation history).**
One row per activation event recording: the activated `model_version`, the model
`kind` (PROPENSITY today; the column makes the table reusable for the config and
per-lender axes without a schema change), the actor (`activated_by_type` /
`activated_by_id` — who/what), `activated_at` (when, `timestamptz`), the
**fairness-gate result** it cleared (pass flag + adverse-impact ratio + threshold +
flagged groups), and a free-text `reason`. Append-only: a deactivation/rollback is
a _new_ row, never an UPDATE — the history is the trail. The table carries **no
PII** (versions, codes, ratios, actor ids, a reason string the operator must keep
PII-free — mirrors the `failure_reason` contract on `decision_dlq`).

**2. The persisted record is authoritative; the env var is an override.**
Resolution order for the ACTIVE propensity version becomes:

```
explicit arg  >  PROPENSITY_MODEL_VERSION env (break-glass override)  >  latest model_activations row (kind=PROPENSITY)  >  heuristic default
```

The env var is **retained as a break-glass override** (ADR-0036's rollback path —
a single env flip — must keep working without a DB write, e.g. during an incident
when the DB is degraded). But in steady state the **persisted record is the
source of truth**: an operator activates by writing a `model_activations` row, not
by editing config. This inverts the prior posture (env authoritative) to
(persisted authoritative, env override) exactly as the lane requires.

**3. Standalone-purity preserved (ADR-0027).** The engine MUST NOT import
`@prisma/client`. So, mirroring the ADR-0033 ports/adapter split:

- A new **engine-pure** type `ModelActivationRecord` + resolver function
  `resolveActiveVersion({ persistedActiveVersion, envVersion, explicitVersion })`
  encodes the resolution order above as pure logic (model-registry.ts). It takes
  the persisted active version as a **plain argument** — no IO, fully testable,
  byte-deterministic.
- A new **port** `ModelActivationWriterPort` (persistence.port.ts) defines the
  auditable write + the "read latest active version" query.
- A new **Prisma adapter** `ModelActivationPrismaRepository` (its own file,
  raw-SQL via `Prisma.sql` like `DecisionPrismaRepository`) binds the port. It is
  the _only_ new code that touches Prisma.

`resolveActive()` keeps its existing env-or-heuristic behaviour for the pure /
standalone call sites (tests, replay) — adding a DB read into the hot path's pure
core would violate ADR-0027 and ADR-0028 determinism. The **persisted** active
version is resolved by the service layer at request entry (where Prisma already
lives, alongside the catalog/RLS reads) and passed to `decide()` via the existing
`RunDecisionOpts` injection seam, so the pure engine never learns about the DB.

**4. The activation write is fail-closed + auditable.** `activateModel()`
(service layer) refuses to write a row whose `fairnessGateResult.passes` is false
— a model that failed disparate-impact testing **cannot be activated**, the same
invariant `register()` already enforces (model-registry.ts:80-86), now also at the
persistence boundary. The write records the actor and reason and emits the audit
event. Activating an unregistered version also fails closed (the registry's
`get()` throws), so a persisted active version always resolves to a real,
fairness-gated model — or the hot path fails loudly (ADR-0036 fail-closed).

### Part B — CI model-change release gate

**1. A new `.github/workflows` job `model-change-gate`** runs on PRs that touch
the model/scorecard surface (`paths-filter` on the propensity port, scorer,
config, fairness/disparate-impact, model-registry, and the governance docs). When
no such file changed the job no-ops (cheap), mirroring the existing
`partner-portal-smoke` pattern in ci.yml.

**2. The gate runs three enforced checks and FAILS the build on regression:**

- **Fairness gate** — `evaluateFairnessGate` over a representative fixture against
  the catalog must `pass` the four-fifths rule (ADR-0029 §5). This surfaces
  `model-registry.ts:80-86`'s in-code throw as an _enforced build gate_.
- **Shadow comparison** — `compareConfigShadow` (config-shadow.ts) over the
  fixture must show the **served outcome stable**: same included set, same
  consumer-visible order, same top offer. Only the propensity score (World-B PULL
  order) may move. A change that perturbs the served decision fails the build.
- **Replay-determinism** — `replayDecision` (replay.ts) over the fixture must
  reproduce each decision byte-identically (fingerprint match, no mismatches).
  ADR-0028's replay invariant is now a CI gate, not just a spec.

**3. The gate logic is engine-pure + unit-tested.** A single pure function
`runModelChangeReleaseGate(...)` (engine) composes the three checks and returns a
structured `{ passes, failures[] }` verdict; the CI step runs it via a thin Node
entry (Vitest spec asserts the same function — green locally == green in CI). The
gate reuses the _existing_ fairness/shadow/replay primitives; it introduces no new
fairness math.

## Why preferred (add the control), not fallback (doc-only)

The lane requires a real activation trail and a real CI gate, achievable with an
additive table + a ports/adapter that mirrors ADR-0033 and a workflow job that
mirrors the existing ci.yml conditional pattern — **zero decision-outcome change**
(the resolution order is byte-identical when no `model_activations` row exists:
env-or-heuristic, exactly as today). So the preferred fix applies: persist the
control and enforce the gate, rather than documenting a checklist.

## Consequences

- Activation is now a **persisted, append-only, auditable event** (who/what/when
  - fairness verdict + reason), authoritative over the env var; the env flip
    remains as a break-glass override and incident-time rollback path.
- A model that failed disparate-impact testing **cannot be activated** at the
  persistence boundary, not only at `register()`.
- A model/scorecard change that regresses fairness, perturbs the served outcome,
  or breaks replay determinism **fails CI** — the promotion ladder's
  `shadow → fairness` rungs are mechanically enforced, not a manual checklist.
- The engine stays standalone-pure (ADR-0027): the new Prisma dependency lives in
  one adapter file; the resolution logic is a pure function the service feeds.
- No existing decision moved: with no `model_activations` row the resolution is
  env-or-heuristic, byte-identical to ADR-0036.

## Code references

- `apps/api/prisma/schema.prisma` — `model_activations` model.
- `apps/api/prisma/migrations/20260622_model_activation_record/migration.sql` —
  additive `CREATE TABLE` + indexes.
- `services/orchestration/src/decision/engine/model-registry.ts` —
  `ModelActivationRecord`, `resolveActiveVersion(...)` pure resolver.
- `services/orchestration/src/decision/engine/persistence.port.ts` —
  `ModelActivationWriterPort` + token.
- `services/orchestration/src/decision/model-activation.prisma.ts` — Prisma
  adapter (the only new Prisma-touching file).
- `services/orchestration/src/decision/model-activation.service.ts` —
  `activateModel()` fail-closed auditable write + active-version read.
- `services/orchestration/src/decision/engine/model-change-gate.ts` —
  `runModelChangeReleaseGate(...)` pure CI-gate composition.
- `.github/workflows/model-change-gate.yml` — the conditional CI release gate.
- `services/orchestration/test/engine-model-activation.spec.ts`,
  `services/orchestration/test/engine-model-change-gate.spec.ts` — tests.
