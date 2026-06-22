import { describe, expect, it, vi } from 'vitest';
import { Logger } from '@nestjs/common';
import {
  FairLendingMonitorJob,
  computeSelectionSmd,
  type ProxyInputResolver,
} from '../src/decision/fair-lending-monitor.job.js';
import {
  SampleProxyReferenceData,
  imputeRace,
  type DecisionMetricsPort,
  type DecisionRepositoryPort,
  type DisparateImpactResult,
  type FairLendingDecisionRow,
} from '../src/decision/engine/index.js';

/**
 * FairLendingMonitorJob (ADR-0039). Runs the existing four-fifths gate over a
 * PII-free decision window, bucketed by the BISG proxy. READ-ONLY: the monitor
 * never alters a decision. These assert the alerting verdict + degraded-mode +
 * abstention behaviour against the sample BISG reference.
 */

const ref = new SampleProxyReferenceData();

/**
 * Minimal repository double exposing ONLY the monitor's read method. Captures
 * the `since` it was called with so we can assert the rolling window. A null
 * `rows` simulates an adapter that predates the monitor (omits the method).
 */
class FakeRepo implements Pick<DecisionRepositoryPort, 'listDecisionsForFairLending'> {
  lastSince: Date | null = null;
  constructor(private readonly rows: FairLendingDecisionRow[]) {}
  listDecisionsForFairLending(opts: { since: Date }): Promise<FairLendingDecisionRow[]> {
    this.lastSince = opts.since;
    return Promise.resolve(this.rows);
  }
}

/** A row helper — favourable outcome + the spine group inputs. */
function row(state: string, favorable: boolean): FairLendingDecisionRow {
  return { state, favorable, tier: 'B', brand: 'direct' };
}

function makeJob(
  repo: Partial<DecisionRepositoryPort>,
  resolver?: ProxyInputResolver | null,
  options?: { minGroupSize?: number },
): FairLendingMonitorJob {
  // minGroupSize 1 by default so the small synthetic cells participate in the ratio.
  return new FairLendingMonitorJob(repo as DecisionRepositoryPort, ref, resolver ?? null, {
    minGroupSize: options?.minGroupSize ?? 1,
  });
}

/**
 * Pick states whose sample state-prior argmax is DISTINCT, so state_only mode
 * buckets them to different imputed classes. From bisg-sample-reference.ts:
 *   GA → white(52)        argmax white
 *   FL → white(53)        argmax white  (we use GA for the "white" bucket)
 *   CA → hispanic(39) vs white(36) → argmax hispanic
 * We use GA (→white) and CA (→hispanic) so the two buckets are different.
 */
const WHITE_STATE = 'GA';
const HISPANIC_STATE = 'CA';

describe('FairLendingMonitorJob — proxy bucketing (state_only degraded mode)', () => {
  it('buckets sample states to distinct imputed classes (precondition for the AIR tests)', () => {
    const white = imputeRace({ surname: null, geoKey: WHITE_STATE }, ref).bucket;
    const hispanic = imputeRace({ surname: null, geoKey: HISPANIC_STATE }, ref).bucket;
    expect(white).toBe('white');
    expect(hispanic).toBe('hispanic');
  });
});

describe('FairLendingMonitorJob.run', () => {
  it('PASSES (no alert) when offer rates are even across imputed groups', async () => {
    // Both state-buckets at ~100% offer rate → AIR 1.0 → passes, no alert.
    const rows = [
      ...Array.from({ length: 40 }, () => row(WHITE_STATE, true)),
      ...Array.from({ length: 40 }, () => row(HISPANIC_STATE, true)),
    ];
    const job = makeJob(new FakeRepo(rows));
    const errSpy = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

    const result = await job.run();

    expect(result.skipped).toBe(false);
    expect(result.proxyMode).toBe('state_only');
    expect(result.alerted).toBe(false);
    expect(result.impact?.passes).toBe(true);
    expect(result.imputed).toBe(80);
    // No alert line emitted.
    expect(
      errSpy.mock.calls.some((c) => (c[0] as { alert?: boolean } | undefined)?.alert === true),
    ).toBe(false);
    errSpy.mockRestore();
  });

  it('ALERTS when one imputed group is disparately declined (AIR < 0.8)', async () => {
    // white-bucket fully approved; hispanic-bucket ~40% approved → AIR ~0.4 →
    // below four-fifths → alert. A partial (not total) decline keeps the pooled
    // Bernoulli SD non-zero so the secondary SMD signal is also defined.
    const rows = [
      ...Array.from({ length: 40 }, () => row(WHITE_STATE, true)),
      ...Array.from({ length: 40 }, (_, i) => row(HISPANIC_STATE, i < 16)), // 16/40 = 40%
    ];
    const job = makeJob(new FakeRepo(rows));
    const errSpy = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

    const result = await job.run();

    expect(result.alerted).toBe(true);
    expect(result.impact?.passes).toBe(false);
    expect(result.impact?.adverseImpactRatio).toBeLessThan(0.8);
    expect(result.impact?.flaggedGroups).toContain('hispanic');
    expect(result.smd).not.toBeNull();

    // A structured alert line was emitted, PII-FREE: only counts/rates/labels.
    const alertCall = errSpy.mock.calls.find(
      (c) => (c[0] as { alert?: boolean } | undefined)?.alert === true,
    );
    expect(alertCall).toBeDefined();
    const ctx = alertCall?.[0] as Record<string, unknown>;
    expect(ctx.signal).toBe('disparate_impact');
    expect(ctx.proxyMode).toBe('state_only');
    expect(ctx.flaggedGroups).toContain('hispanic');
    // No id / consumer datum keys leaked into the alert context.
    const keys = Object.keys(ctx);
    expect(keys).not.toContain('applicationId');
    expect(keys).not.toContain('decisionId');
    expect(keys.some((k) => /ssn|dob|name|fico|dti|income|surname|zip/i.test(k))).toBe(false);
    errSpy.mockRestore();
  });

  it('alerts on a TOTAL separation (AIR 0) even though SMD is undefined there', async () => {
    // white-bucket fully approved; hispanic-bucket fully declined → AIR 0 → alert
    // fires on the four-fifths ratio. The pooled Bernoulli SD is 0 (both rates
    // are degenerate), so the secondary SMD is correctly null — the AIR signal
    // still carries the alert.
    const rows = [
      ...Array.from({ length: 40 }, () => row(WHITE_STATE, true)),
      ...Array.from({ length: 40 }, () => row(HISPANIC_STATE, false)),
    ];
    const job = makeJob(new FakeRepo(rows));
    const errSpy = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const result = await job.run();
    expect(result.alerted).toBe(true);
    expect(result.impact?.adverseImpactRatio).toBe(0);
    expect(result.smd).toBeNull();
    errSpy.mockRestore();
  });

  it('ships INERT when the adapter omits the read method (predates the monitor)', async () => {
    const job = makeJob({}); // no listDecisionsForFairLending
    const result = await job.run();
    expect(result.skipped).toBe(true);
    expect(result.alerted).toBe(false);
    expect(result.impact).toBeNull();
  });

  it('ships INERT on an empty window (no rows)', async () => {
    const job = makeJob(new FakeRepo([]));
    const result = await job.run();
    expect(result.skipped).toBe(true);
  });

  it('reads a rolling window measured back from the injected clock', async () => {
    const repo = new FakeRepo([row(WHITE_STATE, true)]);
    const job = new FairLendingMonitorJob(repo as unknown as DecisionRepositoryPort, ref, null, {
      windowDays: 30,
      minGroupSize: 1,
    });
    const now = new Date('2026-06-21T00:00:00.000Z');
    await job.run(now);
    expect(repo.lastSince?.toISOString()).toBe('2026-05-22T00:00:00.000Z');
  });

  it('switches to bisg_full when a sealed-path resolver supplies surname + tract', async () => {
    const rows = [row('TX', true), row('TX', true)];
    const resolver: ProxyInputResolver = {
      resolve: () =>
        Promise.resolve([
          { surname: 'Garcia', geoKey: '48201_tract_a' },
          { surname: 'Nguyen', geoKey: '06037_tract_b' },
        ]),
    };
    const job = makeJob(new FakeRepo(rows), resolver);
    const result = await job.run();
    expect(result.proxyMode).toBe('bisg_full');
    expect(result.imputed).toBe(2);
  });

  it('degrades to state_only when the resolver throws (coarse signal beats none)', async () => {
    const rows = [row(WHITE_STATE, true)];
    const resolver: ProxyInputResolver = {
      resolve: () => Promise.reject(new Error('vault unavailable')),
    };
    const job = makeJob(new FakeRepo(rows), resolver);
    const errSpy = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const result = await job.run();
    expect(result.proxyMode).toBe('state_only');
    errSpy.mockRestore();
  });

  it('excludes abstained rows from the AIR analysis (never defaults a class)', async () => {
    // An unknown state → no surname, no geo prior → abstain → excluded.
    const rows = [
      ...Array.from({ length: 5 }, () => row(WHITE_STATE, true)),
      ...Array.from({ length: 5 }, () => row('ZZ', true)), // unknown geo → abstain
    ];
    const job = makeJob(new FakeRepo(rows));
    const result = await job.run();
    expect(result.examined).toBe(10);
    expect(result.imputed).toBe(5); // only the resolvable rows are bucketed
  });

  it('never throws to its caller on a read failure (throw-free contract)', async () => {
    const repo: Partial<DecisionRepositoryPort> = {
      listDecisionsForFairLending: () => Promise.reject(new Error('db down')),
    };
    const job = makeJob(repo);
    const errSpy = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    await expect(job.run()).resolves.toMatchObject({ skipped: true });
    errSpy.mockRestore();
  });
});

describe('FairLendingMonitorJob — capture-coverage metric + alert (ADR-0043)', () => {
  /** A repo double exposing the window read + the coverage-count read. */
  class CoverageRepo implements Pick<DecisionRepositoryPort, 'listDecisionsForFairLending'> {
    constructor(
      private readonly rows: FairLendingDecisionRow[],
      private readonly counts: { decisions: number; captured: number } | 'throw' | null,
    ) {}
    listDecisionsForFairLending(): Promise<FairLendingDecisionRow[]> {
      return Promise.resolve(this.rows);
    }
    countCaptureCoverageForFairLending(): Promise<{ decisions: number; captured: number }> {
      if (this.counts === 'throw') return Promise.reject(new Error('count read down'));
      if (this.counts === null) return Promise.resolve({ decisions: 0, captured: 0 });
      return Promise.resolve(this.counts);
    }
  }

  function recordingMetrics(): {
    port: DecisionMetricsPort;
    coverage: Array<{ ratio: number; proxyMode: string }>;
  } {
    const coverage: Array<{ ratio: number; proxyMode: string }> = [];
    const port: DecisionMetricsPort = {
      recordDecision() {},
      recordLatency() {},
      recordFailure() {},
      recordCreditPullFallback() {},
      recordDlqWrite() {},
      recordCaptureCoverage: (ratio, l) => coverage.push({ ratio, proxyMode: l.proxyMode }),
    };
    return { port, coverage };
  }

  const evenRows = Array.from({ length: 40 }, () => row(WHITE_STATE, true));

  function makeCoverageJob(
    repo: Partial<DecisionRepositoryPort>,
    metrics: DecisionMetricsPort | null,
    captureCoverageThreshold = 0.99,
  ): FairLendingMonitorJob {
    return new FairLendingMonitorJob(
      repo as DecisionRepositoryPort,
      ref,
      null,
      { minGroupSize: 1, captureCoverageThreshold },
      metrics,
    );
  }

  it('emits the coverage gauge with the proxy mode + computes captured/decisions', async () => {
    const { port, coverage } = recordingMetrics();
    const repo = new CoverageRepo(evenRows, { decisions: 100, captured: 100 });
    const job = makeCoverageJob(repo, port);
    const result = await job.run();

    expect(result.captureCoverage).toBe(1);
    expect(result.coverageAlerted).toBe(false);
    expect(coverage).toEqual([{ ratio: 1, proxyMode: 'state_only' }]);
  });

  it('ALERTS when coverage drops below threshold (dropped capture could hide impact)', async () => {
    const repo = new CoverageRepo(evenRows, { decisions: 100, captured: 90 }); // 0.90 < 0.99
    const job = makeCoverageJob(repo, null);
    const errSpy = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

    const result = await job.run();

    expect(result.captureCoverage).toBeCloseTo(0.9);
    expect(result.coverageAlerted).toBe(true);
    const alertCall = errSpy.mock.calls.find(
      (c) => (c[0] as { signal?: string } | undefined)?.signal === 'capture_coverage',
    );
    expect(alertCall).toBeDefined();
    const ctx = alertCall?.[0] as Record<string, unknown>;
    expect(ctx.alert).toBe(true);
    expect(ctx.coverage).toBeCloseTo(0.9);
    expect(ctx.decisions).toBe(100);
    expect(ctx.captured).toBe(90);
    // PII-FREE: counts only, no id / consumer datum keys.
    const keys = Object.keys(ctx);
    expect(keys).not.toContain('decisionId');
    expect(keys.some((k) => /ssn|name|fico|dti|income|surname|zip/i.test(k))).toBe(false);
    errSpy.mockRestore();
  });

  it('does NOT alert when coverage is exactly at threshold', async () => {
    const repo = new CoverageRepo(evenRows, { decisions: 100, captured: 99 }); // 0.99 == threshold
    const job = makeCoverageJob(repo, null, 0.99);
    const result = await job.run();
    expect(result.coverageAlerted).toBe(false);
  });

  it('skips coverage silently when there are zero decisions in the window', async () => {
    const repo = new CoverageRepo(evenRows, null); // decisions: 0
    const job = makeCoverageJob(repo, null);
    const result = await job.run();
    expect(result.captureCoverage).toBeNull();
    expect(result.coverageAlerted).toBe(false);
  });

  it('never throws + no coverage when the count read fails', async () => {
    const repo = new CoverageRepo(evenRows, 'throw');
    const job = makeCoverageJob(repo, null);
    const errSpy = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const result = await job.run();
    expect(result.captureCoverage).toBeNull();
    expect(result.coverageAlerted).toBe(false);
    errSpy.mockRestore();
  });

  it('skips coverage when the adapter predates the count read (no method)', async () => {
    // FakeRepo has listDecisionsForFairLending but NOT the coverage count method.
    const job = makeCoverageJob(new FakeRepo(evenRows), null);
    const result = await job.run();
    expect(result.captureCoverage).toBeNull();
    expect(result.coverageAlerted).toBe(false);
  });
});

describe('computeSelectionSmd', () => {
  it('returns null with fewer than two qualifying groups', () => {
    const impact: DisparateImpactResult = {
      passes: true,
      adverseImpactRatio: 1,
      threshold: 0.8,
      rates: [{ group: 'white', total: 40, favorable: 40, rate: 1 }],
      flaggedGroups: [],
    };
    expect(computeSelectionSmd(impact, 30)).toBeNull();
  });

  it('is positive and finite when two groups diverge', () => {
    const impact: DisparateImpactResult = {
      passes: false,
      adverseImpactRatio: 0.5,
      threshold: 0.8,
      rates: [
        { group: 'white', total: 40, favorable: 40, rate: 1 },
        { group: 'hispanic', total: 40, favorable: 20, rate: 0.5 },
      ],
      flaggedGroups: ['hispanic'],
    };
    const smd = computeSelectionSmd(impact, 30);
    expect(smd).not.toBeNull();
    expect(smd as number).toBeGreaterThan(0);
    expect(Number.isFinite(smd as number)).toBe(true);
  });
});
