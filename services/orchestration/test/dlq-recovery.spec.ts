import { describe, expect, it } from 'vitest';
import {
  persistDecision,
  aggregateDecision,
  runDecision,
  IdentityBasisCipher,
  InMemoryDecisionRepository,
  type BasisCipherPort,
  type CanonicalPrequal,
  type DecideRequest,
  type DecisionMetricsPort,
  type DecisionRepositoryPort,
  type DlqWriteOutcome,
  type PersistDecisionDeps,
  type PersistDecisionInput,
} from '../src/decision/engine/index.js';
import { DecisionDlqRecoveryWorker } from '../src/decision/dlq-recovery.worker.js';

/**
 * ADR-0037 — decision DLQ recovery worker.
 *
 * Drives the full round-trip with the in-memory doubles: a failed durable write
 * dead-letters an encrypted bundle, then the worker reads it, decrypts it,
 * re-attempts the persist under the SAME idempotency key (byte-identical, no
 * engine re-run), and resolves it. Also exercises the idempotent collision path
 * (the original write already landed) and the attempt-bump-on-failure path.
 */

// ---- Fixtures --------------------------------------------------------------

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
const request: DecideRequest = {
  applicationId: 'a1f7c2e0-0000-4000-8000-000000000001',
  ...prequal,
};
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

function makeDeps(repo: InMemoryDecisionRepository, cipher: BasisCipherPort): PersistDecisionDeps {
  let n = 0;
  return {
    repository: repo,
    cipher,
    now: () => new Date('2026-06-01T00:00:00.000Z'),
    newId: () => `a1f7c2e0-0000-4000-8000-00000000010${++n}`,
  };
}

function recordingMetrics(): { port: DecisionMetricsPort; dlq: DlqWriteOutcome[] } {
  const dlq: DlqWriteOutcome[] = [];
  return {
    dlq,
    port: {
      recordDecision: () => undefined,
      recordLatency: () => undefined,
      recordFailure: () => undefined,
      recordCreditPullFallback: () => undefined,
      recordDlqWrite: (l) => dlq.push(l.outcome),
    },
  };
}

/** Dead-letter one decision into `repo` by failing the persist once. */
async function seedDeadLetter(
  repo: InMemoryDecisionRepository,
  cipher: BasisCipherPort,
): Promise<void> {
  repo.persistShouldThrow = new Error('db_down');
  await expect(persistDecision(offersInput, makeDeps(repo, cipher))).rejects.toThrow(
    'decision_durable_write_failed',
  );
  repo.persistShouldThrow = false; // DB recovers
}

// ---- Recovery: happy path --------------------------------------------------

describe('DecisionDlqRecoveryWorker — recovers a dead-letter under the same key', () => {
  it('re-attempts persist and resolves the row', async () => {
    const repo = new InMemoryDecisionRepository();
    const cipher = new IdentityBasisCipher();
    await seedDeadLetter(repo, cipher);

    // Pre-condition: nothing durably committed, one unresolved dead-letter.
    expect(repo.size).toBe(0);
    expect(await repo.countUnresolvedDlq()).toBe(1);

    const { port, dlq } = recordingMetrics();
    const worker = new DecisionDlqRecoveryWorker(repo, cipher, port);
    const result = await worker.run();

    expect(result.examined).toBe(1);
    expect(result.recovered).toBe(1);
    expect(result.failed).toBe(0);
    expect(result.backlog).toBe(0);

    // The decision is now durable — recovered byte-identically (same key).
    expect(repo.size).toBe(1);
    expect(await repo.countUnresolvedDlq()).toBe(0);
    expect(dlq).toEqual(['recovered']);
  });

  it('is idempotent — a second run after a resolved row recovers nothing', async () => {
    const repo = new InMemoryDecisionRepository();
    const cipher = new IdentityBasisCipher();
    await seedDeadLetter(repo, cipher);
    const worker = new DecisionDlqRecoveryWorker(repo, cipher);

    await worker.run();
    const second = await worker.run();
    expect(second.examined).toBe(0);
    expect(second.recovered).toBe(0);
    expect(repo.size).toBe(1); // never a double-write
  });
});

// ---- Recovery: collision = success (the original write already landed) -----

describe('DecisionDlqRecoveryWorker — treats a unique-violation as already-recovered', () => {
  it('resolves the row when persist reports a duplicate key (no double-write)', async () => {
    const repo = new InMemoryDecisionRepository();
    const cipher = new IdentityBasisCipher();
    await seedDeadLetter(repo, cipher);

    // Simulate the original write having landed (a racing client retry): the
    // recovery persist now collides. The in-memory repo doesn't model unique
    // keys, so we make the next persist throw a P2002-shaped error to drive the
    // collision branch.
    repo.persistShouldThrow = Object.assign(new Error('duplicate key value'), { code: 'P2002' });

    const { port, dlq } = recordingMetrics();
    const worker = new DecisionDlqRecoveryWorker(repo, cipher, port);
    const result = await worker.run();

    expect(result.recovered).toBe(1);
    expect(result.failed).toBe(0);
    expect(await repo.countUnresolvedDlq()).toBe(0);
    expect(dlq).toEqual(['recovered']);
  });
});

// ---- Recovery: failure bumps the attempt count, leaves the row -------------

describe('DecisionDlqRecoveryWorker — bumps attempts on a non-collision failure', () => {
  it('leaves the row unresolved and records recover_failed', async () => {
    const repo = new InMemoryDecisionRepository();
    const cipher = new IdentityBasisCipher();
    await seedDeadLetter(repo, cipher);

    // A real, non-duplicate persist failure (DB still flaky).
    repo.persistShouldThrow = new Error('connection reset');

    const { port, dlq } = recordingMetrics();
    const worker = new DecisionDlqRecoveryWorker(repo, cipher, port);
    const result = await worker.run();

    expect(result.recovered).toBe(0);
    expect(result.failed).toBe(1);
    expect(result.backlog).toBe(1); // still in the queue
    expect(await repo.countUnresolvedDlq()).toBe(1);
    expect(dlq).toEqual(['recover_failed']);

    // The attempt count was bumped (1 → 2) so the cap eventually stops re-trying.
    const rows = await repo.listRecoverableDlq({ limit: 10, maxAttempts: 8 });
    expect(rows[0]?.attempts).toBe(2);
  });

  it('stops re-examining a row once it hits the attempt cap', async () => {
    const repo = new InMemoryDecisionRepository();
    const cipher = new IdentityBasisCipher();
    await seedDeadLetter(repo, cipher);
    repo.persistShouldThrow = new Error('connection reset');
    const worker = new DecisionDlqRecoveryWorker(repo, cipher);

    // Drive enough failing passes to exhaust the cap (starts at attempts=1).
    for (let i = 0; i < 10; i++) await worker.run();

    // Past the cap, listRecoverableDlq returns nothing → examined drops to 0.
    const final = await worker.run();
    expect(final.examined).toBe(0);
  });
});

// ---- Recovery: PII discipline ----------------------------------------------

describe('DecisionDlqRecoveryWorker — never widens PII exposure', () => {
  it('a repository without recovery methods is an inert no-op', async () => {
    // A minimal port that omits listRecoverableDlq (a shadow double / legacy
    // adapter). The worker must skip rather than throw.
    const minimal: DecisionRepositoryPort = {
      findByIdempotencyKey: () => Promise.resolve(null),
      persist: () => Promise.resolve(),
      deadLetter: () => Promise.resolve(),
    };
    const worker = new DecisionDlqRecoveryWorker(minimal, new IdentityBasisCipher());
    const result = await worker.run();
    expect(result).toEqual({ examined: 0, recovered: 0, failed: 0, backlog: 0 });
  });
});
