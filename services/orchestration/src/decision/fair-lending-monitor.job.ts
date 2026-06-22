import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import {
  DECISION_METRICS_PORT,
  DECISION_REPOSITORY_PORT,
  NOOP_DECISION_METRICS,
  disparateImpactGate,
  imputeRace,
  type DecisionMetricsPort,
  type DecisionRepositoryPort,
  type DisparateImpactResult,
  type FairLendingDecisionRow,
  type ImpactObservation,
  type ProxyMode,
  type ProxyReferenceDataPort,
} from './engine/index.js';

/**
 * FairLendingMonitorJob (ADR-0039) — the OPERATING fair-lending control.
 *
 * The four-fifths / adverse-impact-ratio (AIR) math (`disparate-impact.ts`) and
 * the enforced pre-launch gate (`fairness-gate.ts`) already existed, but only
 * ever ran over a synthetic CI fixture. This job is what finally runs the SAME
 * pure gate over the REAL persisted decision population, bucketed by an IMPUTED
 * protected class (BISG, ADR-0039), and raises an alert when the AIR crosses
 * below 0.80.
 *
 * ── Read-only + outcome-neutral (behaviorChanged: false) ────────────────────
 * The monitor NEVER reads, writes, or influences a single decision. It reads a
 * PII-FREE window projection (`listDecisionsForFairLending`), imputes a class IN
 * MEMORY, runs the gate, emits a structured signal, and discards the imputation.
 * The imputed class is NEVER persisted onto the decision spine (it never becomes
 * a feature or a basis input) — using a protected-class proxy in a decision is
 * exactly the violation this monitor exists to DETECT.
 *
 * ── Proxy mode ──────────────────────────────────────────────────────────────
 * BISG needs surname + a fine geocode. Both are PII and live encrypted off the
 * spine; the window read carries only a 2-letter `state`. So in THIS worktree
 * the job runs in `state_only` DEGRADED mode (geocode = state, no surname),
 * which detects a gross geographic redline but is NOT a production-grade BISG
 * run. When the production app binds a `ProxyInputResolver` over the sealed
 * `ConsumerProfile`/`HighsaleSnapshot` surname+tract reader, the resolver
 * supplies the surname + tract and the job runs `bisg_full`. The mode is logged
 * on every line so an operator can never mistake one for the other.
 *
 * ── Throw-free + best-effort ────────────────────────────────────────────────
 * `run()` never throws to its caller (the leader-gated scheduler wraps it too).
 * An adapter that predates the monitor (omits `listDecisionsForFairLending`)
 * makes the job ship inert. Counts + rates only — NEVER a row, an id, or a
 * consumer datum in any log line.
 */

/** DI token carrying the BISG reference-data port (prod = Census tables; tests = sample stub). */
export const PROXY_REFERENCE_DATA_PORT = Symbol.for('eazepay.decision.proxyReferenceData');

/** DI token carrying the optional sealed-path surname+tract resolver (prod-only). */
export const PROXY_INPUT_RESOLVER = Symbol.for('eazepay.decision.proxyInputResolver');

/** DI token carrying the monitor's tuning options. */
export const FAIR_LENDING_MONITOR_OPTIONS = Symbol.for(
  'eazepay.decision.fairLendingMonitorOptions',
);

/**
 * Optional sealed-path resolver (ADR-0039). Prod binds this to a reader of the
 * encrypted `ConsumerProfile`/`HighsaleSnapshot` that returns a subject's
 * surname + tract geocode under the same KMS envelope the basis uses, so the
 * monitor can run `bisg_full`. Keyed by a join the resolver owns; the monitor
 * never sees how it is looked up and never persists what comes back. When no
 * resolver is bound the job runs `state_only` degraded mode.
 */
export interface ProxyInputResolver {
  /**
   * Enrich the PII-free window rows with surname + tract for full BISG. The
   * implementation owns the join + the decrypt; the monitor only consumes the
   * (surname, geoKey) pair in memory. Returns one entry per input row, in order.
   */
  resolve(
    rows: readonly FairLendingDecisionRow[],
  ): Promise<ReadonlyArray<{ surname?: string | null; geoKey?: string | null }>>;
}

export interface FairLendingMonitorOptions {
  /**
   * Rolling lookback window in days. Default 760 (~25 months — the FCRA/Reg B
   * retention floor already on the rows). An operator can tighten this to a
   * recent operating window for a fresher signal.
   */
  windowDays?: number;
  /**
   * The four-fifths threshold. Default 0.8 (the classic prima-facie line). Lower
   * only with a documented rationale; the gate also enforces this default.
   */
  threshold?: number;
  /**
   * Minimum imputed-group cell size to participate in the AIR ratio. Default 30
   * (the EEOC §1607.4(D) informal minimum). Small cells are reported but
   * excluded from min/max so a noisy 0/1 group cannot trip a spurious fail.
   */
  minGroupSize?: number;
  /**
   * Decision-capture coverage threshold (ADR-0043). When `captured / decisions`
   * over the window drops below this, the monitor raises a `capture_coverage`
   * alert — dropped events silently shrink the AIR population, so a low coverage
   * means the disparate-impact verdict in the same pass cannot be trusted.
   * Default 0.99: capture is best-effort, but a >1% loss is material. In [0,1].
   */
  captureCoverageThreshold?: number;
}

// `ProxyMode` (bisg_full | state_only) is imported from the metrics port — its
// canonical home (ADR-0043), shared by the coverage-gauge label + this result.

/** Structured, PII-FREE result of one monitor pass. Counts + rates only. */
export interface FairLendingMonitorResult {
  /** Decisions read in the window. */
  examined: number;
  /** Decisions that were imputable to a group (the rest abstained → excluded). */
  imputed: number;
  /** True when the monitor had no read method / no rows — it ran inert. */
  skipped: boolean;
  /** Which proxy mode produced the buckets. */
  proxyMode: ProxyMode;
  /** The four-fifths verdict over the imputed population, or null when skipped. */
  impact: DisparateImpactResult | null;
  /**
   * Standardized mean difference of selection rate between the most- and
   * least-selected qualifying groups — a cheap corroborating signal. Null when
   * fewer than two qualifying groups exist (SMD is undefined).
   */
  smd: number | null;
  /** True iff an alert was emitted this pass (AIR below threshold). */
  alerted: boolean;
  /**
   * Decision-capture coverage `captured / decisions` over the window (ADR-0043),
   * or null when it could not be measured (adapter predates the count read, or
   * zero decisions in the window). The monitor's AIR runs over CAPTURED rows
   * only; this is the fraction of authoritative decisions that were captured.
   */
  captureCoverage: number | null;
  /** True iff a capture-coverage alert was emitted this pass (coverage below threshold). */
  coverageAlerted: boolean;
}

const DEFAULT_WINDOW_DAYS = 760;
const DEFAULT_CAPTURE_COVERAGE_THRESHOLD = 0.99;
const DAY_MS = 24 * 60 * 60 * 1000;

@Injectable()
export class FairLendingMonitorJob {
  private readonly logger = new Logger(FairLendingMonitorJob.name);
  private readonly windowDays: number;
  private readonly threshold: number;
  private readonly minGroupSize: number;
  private readonly captureCoverageThreshold: number;
  private readonly metrics: DecisionMetricsPort;

  constructor(
    @Inject(DECISION_REPOSITORY_PORT) private readonly repository: DecisionRepositoryPort,
    @Inject(PROXY_REFERENCE_DATA_PORT) private readonly referenceData: ProxyReferenceDataPort,
    @Optional()
    @Inject(PROXY_INPUT_RESOLVER)
    private readonly proxyInputResolver: ProxyInputResolver | null = null,
    @Optional()
    @Inject(FAIR_LENDING_MONITOR_OPTIONS)
    options: FairLendingMonitorOptions | null = null,
    @Optional()
    @Inject(DECISION_METRICS_PORT)
    metrics: DecisionMetricsPort | null = null,
  ) {
    this.windowDays = options?.windowDays ?? DEFAULT_WINDOW_DAYS;
    this.threshold = options?.threshold ?? 0.8;
    this.minGroupSize = options?.minGroupSize ?? 30;
    this.captureCoverageThreshold =
      options?.captureCoverageThreshold ?? DEFAULT_CAPTURE_COVERAGE_THRESHOLD;
    // @Optional() — pure tests / the catalog-only decide service bind no adapter.
    this.metrics = metrics ?? NOOP_DECISION_METRICS;
  }

  /**
   * Run one monitoring pass over the rolling window. Throw-free by contract.
   *
   * @param now Injectable clock for deterministic tests; defaults to wall-clock.
   */
  async run(now: Date = new Date()): Promise<FairLendingMonitorResult> {
    // Adapters that predate the monitor omit the read method — ship inert.
    if (!this.repository.listDecisionsForFairLending) {
      return this.inertResult();
    }

    const since = new Date(now.getTime() - this.windowDays * DAY_MS);
    let rows: FairLendingDecisionRow[];
    try {
      rows = await this.repository.listDecisionsForFairLending({ since });
    } catch (err) {
      // A read failure must never crash the cron thread — log + ship inert.
      this.logger.error({ err }, 'fair-lending monitor window read failed');
      return this.inertResult();
    }

    if (rows.length === 0) return this.inertResult();

    const { observations, proxyMode } = await this.bucketByImputedClass(rows);

    const impact = disparateImpactGate(observations, {
      threshold: this.threshold,
      minGroupSize: this.minGroupSize,
    });
    const smd = computeSelectionSmd(impact, this.minGroupSize);
    const alerted = !impact.passes;

    // ── Capture-coverage (ADR-0043) ────────────────────────────────────────
    // The AIR above runs over CAPTURED rows only (the window read inner-joins
    // decision_events). If capture dropped events non-randomly, disparate impact
    // can hide in the missing rows. Measure coverage against the AUTHORITATIVE
    // decision count, emit a gauge, and alert when it falls below threshold so
    // an operator knows this pass's AIR verdict is on an incomplete population.
    const { coverage: captureCoverage, coverageAlerted } = await this.checkCaptureCoverage(
      since,
      proxyMode,
    );

    if (alerted) {
      // The alert line — same { alert:true } shape the DLQ-backlog signal uses
      // (ADR-0037), so the documented Datadog/OTel monitor keys off `signal`.
      // PII-FREE: counts, rates, flagged GROUP labels (imputed class names) and
      // the ratio only — never a row, an id, or a consumer datum.
      this.logger.error(
        {
          alert: true,
          sev: 'warning',
          signal: 'disparate_impact',
          control: 'FL-AIR',
          proxyMode,
          adverseImpactRatio: round4(impact.adverseImpactRatio),
          threshold: impact.threshold,
          flaggedGroups: impact.flaggedGroups,
          smd: smd === null ? null : round4(smd),
          examined: rows.length,
          imputed: observations.length,
        },
        'fair-lending monitor: adverse-impact ratio below four-fifths threshold — review required',
      );
    } else {
      this.logger.log(
        {
          signal: 'disparate_impact',
          proxyMode,
          adverseImpactRatio: round4(impact.adverseImpactRatio),
          examined: rows.length,
          imputed: observations.length,
        },
        'fair-lending monitor pass complete — four-fifths satisfied',
      );
    }

    return {
      examined: rows.length,
      imputed: observations.length,
      skipped: false,
      proxyMode,
      impact,
      smd,
      alerted,
      captureCoverage,
      coverageAlerted,
    };
  }

  /**
   * Measure decision-capture coverage over the window (ADR-0043) and emit the
   * gauge + a `capture_coverage` alert when it falls below threshold.
   *
   * Throw-free: a count read that fails (or an adapter that predates the count
   * method) yields a null coverage + no alert — a missing coverage signal must
   * never crash the daily fair-lending pass. PII-FREE: two counts only.
   */
  private async checkCaptureCoverage(
    since: Date,
    proxyMode: ProxyMode,
  ): Promise<{ coverage: number | null; coverageAlerted: boolean }> {
    if (!this.repository.countCaptureCoverageForFairLending) {
      return { coverage: null, coverageAlerted: false };
    }
    let counts: { decisions: number; captured: number };
    try {
      counts = await this.repository.countCaptureCoverageForFairLending({ since });
    } catch (err) {
      this.logger.error({ err }, 'fair-lending monitor: capture-coverage count read failed');
      return { coverage: null, coverageAlerted: false };
    }

    // No decisions in the window → coverage is undefined, not zero. Skip silently.
    if (counts.decisions <= 0) return { coverage: null, coverageAlerted: false };

    const coverage = counts.captured / counts.decisions;
    // Best-effort gauge emit; the adapter swallows its own errors by contract,
    // and the method is optional so a pre-ADR-0043 adapter simply lacks it.
    this.metrics.recordCaptureCoverage?.(round4(coverage), { proxyMode });

    const coverageAlerted = coverage < this.captureCoverageThreshold;
    if (coverageAlerted) {
      this.logger.error(
        {
          alert: true,
          sev: 'warning',
          signal: 'capture_coverage',
          control: 'FL-CAPTURE',
          proxyMode,
          coverage: round4(coverage),
          threshold: round4(this.captureCoverageThreshold),
          decisions: counts.decisions,
          captured: counts.captured,
        },
        'fair-lending monitor: decision-capture coverage below threshold — disparate-impact verdict may be on an incomplete population',
      );
    }
    return { coverage, coverageAlerted };
  }

  /**
   * Impute each row's protected-class bucket via BISG and tag its favourable
   * outcome. Abstentions (neither signal available) are dropped — never bucketed
   * to a default class. Resolves the proxy mode: `bisg_full` when a sealed-path
   * resolver supplied surname+tract, else `state_only` degraded (geocode=state).
   *
   * The imputed class lives ONLY in the returned observations, which the gate
   * consumes and the caller discards. Nothing is persisted.
   */
  private async bucketByImputedClass(
    rows: readonly FairLendingDecisionRow[],
  ): Promise<{ observations: ImpactObservation[]; proxyMode: ProxyMode }> {
    // Full BISG when a sealed-path resolver is bound; degraded state-only
    // otherwise. A resolver failure falls back to degraded mode rather than
    // failing the pass — a coarse signal beats no signal.
    let enriched: ReadonlyArray<{ surname?: string | null; geoKey?: string | null }> | null = null;
    if (this.proxyInputResolver) {
      try {
        enriched = await this.proxyInputResolver.resolve(rows);
      } catch (err) {
        this.logger.error(
          { err },
          'fair-lending monitor: proxy-input resolver failed — degrading to state_only',
        );
        enriched = null;
      }
    }
    const proxyMode: ProxyMode = enriched ? 'bisg_full' : 'state_only';

    const observations: ImpactObservation[] = [];
    rows.forEach((row, i) => {
      const subject =
        enriched && enriched[i]
          ? { surname: enriched[i].surname, geoKey: enriched[i].geoKey ?? row.state }
          : { surname: null, geoKey: row.state };
      const imputation = imputeRace(subject, this.referenceData);
      // Abstain → exclude from the AIR table (never invent a class).
      if (imputation.bucket === null) return;
      observations.push({ group: imputation.bucket, favorable: row.favorable });
    });

    return { observations, proxyMode };
  }

  private inertResult(): FairLendingMonitorResult {
    return {
      examined: 0,
      imputed: 0,
      skipped: true,
      proxyMode: 'state_only',
      impact: null,
      smd: null,
      alerted: false,
      captureCoverage: null,
      coverageAlerted: false,
    };
  }
}

/**
 * Standardized mean difference of selection rate between the most- and
 * least-selected QUALIFYING groups (a Bernoulli proxy, pooled SD). A cheap
 * secondary signal alongside the four-fifths ratio: SMD ≳ 0.2 corroborates a
 * meaningful gap even when cell sizes make the ratio noisy. Returns null when
 * fewer than two groups qualify (SMD undefined) or the pooled SD is zero.
 */
export function computeSelectionSmd(
  impact: DisparateImpactResult,
  minGroupSize: number,
): number | null {
  const qualifying = impact.rates.filter((r) => r.total >= minGroupSize && r.total > 0);
  if (qualifying.length < 2) return null;
  const rates = qualifying.map((r) => r.rate);
  const max = Math.max(...rates);
  const min = Math.min(...rates);
  // Pooled SD of two Bernoulli rates: sqrt((p1(1-p1)+p2(1-p2))/2).
  const pooledVar = (max * (1 - max) + min * (1 - min)) / 2;
  const pooledSd = Math.sqrt(pooledVar);
  if (pooledSd === 0) return null;
  return (max - min) / pooledSd;
}

/** Round to 4 dp for a stable, low-noise log value. */
function round4(n: number): number {
  return Math.round(n * 1e4) / 1e4;
}
