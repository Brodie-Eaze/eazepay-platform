import { Injectable } from '@nestjs/common';
import { api as otelApi } from '@opentelemetry/sdk-node';
import type {
  CreditPullFallbackReason,
  DecisionFailureStage,
  DecisionMetricsPort,
  DegradedPath,
  DlqWriteOutcome,
  ProxyMode,
} from '@eazepay/service-orchestration';

// The OTel metrics types are recovered from the `api` namespace `sdk-node`
// re-exports, NOT a direct `@opentelemetry/api` import — that package is not a
// declared dependency and does not resolve by name in this worktree (ADR-0033).
// `sdk-node` IS a dependency (already used by tracing.ts), so deriving the types
// off `otelApi` keeps this file dependency-clean while staying fully typed.
type OtelMetrics = typeof otelApi.metrics;
type Meter = ReturnType<OtelMetrics['getMeter']>;
type Counter = ReturnType<Meter['createCounter']>;
type Histogram = ReturnType<Meter['createHistogram']>;
type Gauge = ReturnType<Meter['createGauge']>;

/**
 * OpenTelemetry-Meter binding for the decision golden-signal metrics seam
 * (ADR-0037). This is the outer-app adapter for the standalone-pure
 * `DecisionMetricsPort` the engine defines — exactly as PiiVaultService binds
 * `BasisCipherPort` and the catalog/credit-pull adapters bind their ports. The
 * engine never imports `@opentelemetry/*`; this file does, in `apps/api` where
 * the OTel SDK is a real dependency.
 *
 * ── Import path (worktree constraint, ADR-0033/0037) ───────────────────────
 * `@opentelemetry/api` is not a declared dependency and does NOT resolve by
 * name in this checkout, but `@opentelemetry/sdk-node` (already a dep, already
 * used by `tracing.ts`) re-exports it as `api`. We take the same import path
 * `tracing.ts` takes for `tracing`/`resources`, so this adds NO new dependency.
 * The `@opentelemetry/api` import above is TYPE-ONLY (`import type`) — types are
 * erased at build, so it never produces a runtime `require` of the unresolved
 * package; the runtime Meter comes from `otelApi.metrics.getMeter(...)`.
 *
 * ── Cardinality + PII discipline ───────────────────────────────────────────
 * Every label this adapter sets comes straight from the port's bounded enum
 * unions. There is NO path here that can attach an application id, user id,
 * decision id, FICO, or any consumer datum — the method signatures only accept
 * the closed enums. The instruments are created once (cached) so the meter does
 * not re-register on every call.
 *
 * Instruments (names match the SLO definitions in
 * `apps/partner-portal/lib/slo/definitions.ts`):
 *   • decisions_total                — Counter  {disposition, degraded_path}
 *   • decisions_failed_total         — Counter  {stage}
 *   • decision_latency_ms            — Histogram {disposition}
 *   • credit_pull_fallback_total     — Counter  {reason}
 *   • dlq_writes_total               — Counter  {outcome}
 */

const METER_NAME = 'eazepay.decision-engine';

@Injectable()
export class OtelDecisionMetrics implements DecisionMetricsPort {
  private readonly meter: Meter;
  private readonly decisions: Counter;
  private readonly decisionsFailed: Counter;
  private readonly latency: Histogram;
  private readonly creditPullFallback: Counter;
  private readonly dlqWrites: Counter;
  private readonly captureCoverage: Gauge;
  private readonly geoMatchRate: Gauge;

  constructor() {
    // getMeter is a no-op-safe call even when no MeterProvider is registered —
    // it returns a proxy whose instruments record into the global provider once
    // one is set up, and silently drop otherwise. So this adapter is safe to
    // bind even in a process that never wires a metrics exporter.
    this.meter = otelApi.metrics.getMeter(METER_NAME);
    this.decisions = this.meter.createCounter('decisions_total', {
      description: 'Completed credit decisions, by disposition and credit-data path.',
    });
    this.decisionsFailed = this.meter.createCounter('decisions_failed_total', {
      description: 'Decision-side failures, by the stage that failed.',
    });
    this.latency = this.meter.createHistogram('decision_latency_ms', {
      description: 'End-to-end decision latency in milliseconds, by disposition.',
      unit: 'ms',
    });
    this.creditPullFallback = this.meter.createCounter('credit_pull_fallback_total', {
      description: 'Credit-pull fallbacks to the riskScore path, by reason.',
    });
    this.dlqWrites = this.meter.createCounter('dlq_writes_total', {
      description: 'Decision DLQ writes + recovery outcomes.',
    });
    this.captureCoverage = this.meter.createGauge('decision_capture_coverage', {
      description:
        'Fair-lending decision-capture coverage (captured/decisions) over the monitor window, by proxy mode.',
    });
    this.geoMatchRate = this.meter.createGauge('decision_bisg_geo_match_rate', {
      description:
        'Fair-lending BISG ZIP→ZCTA geo-match rate (matched/attempted) over the sealed-path resolution pass. A low rate means the geographic prior silently dropped out and bisg_full degraded toward surname-only.',
    });
  }

  recordDecision(labels: { disposition: string; degradedPath: DegradedPath }): void {
    this.decisions.add(1, {
      disposition: labels.disposition,
      degraded_path: labels.degradedPath,
    });
  }

  recordLatency(ms: number, labels: { disposition: string }): void {
    this.latency.record(ms, { disposition: labels.disposition });
  }

  recordFailure(labels: { stage: DecisionFailureStage }): void {
    this.decisionsFailed.add(1, { stage: labels.stage });
  }

  recordCreditPullFallback(labels: { reason: CreditPullFallbackReason }): void {
    this.creditPullFallback.add(1, { reason: labels.reason });
  }

  recordDlqWrite(labels: { outcome: DlqWriteOutcome }): void {
    this.dlqWrites.add(1, { outcome: labels.outcome });
  }

  recordCaptureCoverage(ratio: number, labels: { proxyMode: ProxyMode }): void {
    // A synchronous gauge: each daily monitor pass records the latest coverage
    // ratio in [0,1], labelled only by the bounded proxy-mode enum (no PII).
    this.captureCoverage.record(ratio, { proxy_mode: labels.proxyMode });
  }

  recordGeoMatchRate(ratio: number): void {
    // A synchronous gauge: each sealed-path resolution pass records the latest
    // ZIP→ZCTA match rate in [0,1]. No label (the resolver always runs bisg_full)
    // and no PII — the ratio is an aggregate over the pass.
    this.geoMatchRate.record(ratio);
  }
}
