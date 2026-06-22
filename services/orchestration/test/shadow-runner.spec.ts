import 'reflect-metadata';
import { describe, expect, it } from 'vitest';
import { ShadowRunnerService } from '../src/decision/shadow-runner.service.js';
import { ChallengerConfigRegistry } from '../src/decision/engine/challenger-registry.js';
import {
  ENGINE_CONFIG_V1,
  ENGINE_CONFIG_V2,
  InMemoryShadowRunRepository,
  type CanonicalPrequal,
  type CatalogProductFingerprint,
} from '../src/decision/engine/index.js';

/**
 * ADR-0047, lane B9 — live champion-challenger shadow runner.
 *
 * Drives the runner with the in-memory repository double + a fresh challenger
 * registry. Proves: (1) a registered challenger runs and the deltas persist;
 * (2) no challenger → inert, no row; (3) a throwing challenger AND a failing
 * repository are swallowed (the runner never throws — the served response, which
 * already returned in the controller, is unaffected); (4) idempotent on decisionId.
 */

// FICO kept low so v2's approvability factor moves the score without clamping.
const prequal: CanonicalPrequal = {
  tier: 'B',
  ficoBand: 440,
  dti: 0.3,
  openTradelines: 2,
  amountCents: 500_000,
  annualIncomeCents: 6_000_000,
  state: 'TX',
  brand: 'direct',
  approvabilityPct: 90,
};

const product = (id: string, priority: number): CatalogProductFingerprint => ({
  lenderProductId: `lp_${id}`,
  lenderId: id,
  tier: 'B',
  minAmountCents: '50000',
  maxAmountCents: '2000000',
  minTermMonths: 3,
  maxTermMonths: 60,
  permittedStates: ['TX', 'CA'],
  permittedBrands: [],
  enabled: true,
  priority,
});
const products = [product('l_alpha', 10), product('l_bravo', 20)];

const DECISION_ID = 'd1f7c2e0-0000-4000-8000-000000000001';
const MERCHANT_ID = '44444444-4444-4444-8444-444444444444';

function baseInput() {
  return {
    decisionId: DECISION_ID,
    merchantId: MERCHANT_ID,
    prequal,
    products,
    championConfig: ENGINE_CONFIG_V1,
    mlaCovered: false,
  };
}

describe('ShadowRunnerService', () => {
  it('runs the registered challenger and persists the deltas', async () => {
    const repo = new InMemoryShadowRunRepository();
    const registry = new ChallengerConfigRegistry();
    registry.register(ENGINE_CONFIG_V2);
    const runner = new ShadowRunnerService(repo, registry);

    await runner.run(baseInput());

    expect(repo.rows).toHaveLength(1);
    const row = repo.rows[0]!;
    expect(row.decisionId).toBe(DECISION_ID);
    expect(row.merchantId).toBe(MERCHANT_ID);
    expect(row.challengerConfigVersion).toBe(ENGINE_CONFIG_V2.configVersion);
    // v2 leaves the served outcome stable but moves the propensity score.
    expect(row.includedSetStable).toBe(true);
    expect(row.orderStable).toBe(true);
    expect(row.topOfferStable).toBe(true);
    expect(row.maxAbsScoreDelta).toBeGreaterThan(0);
    expect(row.scoreDeltas.length).toBeGreaterThan(0);
  });

  it('is inert (no row, no throw) when no challenger is registered', async () => {
    const repo = new InMemoryShadowRunRepository();
    const runner = new ShadowRunnerService(repo, new ChallengerConfigRegistry());

    await expect(runner.run(baseInput())).resolves.toBeUndefined();
    expect(repo.rows).toHaveLength(0);
  });

  it('swallows a persistence failure — never throws to the caller', async () => {
    const repo = new InMemoryShadowRunRepository();
    repo.recordShouldThrow = new Error('db down');
    const registry = new ChallengerConfigRegistry();
    registry.register(ENGINE_CONFIG_V2);
    const runner = new ShadowRunnerService(repo, registry);

    // The served response already returned; a persist failure must not surface.
    await expect(runner.run(baseInput())).resolves.toBeUndefined();
    expect(repo.rows).toHaveLength(0);
  });

  it('swallows a throwing challenger run — never throws to the caller', async () => {
    const repo = new InMemoryShadowRunRepository();
    const registry = new ChallengerConfigRegistry();
    // A malformed challenger config (no tiers) makes compareConfigShadow throw
    // inside runDecision; the runner must contain it.
    registry.register({ configVersion: 'broken-challenger' } as never);
    const runner = new ShadowRunnerService(repo, registry);

    await expect(runner.run(baseInput())).resolves.toBeUndefined();
    expect(repo.rows).toHaveLength(0);
  });

  it('computes + logs even when no repository is bound (flag on, adapter absent)', async () => {
    const registry = new ChallengerConfigRegistry();
    registry.register(ENGINE_CONFIG_V2);
    const runner = new ShadowRunnerService(undefined, registry);

    await expect(runner.run(baseInput())).resolves.toBeUndefined();
  });

  it('is idempotent on decisionId — a double run writes at most one row', async () => {
    const repo = new InMemoryShadowRunRepository();
    const registry = new ChallengerConfigRegistry();
    registry.register(ENGINE_CONFIG_V2);
    const runner = new ShadowRunnerService(repo, registry);

    await runner.run(baseInput());
    await runner.run(baseInput());

    expect(repo.rows).toHaveLength(1);
  });
});
