import 'reflect-metadata';
import { describe, expect, it, vi } from 'vitest';
import type { SessionContext } from '@eazepay/service-auth';
import { DecideController } from '../src/decide.controller.js';
import { ShadowRunnerService } from '../src/decision/shadow-runner.service.js';
import { ChallengerConfigRegistry } from '../src/decision/engine/challenger-registry.js';
import {
  ENGINE_CONFIG_V2,
  IdentityBasisCipher,
  InMemoryCatalogSource,
  InMemoryDecisionRepository,
  InMemoryShadowRunRepository,
  type CatalogProductFingerprint,
  type DecideRequestWire,
} from '../src/decision/engine/index.js';

/**
 * ADR-0047, lane B9 — the live shadow runner wired into DecideController.
 *
 * The contract: the served /v1/decide response is byte-identical and not delayed
 * whether the shadow runner is absent, present-and-succeeding, present-and-slow,
 * or present-and-throwing. The runner is fired fire-and-forget AFTER the response
 * is built and is NOT awaited, so a slow/erroring challenger can never affect or
 * delay what the caller receives.
 */

const OWNER_USER_ID = '11111111-1111-4111-8111-111111111111';
const APPLICATION_ID = '33333333-3333-4333-8333-333333333333';
const MERCHANT_ID = '44444444-4444-4444-8444-444444444444';

const PREQUAL = {
  tier: 'B' as const,
  ficoBand: 720,
  dti: 0.32,
  openTradelines: 6,
  amountCents: '1000000',
  annualIncomeCents: '9600000',
  state: 'TX' as const,
  brand: 'direct' as const,
};
const VALID_BODY: DecideRequestWire = { applicationId: APPLICATION_ID, ...PREQUAL };

const PRODUCT: CatalogProductFingerprint = {
  lenderProductId: 'lp_1',
  lenderId: 'l_1',
  tier: 'B',
  minAmountCents: '50000',
  maxAmountCents: '2000000',
  minTermMonths: 3,
  maxTermMonths: 60,
  permittedStates: ['TX'],
  permittedBrands: [],
  enabled: true,
  priority: 10,
};

function makePrisma() {
  return {
    application: {
      findUnique: vi.fn().mockResolvedValue({ userId: OWNER_USER_ID, merchantId: MERCHANT_ID }),
    },
  };
}

const req: { user?: SessionContext } = {
  user: { userId: OWNER_USER_ID, sessionId: 'sess-1', merchantId: MERCHANT_ID } as SessionContext,
};

type DecideFn = (body: unknown, request: unknown) => Promise<Record<string, unknown>>;

function makeController(shadowRunner?: ShadowRunnerService): {
  decide: DecideFn;
} {
  const repo = new InMemoryDecisionRepository();
  const cipher = new IdentityBasisCipher();
  const catalog = new InMemoryCatalogSource([PRODUCT]);
  const prisma = makePrisma();
  const controller = new (DecideController as unknown as new (
    ...args: unknown[]
  ) => InstanceType<typeof DecideController>)(repo, cipher, catalog, prisma, shadowRunner);
  return { decide: (b, r) => (controller as unknown as { decide: DecideFn }).decide(b, r) };
}

describe('DecideController × ShadowRunnerService (ADR-0047)', () => {
  it('serves a byte-identical response with the shadow runner absent vs present', async () => {
    const baseline = await makeController(undefined).decide(VALID_BODY, req);

    const repo = new InMemoryShadowRunRepository();
    const registry = new ChallengerConfigRegistry();
    registry.register(ENGINE_CONFIG_V2);
    const withShadow = await makeController(new ShadowRunnerService(repo, registry)).decide(
      VALID_BODY,
      req,
    );

    // Byte-identical modulo the per-decision random decisionId (each call is an
    // independent fresh decision, not a replay): the shadow path adds nothing to
    // and subtracts nothing from the served response.
    const stripId = (r: Record<string, unknown>): Record<string, unknown> => {
      const copy = { ...r };
      delete copy.decisionId;
      return copy;
    };
    expect(stripId(withShadow)).toEqual(stripId(baseline));
    expect(typeof withShadow.decisionId).toBe('string');
  });

  it('returns promptly and unaffected when the challenger run is SLOW', async () => {
    const registry = new ChallengerConfigRegistry();
    registry.register(ENGINE_CONFIG_V2);
    // A repository whose write hangs ~1s simulates a slow shadow persist.
    const slowRepo: { record: () => Promise<void> } = {
      record: () => new Promise((resolve) => setTimeout(resolve, 1_000)),
    };
    const runner = new ShadowRunnerService(slowRepo as never, registry);

    const start = Date.now();
    const result = await makeController(runner).decide(VALID_BODY, req);
    const elapsed = Date.now() - start;

    // The response did NOT wait on the 1s shadow persist (generous CI ceiling).
    expect(elapsed).toBeLessThan(500);
    expect(result.decisionId).toBeDefined();
    expect(result.disposition).toBe('OFFERS');
  });

  it('returns a valid response when the challenger THROWS (error isolated)', async () => {
    const repo = new InMemoryShadowRunRepository();
    repo.recordShouldThrow = new Error('shadow boom');
    const registry = new ChallengerConfigRegistry();
    registry.register(ENGINE_CONFIG_V2);
    const runner = new ShadowRunnerService(repo, registry);

    const result = await makeController(runner).decide(VALID_BODY, req);

    expect(result.decisionId).toBeDefined();
    expect(result.disposition).toBe('OFFERS');
    expect(result.replayed).toBe(false);
  });

  it('does not run the shadow on a REPLAYED decision (no fresh champion run)', async () => {
    const repo = new InMemoryShadowRunRepository();
    const registry = new ChallengerConfigRegistry();
    registry.register(ENGINE_CONFIG_V2);
    const runner = new ShadowRunnerService(repo, registry);
    const ctrl = makeController(runner);

    const first = await ctrl.decide(VALID_BODY, req);
    expect(first.replayed).toBe(false);

    const second = await ctrl.decide(VALID_BODY, req);
    expect(second.replayed).toBe(true);

    // Let any fire-and-forget microtasks settle, then assert exactly one shadow
    // row: the replay re-serves a stored decision and skips the shadow path.
    await new Promise((r) => setTimeout(r, 0));
    expect(repo.rows).toHaveLength(1);
  });
});
