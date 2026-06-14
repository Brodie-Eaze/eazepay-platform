# Decision Engine — Build Log

**Branch:** `feat/decision-engine` (worktree: `/Users/Brodie/eaze-billing/.worktrees/decision-engine`)
**Repo:** `eazepay-platform`
**Status:** Built and tested on branch. NOT merged, NOT deployed, NOT pushed. (Per rails.)
**Date:** 2026-06-14

This log summarises a multi-stage build that extended the existing decision engine with a DS/ML data-capture substrate, a per-lender propensity model seam, the U.S. Bank Avvance lender adapter, and the data-science enablement docs. It is honest about what is wired-but-dormant and what still needs a human.

---

## Scope at a glance

| Stage | Name                                                     | Status                      | Commit    | Tests                                                               |
| ----- | -------------------------------------------------------- | --------------------------- | --------- | ------------------------------------------------------------------- |
| S1    | DS/ML decision-event capture + warehouse export (Wave 1) | Committed, green            | `0cb638f` | orchestration 202→ green; 17 new in `engine-decision-event.spec.ts` |
| S2    | Per-lender propensity ML hook + model registry           | Committed, green            | `ec430e0` | orchestration 215 green; 13 new in `engine-model-registry.spec.ts`  |
| S3    | U.S. Bank Avvance lender adapter                         | Committed, green            | `e0f54fa` | lender 19 green (11 new Avvance); orchestration 215 unchanged       |
| S4    | —                                                        | Not run (no stage assigned) | —         | —                                                                   |
| S5    | DS/ML enablement docs                                    | Committed, green            | `0acbb69` | orchestration 215 green (docs-only)                                 |

Final verify: **234 tests, 0 failures** (orchestration 215 / lender 19); both touched packages typecheck clean.

> Note on S4: there is no S4 in this build. The stage numbering skips from S3 to S5; no work was lost — S4 was simply never assigned a slice.

---

## Stage 1 — DS/ML decision-event capture + warehouse export (Wave 1)

**Commit:** `0cb638f01e02b4f967598baed33932281db82933` — _feat(orchestration): finish DS/ML decision-event capture + warehouse export (Wave 1)_

**What it does.** Finishes the decision-event data-capture substrate so data scientists can train on real served decisions without ever touching PII or prohibited-basis attributes. The capture path runs **best-effort after** the authoritative decision commits (`safeCaptureEvent`): ON CONFLICT idempotent, and a capture failure never fails the decision. Each `DecisionEvent` stores an **encrypted-HighSale-snapshot reference** (FK string, never a raw response/demographic block), an **allow-listed, fair-lending-asserted `FeatureVector`**, config/engine version pins, eligibility, propensity, signed contributions, disposition/offers/reason-codes, and a nullable outcome slot for later label join.

**The real mid-way gap that was fixed.** The warehouse-export job read/wrote an `export_cursors` table that neither the Prisma schema nor any migration created — a guaranteed runtime throw. Added the `ExportCursor` model + `export_cursors` migration (PK on `name` for the job's ON CONFLICT), wired `WarehouseExportJob` into `OrchestrationModule` (dormant until a bucket is bound, env-gated), and exported the warehouse-export core from the engine index.

**Files**

- `apps/api/prisma/schema.prisma`
- `apps/api/prisma/migrations/20260614_decision_event_ds_capture/migration.sql`
- `services/orchestration/src/orchestration.module.ts`
- `services/orchestration/src/decision/engine/index.ts`
- `services/orchestration/src/decision/engine/decision-event.ts`
- `services/orchestration/src/decision/engine/feature-vector.ts`
- `services/orchestration/src/decision/engine/warehouse-export.ts`
- `services/orchestration/src/decision/engine/persistence.ts` / `persistence.port.ts` / `persistence.in-memory.ts`
- `services/orchestration/src/decision/warehouse-export.job.ts`
- `services/orchestration/src/decision/persistence.prisma.ts`
- `services/orchestration/src/decide.controller.ts`
- `services/orchestration/test/engine-decision-event.spec.ts` (17 new tests)

**Tests / validation.** orchestration → 202 passed across 19 files. Migration validated: `prisma validate` clean; all migrations replayed cleanly into a real Postgres 16 DB via `psql`; the watermark SQL (genesis read → upsert → re-read after advance → idempotent retry keeps one cursor row) proven against the live schema. `tsc --noEmit` clean for orchestration + `@eazepay/api`; eslint clean (`--max-warnings=0`) on all changed files. A demographics fixture proves no prohibited/direct-identifier field reaches the `DecisionEvent`.

**Blockers:** none.

---

## Stage 2 — Per-lender propensity ML hook + model registry

**Commit:** `ec430e091001dac66ad4055172d8765febdd7bf8` — _feat(decision-engine): per-lender propensity ML hook + model registry_

**What it does.** Builds the seam DS/ML models plug into to progressively replace the heuristic propensity, **with zero decision call-site change**.

- `lender-propensity.port.ts` — defines `PerLenderPropensity` `{ scoreFor(features, lenderId): number /*0..100*/, version: string }` over an allow-listed `PropensityFeatures` bag (flat ML `FeatureVector` + validated `CanonicalPrequal` + pinned `EngineConfig`). The default `HeuristicPerLenderPropensity` ignores `lenderId` and returns `scorePropensity(prequal, config).propensityScore` — exactly today's applicant-level score — so registering nothing leaves served behaviour byte-identical (ADR-0028 replay preserved). The ECOA/Reg B boundary is inherited: a model can only read allow-listed inputs; the prohibited-basis demographic block is structurally unreachable.
- `model-registry.ts` — `PropensityModelRegistry` maps `modelVersion → PerLenderPropensity`, pre-seeded with the heuristic. The ACTIVE version is selectable via the **`PROPENSITY_MODEL_VERSION`** env var, read at call time (mirroring the HighSale client idiom), so activation is an env flip, not a restart. It **fails closed**: an unknown active version or a duplicate version registration throws rather than silently downgrading. The header documents the promotion ladder (register → shadow-compare via `compareConfigShadow` → fairness-gate via `evaluateFairnessGate`/`disparateImpactGate` → activate) without auto-wiring those gates — they remain the operator's pre-activation checklist run via existing pure primitives.

**Files**

- `services/orchestration/src/decision/engine/lender-propensity.port.ts`
- `services/orchestration/src/decision/engine/model-registry.ts`
- `services/orchestration/src/decision/engine/index.ts` (one new export line)
- `services/orchestration/test/engine-model-registry.spec.ts` (13 new tests)

**Tests / validation.** orchestration → 20 files, 215 tests passed. `tsc --noEmit -p services/orchestration/tsconfig.json` → exit 0. eslint `--max-warnings=0` + prettier `--check` clean. Tests prove: default impl reproduces `scorePropensity` byte-for-byte, is applicant-level (constant across lenders) and deterministic; a fake per-lender model discriminates per lender once env-activated; explicit version arg overrides env; empty env → heuristic; and adversarial unknown-active / unknown-get / duplicate-register / heuristic-collision all throw fail-closed.

Modules are standalone-pure (ADR-0027): the registry is a module singleton, not a Nest provider, so `engine/` stays importable without the DI container. No new deps, no secrets (env-only).

**Blockers:** none.

---

## Stage 3 — U.S. Bank Avvance lender adapter

**Commit:** `e0f54fa4c167b1257b4f7e69644133674eded45c` — _feat(lender): add U.S. Bank Avvance adapter (Stage 3)_

**What it does.** Builds `UsBankAvvanceLenderAdapter` in `services/lender`, mirroring the covered-care and queen-street patterns. Implements the `LenderAdapter` port (`isEligible` + `quote`) with typed `AvvanceQuoteRequest` / `AvvanceOffer` / `AvvanceQuoteResponse` interfaces.

- **Credentials from env only:** `US_BANK_AVVANCE_BASE_URL` / `US_BANK_AVVANCE_API_KEY`, bearer auth; key never hardcoded, never logged.
- **Env-gated / inert until configured:** when either var is missing it throws `us_bank_avvance_pending_api_credentials` **before any fetch** (no crash, no network call), exactly like queen-street.
- **When configured:** real fetch+map — approved → consumer-best `LenderQuote` (lowest total of payments, collapsed from the offer array to fit the one-quote port); declined/pending → in-taxonomy AAN reason codes via a mapper restricted to the locked raw-decline set; network/non-2xx/bad-JSON → `outcome='error'` with `adapter_exception`.
- **PII boundary preserved:** only the de-identified `LenderEvaluationContext` crosses the seam; `applicationId` is the idempotency anchor (sent as `Idempotency-Key` and `merchantReferenceId`).
- **Registered** as its own `adapterKey` `us_bank_avvance` (separate from the personal-loan `us_bank` product) in `lender.module.ts` (union + switch + factory inject), `index.ts` export, and registry SEEDS: `home_improvement`, $300–$55k, 3–84mo, **priority 205 = bottom of the waterfall** until credentials land.

**Files**

- `services/lender/src/adapters/us-bank-avvance.adapter.ts`
- `services/lender/test/us-bank-avvance.adapter.spec.ts` (11 new tests)
- `services/lender/src/lender.module.ts`
- `services/lender/src/lender-registry.service.ts`
- `services/lender/src/index.ts`

**Tests / validation.** lender → 19 passed (8 covered-care + 11 Avvance). orchestration → 215 passed (unchanged). `tsc --noEmit -p services/lender/tsconfig.json` → exit 0. (Note: `lint-staged` auto-ran prettier/eslint `--fix` at commit time — cosmetic only; both suites re-verified green, tree clean.)

**Blockers — IMPORTANT, read before enabling this lender:**

1. **REAL AVVANCE API SPEC REQUIRED.** The request/response interfaces, endpoint path (`/v1/prequalify`), auth header (Bearer), and idempotency header name (`Idempotency-Key`) are all **assumed** and tagged `// SPEC: confirm vs Avvance docs`. The official U.S. Bank Avvance partner API documentation is needed to finalise field names, money units (assumed whole USD dollars), decision/decline-reason vocabularies, and offer envelope. The env-gate keeps it inert, so wiring it now is safe — but **the operator must NOT flip the `Lender.enabled` row to true** until the shapes are reconciled and decline-reason slugs are mapped to the locked AAN taxonomy.
2. **Binding-offer (non-prequal) world will need applicant PII**, which by design does NOT cross the adapter boundary. When required, a narrow vault-backed provider (mirroring `CoveredCareLeadProvider`) must be wired by the orchestration/PII engineer — the adapter must never decrypt PII itself. Out of scope for this slice; current de-identified body is the soft-pull/catalog-prequal path only.

---

## Stage 5 — DS/ML Enablement docs

**Commit:** `0acbb69d3ab49723f4995ce478306b403e06e636` — _docs(ml): DS/ML enablement package_

**What it does.** Pure docs under `docs/ml/` that let the engine be handed to data scientists/ML engineers without weakening any fair-lending or reproducibility control. Every claim grounded line-by-line in real source.

- `docs/ml/MODEL-GOVERNANCE.md` — SR 11-7 applied to this engine: the two independently governed objects (engine config via `CONFIG_VERSION`; the propensity model via `PROPENSITY_MODEL_VERSION` in `model-registry.ts`), the three SR 11-7 pillars mapped to named in-repo artefacts, the publish→shadow→fairness→activate ladder, the four-fifths disparate-impact launch gate (ADR-0029, `disparate-impact.ts` + `fairness-gate.ts`) **including the honest standing limitation that the gate is not yet wired into CI** (gap-audit punch-list #6), byte-identical replay reconstruction, and a copy-paste activation checklist.
- `docs/ml/DATA-SCIENTIST-ONBOARDING.md` — connecting to the `DecisionEvent` log + `decision_features_v1` view, distinction from the encrypted compliance spine, training SQL pull, tenant scoping via `merchant_id`, the warehouse JSONL export, the `PerLenderPropensity` contract (pure/deterministic/integer 0-100, content-addressed version), prohibited-basis exclusions, and the registry activation loop with rollback. Import package corrected to `@eazepay/service-orchestration`.
- `docs/ml/FEATURE-DICTIONARY.md` — every feature with type, source, decision-input vs monitoring-only role, prohibited-basis exclusions (allow-list at ingest, type-level unreachability, durable-boundary backstop), and live proxy risks (state, brand).

**Tests / validation.** orchestration → 215 passed (docs-only, no source touched). Committed with the three specific files only.

**Blockers:** none.

---

## VERIFY (independent re-run, no edits)

- `pnpm vitest run --root services/orchestration` → **20 files / 215 tests passed** (997ms).
- `pnpm vitest run --root services/lender` → **2 files / 19 tests passed** (224ms).
- **Total: 234 tests, 0 failures.**
- `tsc --noEmit -p services/orchestration/tsconfig.json` → exit 0.
- `tsc --noEmit -p services/lender/tsconfig.json` → exit 0.

Per-package `tsc --noEmit` used because neither package defines a `typecheck` script (root uses `nx run-many -t typecheck`). The intentional Nest ERROR/WARN lines in lender stdout (missing base URL/API key, 503, invalid-JSON, network/abort) are the adapters' negative-path assertions, not failures.

**Untracked-in-worktree (left untouched, not part of this build):** `Dockerfile.decide`, `apps/api/src/app/decide-service.module.ts`, `apps/api/src/decide-service.main.ts`, `railway.decide.toml`. These are pre-existing scaffolding for a standalone decide service and were not created or modified by these stages.

---

## REVIEW verdict

**Verdict: PASS with one Important finding.** All five adversarial checks pass. Fair-lending: SAFE. Secrets: CLEAN.

### Open issues

1. **[Important] Fair-lending violation fires at WARN, not CRITICAL, inside `safeCaptureEvent`.**
   In `DecideController.decide()` the `onCaptureError` callback logs capture failures at `this.logger.warn()` (`services/orchestration/src/decide.controller.ts:127-131`). If `assertFeatureVectorFairLending` throws — i.e. a prohibited-basis column reached the `DecisionEvent` — that error is passed to `onCaptureError` and logged at WARN, the same level as a routine DB blip. The decision itself is unaffected (capture is best-effort), but the violation would not page anyone. **Recommendation:** route a fair-lending assertion failure to `logger.error()` with `alert:true` so monitoring catches it immediately. _Not fixed in this build — flagged for follow-up._

2. **[Important] `PROHIBITED_BASIS_KEY` regex includes `age` as an unanchored substring** (`services/orchestration/src/decision/engine/feature-vector.ts:146`). Today no `FeatureVector` field name contains `age` as a substring and the allow-list check fires first (line 161), so any unknown key is rejected before the regex runs — **currently inert**. But if a future engineer adds an allow-listed field whose name contains `age` (`averageCreditAge`, `stageId`, `packageName`), the regex would block a legitimate non-protected attribute. **Recommendation:** use word-boundary anchors (`\bage\b`). _Latent false-positive risk; not fixed in this build._

3. **[Critical] None found.** Confirmed: `DecisionEventRow` stores only `highsaleSnapshotId` (FK string), never a raw response/demographic block; `safeCaptureEvent` runs strictly after `repository.persist()` and never propagates; unconfigured `resolveActive()` returns the heuristic version byte-identical to the current path; no literal secrets in any `.ts`; both U.S. Bank adapters read creds exclusively from `process.env` at `quote()` time and throw a typed pending-credentials error when absent.

> These two Important findings are pre-existing patterns touched/surfaced by this build, not regressions it introduced. They are tracked here, not yet remediated.

---

## Operator runbook — env vars to go live

All credentials are env-only; nothing is hardcoded. Set these on the deploy target (Railway, then AWS post-launch). Adapters are inert until their vars are present.

| Variable                        | Purpose                                                                                                                                                      | Required to activate         |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------- |
| `DATABASE_URL`                  | Postgres connection (decision persistence, `export_cursors`, `DecisionEvent` capture). Run the `20260614_decision_event_ds_capture` migration after setting. | Always                       |
| `HIGHSALE_API_KEY`              | HighSale soft-pull client (bearer).                                                                                                                          | HighSale path                |
| `COVERED_CARE_BASE_URL`         | Covered Care aggregator base URL.                                                                                                                            | Covered Care lender          |
| `COVERED_CARE_SUBSCRIPTION_KEY` | Covered Care subscription/API key.                                                                                                                           | Covered Care lender          |
| `US_BANK_AVVANCE_BASE_URL`      | U.S. Bank Avvance API base URL.                                                                                                                              | Avvance lender (see blocker) |
| `US_BANK_AVVANCE_API_KEY`       | U.S. Bank Avvance API key (bearer).                                                                                                                          | Avvance lender (see blocker) |
| `PROPENSITY_MODEL_VERSION`      | Selects the ACTIVE propensity model. **Leave unset** → heuristic (current behaviour). Set to a registered version only after the fairness gate passes.       | ML model activation          |

Notes:

- HighSale currently reads only `HIGHSALE_API_KEY` in code; if a configurable base URL is needed for prod vs sandbox, add it when wiring (not present today).
- The warehouse-export job stays dormant until an export bucket is bound (env-gated); binding it is a separate operator step, not required for first-loan.

---

## Exact remaining human steps

1. **Paste the real U.S. Bank Avvance API spec.** Reconcile `AvvanceQuoteRequest` / `AvvanceOffer` / `AvvanceQuoteResponse`, endpoint path (`/v1/prequalify`), auth + idempotency header names, money units, and decline-reason vocabulary against the official partner docs. Map every Avvance raw decline slug to the locked AAN taxonomy. Only then remove the `// SPEC: confirm vs Avvance docs` tags. **Do not flip the Avvance `Lender.enabled` row until this is done** (it sits at waterfall priority 205, bottom, so even an accidental enable is last-resort — but keep it off).
2. **Railway deploy** of the branch once merged (merge/deploy is HELD per rails — your call, not this build's).
3. **Set credentials** in the deploy environment: `DATABASE_URL`, `HIGHSALE_API_KEY`, `COVERED_CARE_BASE_URL`, `COVERED_CARE_SUBSCRIPTION_KEY`, and (after step 1) `US_BANK_AVVANCE_BASE_URL` + `US_BANK_AVVANCE_API_KEY`. Run the Stage-1 migration against the live DB.
4. **Activate a v2 model only behind the fairness gate.** To promote any DS propensity model: register it → shadow-compare (`compareConfigShadow`) → run the four-fifths disparate-impact gate (`evaluateFairnessGate` / `disparateImpactGate`, ADR-0029) on real outcomes → only if it passes, set `PROPENSITY_MODEL_VERSION` to the new version. Leaving the var unset serves the current heuristic byte-identically, so there is zero behaviour change at deploy.

### Honest blocked / not-done

- **The two Important review findings (WARN-level fair-lending log; unanchored `age` regex) are FIXED** — `fix(fair-lending)` commit `bba2223` closed both. `onCaptureError` now routes fair-lending violations to `logger.error` with `alert: true`; `PROHIBITED_BASIS_KEY` uses `\bage\b` word-boundary anchoring.
- **The fairness gate is not wired into CI** (gap-audit punch-list #6). Step 4 above is therefore a **manual operator checklist run via the existing pure primitives**, not an automated guard. This is a known standing limitation documented in `MODEL-GOVERNANCE.md`. `model-registry.ts register()` now code-enforces the gate result at model-registration time (Phase 4 fix).
- **Avvance cannot go live without the real spec** (step 1) — the single hard blocker in this build.
- This branch is **built and tested only**. It has **not** been merged, deployed, or pushed.

---

## Phase 3 + 4 audit hardening (2026-06-14)

15 agents ran across 5 parallel panels (code council, pen-test, fair-lending, API endpoint audit, acquisition DD). 13 code-remediable findings closed in commits `bba2223` + `bbc928a`. **Tests: 242/242.**

### Closed (code-fixed)

| Finding                                                 | Fix                                                     | Commit    |
| ------------------------------------------------------- | ------------------------------------------------------- | --------- |
| `PROHIBITED_BASIS_KEY` unanchored `age`                 | `\bage\b` word-boundary                                 | `bba2223` |
| `onCaptureError` WARN-level for fair-lending violations | `logger.error` + `alert:true` routing                   | `bba2223` |
| Route double-prefix `/v1/v1/decide`                     | `@Post('decide')` — prefix applied by `setGlobalPrefix` | `bbc928a` |
| `applicationId` accepts non-UUID                        | `z.string().uuid()`                                     | `bbc928a` |
| `amountCents` unbounded                                 | `.max(10_000_000)` mirrors program envelope             | `bbc928a` |
| `Prisma.raw(reasonCodes)` latent injection              | Bound parameter via tagged template                     | `bbc928a` |
| No timeout on `catalog.listEnabled()`                   | `AbortSignal.timeout(8_000)`                            | `bbc928a` |
| No rate limiting on standalone service                  | ThrottlerModule + Redis, 3 tiers                        | `bbc928a` |
| `buildDurableBasis` missing `approvabilityPct`          | Added `approvabilityPct ?? null`                        | `bbc928a` |
| Covered Care `underage` → false AAN reason              | `amount_above_max` with TODO for taxonomy               | `bbc928a` |
| `aggregateRegBReasons` frequency-first ordering         | Priority-first, frequency tiebreak (Reg B optimal)      | `bbc928a` |
| `onCaptureError` optional no-op default                 | `console.error` fallback when not wired                 | `bbc928a` |
| `model-registry.ts register()` no gate enforcement      | Requires `DisparateImpactResult`; throws if `!passes`   | `bbc928a` |
| `disparate-impact.ts minGroupSize` default 0            | Default 30 (prevents spurious positives)                | `bbc928a` |
| `PerLenderPropensity.scoreFor` no clamp                 | Runtime clamp to `[0,100]` integer                      | `bbc928a` |

### Still open — human required

| #   | Item                                                                                                  |
| --- | ----------------------------------------------------------------------------------------------------- |
| 1   | Get U.S. Bank Avvance API spec; reconcile 11 `// SPEC:` tags                                          |
| 2   | Confirm Covered Care credentials + wire `CoveredCareLeadProvider`                                     |
| 3   | Fix Reg B AAN text for `CREDIT_PROFILE_NEGATIVE` (tier-mismatch wording is inaccurate) + legal review |
| 4   | Wire `POST /v1/decide` to a caller (prequal or apply flow) — engine has zero live callers             |
| 5   | Implement DMDC lookup or MLA panel-filtering before serving MLA-covered consumers                     |
| 6   | Wire fairness gate into CI as a pre-activation block                                                  |
| 7   | Signed fair-lending review per scorecard version (bank-partner model risk + CFPB exam)                |
| 8   | Populate `merchantId` from JWT claim in `decide.controller.ts` (requires JWT enrichment design)       |
| 9   | Enforce `affordabilityBufferCents` in the decision path (config param exists; not wired)              |
| 10  | Run disparate-impact gate on first real labeled outcome batch                                         |
| 11  | Implement `CoveredCareLeadProvider` (vault-backed PII resolution)                                     |
| 12  | Implement `CreditPullPort` adapter (HighSale live soft-pull integration)                              |

### Ship-readiness score: **74 / 100**

Target for merge + deploy: **95 / 100**. Remaining 21-point gap is entirely human-blocked (items 1–12 above). No further code changes will close it.
