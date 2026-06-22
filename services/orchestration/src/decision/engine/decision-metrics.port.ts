import type { DecisionDisposition } from './aggregate.js';

/**
 * Decision golden-signal metrics seam (ADR-0037).
 *
 * Standalone-pure (ADR-0027): this module imports ONLY engine-internal types —
 * no `@opentelemetry/*`, no `@prisma/client`, no sibling service. The OTel-Meter
 * binding lives in `apps/api/src/observability/decision-metrics.otel.ts`, exactly
 * as the cipher/catalog/credit-pull ports bind their concrete adapters in the
 * outer app. The orchestration service injects this port `@Optional()`, so a
 * process that never binds an adapter (every pure test, World B without
 * observability) runs against {@link NOOP_DECISION_METRICS} and emits nothing.
 *
 * ── Cardinality + PII discipline (NON-NEGOTIABLE) ──────────────────────────
 * A metric label is a high-fan-out surface that ships to a third-party backend.
 * This is a real FCRA/ECOA consumer-credit engine. Therefore EVERY label below
 * is a BOUNDED, CLOSED enum. NO label may ever carry an application id, user id,
 * decision id, idempotency key, FICO, DTI, income, or any other consumer datum.
 * The largest cross-product is `decisions_total` at 4 dispositions × 2 paths = 8
 * series — three orders of magnitude under the 1000-per-metric budget. The label
 * *types* here are the allow-list; `metrics-cardinality.spec.ts` enforces it.
 *
 * Instrument names use OpenTelemetry snake_case + `_total` / `_ms` suffixes so a
 * Prometheus/OTLP backend renders them idiomatically; the SLO definitions in
 * `apps/partner-portal/lib/slo/definitions.ts` name these exact strings.
 */

/** Which credit-data path produced the decision (golden-signal: degraded path). */
export type DegradedPath = 'crs-softpull' | 'riskscore-fallback';

/** Why the byte-identical riskScore fallback was taken (or that it was not). */
export type CreditPullFallbackReason = 'unconfigured' | 'error' | 'none';

/** The stage at which a decision-side operation failed (golden-signal: errors). */
export type DecisionFailureStage = 'persist' | 'capture' | 'credit_pull' | 'dlq';

/** The outcome of a DLQ interaction — write at failure time, or a recovery attempt. */
export type DlqWriteOutcome = 'written' | 'recovered' | 'recover_failed';

/**
 * The metrics seam. Every method is best-effort and MUST be exception-safe at
 * the implementation: a metric emit that throws is a telemetry bug, never a
 * reason to fail a decision. The service still wraps calls defensively, but the
 * contract is that an adapter swallows its own errors.
 */
export interface DecisionMetricsPort {
  /** One completed decision. `disposition` + `degraded_path` are the only labels. */
  recordDecision(labels: { disposition: DecisionDisposition; degradedPath: DegradedPath }): void;
  /** End-to-end decision latency. `disposition` is the only label. */
  recordLatency(ms: number, labels: { disposition: DecisionDisposition }): void;
  /** A decision-side failure, bucketed by the stage that failed. */
  recordFailure(labels: { stage: DecisionFailureStage }): void;
  /** A credit-pull fallback (or `none` when a real soft-pull drove the decision). */
  recordCreditPullFallback(labels: { reason: CreditPullFallbackReason }): void;
  /** A DLQ write (at failure time) or a recovery-worker outcome. */
  recordDlqWrite(labels: { outcome: DlqWriteOutcome }): void;
  /**
   * Decision-capture coverage ratio over the fair-lending window (ADR-0043):
   * `captured / decisions` in [0,1]. Emitted by the fair-lending monitor (the
   * leader-gated daily pass), NOT the hot path. A drop below threshold means the
   * AIR population is materially incomplete and the disparate-impact verdict can
   * no longer be trusted. `proxyMode` is the only label (bounded enum). OPTIONAL
   * so every pre-ADR-0043 adapter + the NOOP stay valid; the monitor injects the
   * port @Optional() and no-ops when unbound.
   */
  recordCaptureCoverage?(ratio: number, labels: { proxyMode: ProxyMode }): void;
  /**
   * BISG ZIP→ZCTA geo-match rate over the sealed-path resolution (ADR-0043):
   * `matched / attempted` in [0,1]. Emitted by the sealed-path resolver when it
   * runs `bisg_full`. A low match rate means most consumer ZIPs failed to map to
   * a Census ZCTA, so the geographic prior silently dropped out and BISG quietly
   * degraded toward surname-only — the exact silent degradation ADR-0039/0043
   * forbid. Made VISIBLE here as a gauge (and an alert from the resolver) instead.
   * No label (the resolver always runs `bisg_full`). OPTIONAL so every pre-ADR-0043
   * adapter + the NOOP stay valid; the resolver injects the port @Optional().
   */
  recordGeoMatchRate?(ratio: number): void;
}

/** Which proxy mode the fair-lending monitor ran in — a bounded coverage-gauge label. */
export type ProxyMode = 'bisg_full' | 'state_only';

/** DI token — bind to the OTel adapter in the outer app (apps/api). */
export const DECISION_METRICS_PORT = Symbol.for('eazepay.decision.metrics');

/**
 * The inert default. Used everywhere no adapter is bound — pure tests, World B,
 * any process without an observability pipeline. Emits nothing, never throws.
 */
export const NOOP_DECISION_METRICS: DecisionMetricsPort = {
  recordDecision() {
    /* no-op */
  },
  recordLatency() {
    /* no-op */
  },
  recordFailure() {
    /* no-op */
  },
  recordCreditPullFallback() {
    /* no-op */
  },
  recordDlqWrite() {
    /* no-op */
  },
  recordCaptureCoverage() {
    /* no-op */
  },
  recordGeoMatchRate() {
    /* no-op */
  },
};

/**
 * The closed label allow-lists, exported so the cardinality spec can assert that
 * the engine never emits a label value outside these bounded enums (the PII +
 * cardinality guard). Keep in lock-step with the union types above.
 */
export const DEGRADED_PATHS: readonly DegradedPath[] = ['crs-softpull', 'riskscore-fallback'];
export const CREDIT_PULL_FALLBACK_REASONS: readonly CreditPullFallbackReason[] = [
  'unconfigured',
  'error',
  'none',
];
export const DECISION_FAILURE_STAGES: readonly DecisionFailureStage[] = [
  'persist',
  'capture',
  'credit_pull',
  'dlq',
];
export const DLQ_WRITE_OUTCOMES: readonly DlqWriteOutcome[] = [
  'written',
  'recovered',
  'recover_failed',
];
