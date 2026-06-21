import { describe, expect, it } from 'vitest';
import {
  CREDIT_PULL_FALLBACK_REASONS,
  DECISION_FAILURE_STAGES,
  DEGRADED_PATHS,
  DLQ_WRITE_OUTCOMES,
  NOOP_DECISION_METRICS,
  persistDecision,
  aggregateDecision,
  runDecision,
  IdentityBasisCipher,
  InMemoryDecisionRepository,
  type CanonicalPrequal,
  type DecideRequest,
  type DecisionMetricsPort,
  type DecisionFailureStage,
  type DegradedPath,
  type CreditPullFallbackReason,
  type DlqWriteOutcome,
  type DecisionDisposition,
  type PersistDecisionDeps,
  type PersistDecisionInput,
} from '../src/decision/engine/index.js';

/**
 * ADR-0037 — decision golden-signal metrics port.
 *
 * These specs assert the SEAM, not a live OTel collector: that the port's
 * bounded label allow-lists are exactly the closed enums (the cardinality + PII
 * guard), that the no-op default is inert, and that the persistence core fires
 * the `onDeadLetter` telemetry hook exactly on a successful dead-letter without
 * changing the existing all-or-nothing / rethrow behaviour (outcome-neutral).
 */

// A recording fake of the metrics port — captures every emitted label set so a
// test can prove WHICH bounded values were emitted (never a free-form string).
interface Emitted {
  decisions: Array<{ disposition: DecisionDisposition; degradedPath: DegradedPath }>;
  latencies: Array<{ ms: number; disposition: DecisionDisposition }>;
  failures: DecisionFailureStage[];
  fallbacks: CreditPullFallbackReason[];
  dlq: DlqWriteOutcome[];
}

function recordingMetrics(): { port: DecisionMetricsPort; emitted: Emitted } {
  const emitted: Emitted = {
    decisions: [],
    latencies: [],
    failures: [],
    fallbacks: [],
    dlq: [],
  };
  const port: DecisionMetricsPort = {
    recordDecision: (l) => emitted.decisions.push(l),
    recordLatency: (ms, l) => emitted.latencies.push({ ms, disposition: l.disposition }),
    recordFailure: (l) => emitted.failures.push(l.stage),
    recordCreditPullFallback: (l) => emitted.fallbacks.push(l.reason),
    recordDlqWrite: (l) => emitted.dlq.push(l.outcome),
  };
  return { port, emitted };
}

// ---- Fixtures (mirrors engine-persistence.spec.ts) ------------------------

const prequal: CanonicalPrequal = {
  tier: 'B',
  ficoBand: 720,
  dti: 0.32,
  openTradelines: 6,
  amountCents: 1_000_000,
  annualIncomeCents: 9_600_000,
  state: 'TX',
  brand: 'direct',
};
const request: DecideRequest = { applicationId: 'app_123', ...prequal };
const offersRun = runDecision(prequal, [
  {
    lenderProductId: 'lp_b1',
    lenderId: 'l_b1',
    tier: 'B',
    minAmountCents: '50000',
    maxAmountCents: '2000000',
    minTermMonths: 3,
    maxTermMonths: 60,
    permittedStates: ['TX', 'CA'],
    permittedBrands: [],
    enabled: true,
    priority: 10,
  },
]);
const offersAggregated = aggregateDecision(prequal, offersRun);
const offersInput: PersistDecisionInput = {
  request,
  runResult: offersRun,
  aggregated: offersAggregated,
};

function deps(extra?: Partial<PersistDecisionDeps>): {
  repo: InMemoryDecisionRepository;
  deps: PersistDecisionDeps;
} {
  const repo = new InMemoryDecisionRepository();
  let n = 0;
  return {
    repo,
    deps: {
      repository: repo,
      cipher: new IdentityBasisCipher(),
      now: () => new Date('2026-06-01T00:00:00.000Z'),
      newId: () => `dec_${++n}`,
      ...extra,
    },
  };
}

// ---- Label allow-list / cardinality (the PII guard) ------------------------

describe('decision metrics — bounded label allow-lists (cardinality + PII guard)', () => {
  it('degraded_path is exactly the two credit-data paths', () => {
    expect([...DEGRADED_PATHS].sort()).toEqual(['crs-softpull', 'riskscore-fallback']);
  });

  it('credit-pull fallback reasons are a closed 3-value enum', () => {
    expect([...CREDIT_PULL_FALLBACK_REASONS].sort()).toEqual(['error', 'none', 'unconfigured']);
  });

  it('failure stages are a closed 4-value enum', () => {
    expect([...DECISION_FAILURE_STAGES].sort()).toEqual([
      'capture',
      'credit_pull',
      'dlq',
      'persist',
    ]);
  });

  it('dlq write outcomes are a closed 3-value enum', () => {
    expect([...DLQ_WRITE_OUTCOMES].sort()).toEqual(['recover_failed', 'recovered', 'written']);
  });

  it('NO label enum value is id-shaped or PII-shaped', () => {
    // The whole point: a label can never be a UUID, an email, a FICO, an amount.
    // Every allowed value is a short, fixed, human keyword.
    const allValues = [
      ...DEGRADED_PATHS,
      ...CREDIT_PULL_FALLBACK_REASONS,
      ...DECISION_FAILURE_STAGES,
      ...DLQ_WRITE_OUTCOMES,
    ];
    const idShaped = /[0-9a-f]{8}-[0-9a-f]{4}|@|\d{3,}/i;
    for (const v of allValues) {
      expect(v.length).toBeLessThanOrEqual(20);
      expect(v).not.toMatch(idShaped);
    }
    // Total cross-product across all five instruments is tiny — well under the
    // 1000-per-metric budget. Largest is decisions_total at 4 dispositions × 2
    // paths = 8 series.
    expect(DEGRADED_PATHS.length * 4).toBeLessThan(1000);
  });
});

// ---- No-op default is inert ------------------------------------------------

describe('NOOP_DECISION_METRICS', () => {
  it('every method is a silent no-op (never throws)', () => {
    expect(() => {
      NOOP_DECISION_METRICS.recordDecision({ disposition: 'OFFERS', degradedPath: 'crs-softpull' });
      NOOP_DECISION_METRICS.recordLatency(12, { disposition: 'OFFERS' });
      NOOP_DECISION_METRICS.recordFailure({ stage: 'persist' });
      NOOP_DECISION_METRICS.recordCreditPullFallback({ reason: 'none' });
      NOOP_DECISION_METRICS.recordDlqWrite({ outcome: 'written' });
    }).not.toThrow();
  });
});

// ---- onDeadLetter hook: fires on a real dead-letter, outcome-neutral -------

describe('persistDecision — onDeadLetter telemetry hook (ADR-0037)', () => {
  it('fires the hook exactly once when a write fails and the dead-letter lands', async () => {
    const { repo, deps: d } = deps();
    repo.persistShouldThrow = new Error('db_down');
    let dlqWrites = 0;
    d.onDeadLetter = () => {
      dlqWrites += 1;
    };

    await expect(persistDecision(offersInput, d)).rejects.toThrow('decision_durable_write_failed');
    // The dead-letter landed → exactly one telemetry signal.
    expect(dlqWrites).toBe(1);
    expect(repo.deadLetters).toHaveLength(1);
  });

  it('does NOT fire the hook when the dead-letter itself also fails', async () => {
    const { repo, deps: d } = deps();
    repo.persistShouldThrow = new Error('db_down_persist');
    repo.dlqShouldThrow = new Error('db_down_dlq');
    let dlqWrites = 0;
    d.onDeadLetter = () => {
      dlqWrites += 1;
    };

    await expect(persistDecision(offersInput, d)).rejects.toThrow('decision_durable_write_failed');
    // Hard-down DB: nothing dead-lettered → no telemetry, and the ORIGINAL
    // behaviour (no DLQ row) is unchanged.
    expect(dlqWrites).toBe(0);
    expect(repo.deadLetters).toHaveLength(0);
  });

  it('a throwing hook never masks the DecisionPersistenceError (best-effort)', async () => {
    const { repo, deps: d } = deps();
    repo.persistShouldThrow = new Error('db_down');
    d.onDeadLetter = () => {
      throw new Error('metrics_backend_down');
    };
    // The decision-side error is what surfaces, not the telemetry error.
    await expect(persistDecision(offersInput, d)).rejects.toThrow('decision_durable_write_failed');
  });

  it('does NOT fire the hook on a successful write (no false DLQ signal)', async () => {
    const { deps: d } = deps();
    let dlqWrites = 0;
    d.onDeadLetter = () => {
      dlqWrites += 1;
    };
    const result = await persistDecision(offersInput, d);
    expect(result.replayed).toBe(false);
    expect(dlqWrites).toBe(0);
  });
});

// ---- A recording port observes only bounded labels -------------------------

describe('recording metrics port — emitted labels stay bounded', () => {
  it('only ever sees closed-enum disposition + degraded_path values', () => {
    const { port, emitted } = recordingMetrics();
    // Simulate the orchestration emit seam directly with the bounded enums.
    port.recordDecision({ disposition: 'OFFERS', degradedPath: 'crs-softpull' });
    port.recordLatency(42, { disposition: 'OFFERS' });
    port.recordFailure({ stage: 'persist' });
    port.recordCreditPullFallback({ reason: 'unconfigured' });
    port.recordDlqWrite({ outcome: 'written' });

    for (const d of emitted.decisions) {
      expect(DEGRADED_PATHS).toContain(d.degradedPath);
    }
    for (const f of emitted.failures) expect(DECISION_FAILURE_STAGES).toContain(f);
    for (const r of emitted.fallbacks) expect(CREDIT_PULL_FALLBACK_REASONS).toContain(r);
    for (const o of emitted.dlq) expect(DLQ_WRITE_OUTCOMES).toContain(o);
    expect(emitted.latencies[0]?.ms).toBe(42);
  });
});
