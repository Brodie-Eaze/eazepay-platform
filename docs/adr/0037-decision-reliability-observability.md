# ADR-0037: Decision-engine reliability & observability — golden-signal metrics, DLQ recovery, graceful shutdown, real alerts

- **Status:** Accepted
- **Date:** 2026-06-21
- **Deciders:** Brodie + Builder Council (reliability/SRE seat)
- **Relates to:** ADR-0011 (immutable audit via outbox), ADR-0023 (BullMQ async orchestration), ADR-0027 (decision-engine placement / module-first / standalone-pure), ADR-0033 (decision persistence + encrypted DLQ), ADR-0034 (tenant isolation / RLS), ADR-0035 (AAN credit-score disclosure). Closes the **Reliability G1/G3/G6/G7** gaps in `docs/ELEVATION-AUDIT.md` (consensus P0 #5: "No metrics emission; SLOs reference metrics that don't exist").

## Context

The audit scored Reliability/observability **58/100**: "Compliance record excellent;
operational telemetry near-absent." Four concrete, code-only gaps:

1. **No decision metrics (G1/G7).** `apps/partner-portal/lib/slo/definitions.ts` ships
   two `decision-engine` SLOs whose `sli.source` names counters —
   `decisions.computed`, `decisions.failed` — that **nothing emits**, and whose
   latency SLI keys off the route string `http.server.duration{route="/api/v1/decision-engine"}`
   while the real route is `/v1/decide`. The SLOs are fiction: a decline-rate
   spike, a DLQ backlog, or a credit-pull fallback storm are all invisible in real
   time.
2. **DLQ is write-only (G6).** `persistence.ts` dead-letters an encrypted
   `DurableDecisionWrite` into `decision_dlq` on a durable-write failure
   (ADR-0033), and the table was built with `attempts` / `last_attempt_at` /
   `resolved_at` columns **for recovery** — but **nothing reads it**. A row that
   dead-letters during an Aurora failover sits there forever; the decision is
   lost unless the client happens to retry under the same derived key.
3. **Bare `process.exit(0)` (G3).** Both `apps/api/src/main.ts` and
   `decide-service.main.ts` call `process.exit(0)` on SIGTERM after
   `stopTracing()`. On an ECS Fargate task replacement, in-flight HTTP requests
   and BullMQ jobs are killed mid-flight — a decision can be half-written, a
   queue job lost. No drain, no deadline.
4. **`alert:true` logs page nobody (G3).** The fair-lending guard
   (`onCaptureError`) and the AAN-failure path already log
   `{ alert: true, sev: 'critical', control: 'ECOA-02' }` — the _highest-stakes_
   signals in the whole engine — but there is no emitter turning those into a
   real page. They rely on someone having wired a Datadog/Sentry log monitor by
   hand, which is exactly the "if you can't see it, you can't fix it" failure.

### The hard constraints this ADR works within

- **Additive only — zero decision-outcome change.** This is a model-seam +
  reliability slice. Not one metric, drain, recovery, or alert is allowed to
  change _what_ the engine decides, the §615(a) basis, the idempotency key, or
  the replay bytes. Every new path is best-effort and side-car: a metric emit
  that throws must never fail a decision; a DLQ recovery re-attempt runs the
  **same** `persistDecision` under the **same** derived key (ADR-0033
  idempotency makes a double-recovery a no-op replay, never a double-write).
- **Standalone-pure engine (ADR-0027).** The pure core
  (`decision/engine/*`) must keep importing nothing but `@eazepay/shared-utils`
  and its own modules — **no `@opentelemetry/*`, no `@prisma/client`**. So the
  metric surface is a **port** (`DecisionMetricsPort`), exactly like
  `BasisCipherPort` / `CatalogSourcePort` / `CreditPullPort`. The OTel-backed
  adapter lives in `apps/api/src/observability/` where the SDK is a real
  dependency.
- **Worktree resolution constraint (ADR-0033).** `@opentelemetry/api` is **not a
  declared dependency** of any package and does **not resolve by name** in this
  checkout — but `@opentelemetry/sdk-node` (already a dep of `apps/api`, already
  used by `tracing.ts`) re-exports the metrics API as `import { api } from
'@opentelemetry/sdk-node'`. The OTel adapter takes the same import path
  `tracing.ts` already takes (`tracing`/`resources` from `sdk-node`), so it adds
  **no new dependency**.
- **PII-first, cardinality-disciplined (PII-first default; SRE skill).** This is
  a real FCRA/ECOA consumer-credit engine. A metric label is a high-fan-out
  surface that ships to a third-party backend. **No label may carry an
  application id, user id, decision id, idempotency key, FICO, DTI, income, or
  any other consumer datum.** Labels are bounded enums only.

## Decision

### 1. Decision golden-signal metrics — a port + an OTel adapter

A new **standalone-pure** port + a no-op default in the engine
(`decision/engine/decision-metrics.port.ts`), and an OTel-`Meter`-backed adapter
in `apps/api/src/observability/decision-metrics.otel.ts`. The orchestration
service injects the port `@Optional()` and emits at three seams it already owns
in `evaluate()`:

| Instrument                   | Type      | Bounded labels                                                   | Emit seam                                          |
| ---------------------------- | --------- | ---------------------------------------------------------------- | -------------------------------------------------- |
| `decisions_total`            | Counter   | `disposition` (4 enum), `degraded_path` (2 enum)                 | `evaluate()` after a decision is durable           |
| `decisions_failed_total`     | Counter   | `stage` (enum: `persist` \| `capture` \| `credit_pull` \| `dlq`) | persistDecision catch / onCaptureError / DLQ paths |
| `decision_latency_ms`        | Histogram | `disposition` (4 enum)                                           | `evaluate()` completion (wall-clock from entry)    |
| `credit_pull_fallback_total` | Counter   | `reason` (enum: `unconfigured` \| `error` \| `none`)             | credit-pull fallback in `evaluate()`               |
| `dlq_writes_total`           | Counter   | `outcome` (enum: `written` \| `recovered` \| `recover_failed`)   | persistence DLQ write + recovery worker            |

**Label budget:** the largest cross-product is `decisions_total` at
`4 dispositions × 2 paths = 8` series. Every metric is **< 16 series**, three
orders of magnitude under the 1000-per-metric cardinality budget. `disposition`
is the closed `DecisionDisposition` union; `degraded_path` is
`crs-softpull | riskscore-fallback`; all other labels are local closed enums.
**No label is a free-form string and none carries PII.** A
`metrics-cardinality.spec.ts` asserts the label _keys_ are exactly this allow-list
and that no emit call passes an id-shaped value.

**SLO reconciliation (G7).** Rather than rename five emitted metrics to the
SLO's dotted-notation `decisions.computed` (which would split the vocabulary
between OTel-underscore and BFF-dotted conventions), we **fix the SLO
definitions to name what the engine actually emits** and **correct the route
string** `/api/v1/decision-engine` → `/v1/decide`. The
`decision-engine-availability` SLI source becomes
`decisions_total / (decisions_total + decisions_failed_total{stage="persist"})`
and the latency SLI keys off `decision_latency_ms` (the in-process histogram)
with the route corrected. The SLOs stop being fiction without touching the
error-budget math or the board UI (only `sli.source` / `sli.metricName`
strings change). The `slo-doc-consistency` spec relationship is preserved.

### 2. DLQ recovery worker — leader-gated, idempotent re-attempt

A new repository **read** method `DecisionPrismaRepository.listRecoverableDlq()`
selects unresolved rows (`resolved_at IS NULL`, `attempts < MAX`, `retain_until >
now`) oldest-first, bounded by batch size. A new `DecisionDlqRecoveryWorker`
(invoked by an extension to `DsPipelineScheduler`, leader-gated by a **new**
advisory lock id `41016`, every 5 minutes) for each row:

1. Decrypts the DLQ bundle ciphertext through `BasisCipherPort.open` under the
   row's own AAD (`entity:'decision_dlq'`). The bundle is the original encrypted
   `DurableDecisionWrite`; the **basis inside it stays sealed** — recovery never
   widens PII exposure.
2. Re-attempts `repository.persist(write)` directly (the write is already fully
   built; we do **not** re-run the engine, so the decision is byte-identical by
   construction). On a `decision_records` unique/PK collision the original write
   already landed — that is a _success_, mark resolved.
3. On success → `markDlqResolved(id)` + `dlq_writes_total{outcome:"recovered"}`.
   On failure → `bumpDlqAttempt(id, reason)` + `dlq_writes_total{outcome:"recover_failed"}`,
   left for the next tick until `attempts` hits the cap.

The worker is **idempotent** by ADR-0033 construction: the original derived key
is embedded in the bundle, so a `persist` that races a client retry collides and
is treated as already-resolved, never a double-write. The worker emits an
**alert** (see §4) when `unresolved DLQ count > 0` is observed on a tick, so a
sustained backlog pages rather than rotting silently. The class is registered
only when `dsPipelineCron === true` (the existing leader gate); it ships inert
in dev/CI and on non-leader replicas, exactly like the label-backfill scheduler.

### 3. Graceful shutdown — drain, wait, 30s deadline

`main.ts` + `decide-service.main.ts` replace `process.exit(0)` with:

1. `app.enableShutdownHooks()` (registered at bootstrap) so Nest runs
   `onModuleDestroy` / `beforeApplicationShutdown` on every provider — BullMQ
   workers registered with `@nestjs/bullmq` close their consumers (drain
   in-flight, refuse new) on this hook.
2. `await app.close()` inside the signal handler — Nest stops accepting new
   HTTP connections, waits for in-flight handlers, and runs the destroy hooks.
3. A **30s hard deadline**: `Promise.race([app.close(), timeout(30_000)])`. If a
   wedged job blocks the drain past the deadline we log `{ alert: true }` and
   exit non-zero so the orchestrator (ECS) records an unclean stop rather than
   hanging until SIGKILL.
4. `stopTracing()` (flush spans) **after** the drain, then `process.exit(code)`.

This is the only change to the boot files; behaviour on a clean shutdown is
otherwise identical, and the decision path is untouched.

### 4. Real alerts — a structured `AlertPort` seam

A new **standalone** `AlertPort` (`apps/api/src/observability/alert.port.ts`)
with a default `LoggingAlertEmitter` that emits a single canonical structured
record (`{ alert: true, severity, control, signal, summary, ...boundedContext }`)
on a dedicated logger namespace `alerts`. The orchestration `alert:true` logs
(fair-lending `onCaptureError`, AAN-failure) and the DLQ-backlog signal call
this emitter. The emitter's structured shape is what a real monitor keys off —
the ADR **documents the monitor wiring** (Datadog log monitor on
`@alert:true @severity:critical`, Sentry `captureMessage` on the same) so the
"page" is a config artifact, not vapor. The emitter is `@Optional()`-injected;
absent it, the existing `logger.error({ alert: true, ... })` lines stay exactly
as they are (no regression). **No PII** enters an alert payload — `control`,
`signal`, `severity`, and ids-by-reference only; the same SEC-040 banned-key
discipline that guards audit rows applies (an `assertAlertSafe` guard mirrors
`assertAuditSafe`).

#### Monitor wiring (the "page" config, documented per the no-runbook-no-page rule)

| Signal                            | Source                                                          | Severity      | Monitor                                                                                | Runbook                              |
| --------------------------------- | --------------------------------------------------------------- | ------------- | -------------------------------------------------------------------------------------- | ------------------------------------ |
| Fair-lending guard violation      | `alerts` log `signal:fair_lending_capture`                      | P0 / critical | Datadog log monitor `@alert:true @signal:fair_lending_capture` → page on-call (Brodie) | `docs/runbooks/incident-response.md` |
| AAN generation failed after retry | `alerts` log `signal:aan_generation_failed` (`control:ECOA-02`) | P0 / critical | Datadog `@alert:true @control:ECOA-02` → page                                          | `docs/runbooks/incident-response.md` |
| DLQ backlog sustained             | `dlq_writes_total` + `alerts` log `signal:dlq_backlog`          | P1            | metric monitor `sum(dlq unresolved) > 0 for 15m`                                       | `docs/runbooks/webhook-dlq.md`       |
| Decision persist failure burn     | `decisions_failed_total{stage="persist"}`                       | P1            | SLO fast-burn (1h, 14×) on `decision-engine-availability`                              | `docs/runbooks/incident-response.md` |

Until the Datadog/Sentry integration lands, the `LoggingAlertEmitter` makes
every signal a single grep-able structured line on the `alerts` namespace, which
is the minimum honest state: **the signal exists and is uniform**, the
pager binding is one monitor rule away rather than buried in scattered log
strings.

## Consequences

**Positive**

- The two `decision-engine` SLOs become **real** — backed by emitted counters +
  an in-process latency histogram, route string corrected.
- DLQ stops being a leak: a write that dead-letters during an Aurora blip is
  re-attempted automatically, idempotently, under leader-gating, and a sustained
  backlog pages.
- ECS task replacement drains in-flight work instead of killing it; a wedged
  drain pages instead of hanging to SIGKILL.
- The highest-stakes compliance signals (fair-lending, AAN) have a uniform,
  monitor-ready structured shape.

**Negative / accepted**

- Metrics are **in-process OTel instruments**; a multi-replica absolute count
  must be summed at the collector (standard OTel posture, same as the BFF Map
  store note). Acceptable — the SLO math is ratio-based, not absolute.
- The OTel adapter is only active when `apps/api` boots with the SDK; in the
  pure engine tests the no-op port is used, so metric _emission_ is asserted at
  the port boundary, not against a live collector. Honest: we test that the
  service _calls_ the port with the right bounded labels, not that Datadog
  received them.
- The `LoggingAlertEmitter` is not itself a pager — it is the **seam** plus the
  documented monitor rule. The actual Datadog/Sentry monitor creation is an
  infra step listed here, not code in this slice.

## Verification

- `pnpm --filter @eazepay/service-orchestration test` — new specs:
  `decision-metrics.spec.ts` (port no-op + label allow-list / cardinality),
  `dlq-recovery.spec.ts` (idempotent re-attempt via in-memory repo, attempt
  bump, resolve on collision), plus the existing `engine-persistence` /
  `evaluate-credit-pull` suites stay green (no outcome drift).
- `tsc` + `eslint` on every touched file. Known worktree artifact (ADR-0033):
  `Cannot find module '@prisma/client'/'express'` from `persistence.prisma.ts`
  is pre-existing and not from this slice.
- A grep gate in `metrics-cardinality.spec.ts` proves no emit site passes an
  id/PII-shaped value as a label.
