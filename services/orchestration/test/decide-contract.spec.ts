import 'reflect-metadata';
import { describe, expect, it, vi } from 'vitest';
import { ProblemError } from '@eazepay/shared-utils';
import {
  DECIDE_API_VERSION,
  DECIDE_PROBLEM_CODES,
  DECIDE_ROUTE,
  DecideController,
} from '../src/decide.controller.js';
import {
  IdentityBasisCipher,
  InMemoryCatalogSource,
  InMemoryDecisionRepository,
  type CatalogProductFingerprint,
  type CatalogSourcePort,
  type DecideRequestWire,
} from '../src/decision/engine/index.js';
import type { SessionContext } from '@eazepay/service-auth';

/**
 * ADR-0041 (GAP-2) — `/v1/decide` wire-contract test.
 *
 * Fails on response-shape drift: it pins (a) the version segment contract,
 * (b) the RFC-7807 problem+json envelope + stable `code`s the controller throws
 * for each failure mode, and (c) the success-response key set. A partner reads
 * these; any rename/recoding/restatus is a breaking change and must redden here.
 *
 * Driven directly against the controller (DB-free, like decide-controller-auth)
 * — the global ProblemExceptionFilter serialises a ProblemError to
 * application/problem+json downstream; here we assert the ProblemError the
 * controller PRODUCES carries the contract shape.
 */

const OWNER_USER_ID = '11111111-1111-4111-8111-111111111111';
const APPLICATION_ID = '33333333-3333-4333-8333-333333333333';
const MERCHANT_ID = '44444444-4444-4444-8444-444444444444';

// Wire body: money fields are string-of-integer cents (ADR-0044).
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

function makePrisma(row: { userId: string; merchantId: string | null } | null) {
  return { application: { findUnique: vi.fn().mockResolvedValue(row) } };
}

function makeRequest(userId: string, merchantId: string | null = null): { user?: SessionContext } {
  return { user: { userId, sessionId: 'sess-1', merchantId } as SessionContext };
}

type DecideFn = (body: unknown, req: unknown) => Promise<unknown>;

function build(opts: {
  repo?: InMemoryDecisionRepository;
  catalog?: CatalogSourcePort;
  prismaRow?: { userId: string; merchantId: string | null } | null;
}): { decide: DecideFn } {
  const repo = opts.repo ?? new InMemoryDecisionRepository();
  const cipher = new IdentityBasisCipher();
  const catalog = opts.catalog ?? new InMemoryCatalogSource([PRODUCT]);
  const prisma = makePrisma(
    opts.prismaRow === undefined
      ? { userId: OWNER_USER_ID, merchantId: MERCHANT_ID }
      : opts.prismaRow,
  );
  const controller = new (DecideController as unknown as new (
    ...args: unknown[]
  ) => InstanceType<typeof DecideController>)(repo, cipher, catalog, prisma);
  return { decide: (controller as unknown as { decide: DecideFn }).decide.bind(controller) };
}

/** Narrow an unknown thrown value to a ProblemError, asserting on the way. */
function asProblem(err: unknown): ProblemError {
  expect(err).toBeInstanceOf(ProblemError);
  return err as ProblemError;
}

describe('ADR-0041 GAP-2 — version contract is owned by the route, not the bootstrap', () => {
  it('pins the version + route constants (drift = breaking change)', () => {
    expect(DECIDE_API_VERSION).toBe('v1');
    expect(DECIDE_ROUTE).toBe('decide');
    // The full public route a partner depends on.
    expect(`/${DECIDE_API_VERSION}/${DECIDE_ROUTE}`).toBe('/v1/decide');
  });

  it('pins the stable problem-code taxonomy (codes are wire contract)', () => {
    expect(DECIDE_PROBLEM_CODES).toEqual({
      requestInvalid: 'decide_request_invalid',
      catalogUnavailable: 'catalog_unavailable',
      persistFailed: 'decision_persist_failed',
    });
  });
});

describe('ADR-0041 GAP-2 — RFC-7807 problem+json on every failure mode', () => {
  it('invalid body → 422 problem with code decide_request_invalid + RFC-7807 errors[]', async () => {
    const { decide } = build({});
    let thrown: unknown;
    try {
      await decide({ applicationId: 'not-a-uuid' }, makeRequest(OWNER_USER_ID, MERCHANT_ID));
    } catch (e) {
      thrown = e;
    }
    const p = asProblem(thrown).problem;
    expect(p.status).toBe(422);
    expect(p.code).toBe('decide_request_invalid');
    expect(p.type).toBe('about:blank');
    expect(typeof p.title).toBe('string');
    expect(Array.isArray(p.errors)).toBe(true);
    // RFC-7807 field-error shape per ADR-0014: { path, message, code? }.
    const first = p.errors![0];
    expect(typeof first.path).toBe('string');
    expect(typeof first.message).toBe('string');
    // PII-safe: no submitted VALUE is echoed — only the field path.
    const serialised = JSON.stringify(p);
    expect(serialised).not.toContain('not-a-uuid');
  });

  it('catalog load failure → 503 problem with code catalog_unavailable', async () => {
    const failingCatalog: CatalogSourcePort = {
      listEnabled: () => Promise.reject(new Error('db down')),
    };
    const { decide } = build({ catalog: failingCatalog });
    let thrown: unknown;
    try {
      await decide(VALID_BODY, makeRequest(OWNER_USER_ID, MERCHANT_ID));
    } catch (e) {
      thrown = e;
    }
    const p = asProblem(thrown).problem;
    expect(p.status).toBe(503);
    expect(p.code).toBe('catalog_unavailable');
    expect(p.type).toBe('about:blank');
    // Internal error text must not leak to the caller.
    expect(JSON.stringify(p)).not.toContain('db down');
  });

  it('persist failure → 500 problem with code decision_persist_failed, nothing leaked', async () => {
    const repo = new InMemoryDecisionRepository();
    repo.persistShouldThrow = new Error('constraint violation xyz');
    const { decide } = build({ repo });
    let thrown: unknown;
    try {
      await decide(VALID_BODY, makeRequest(OWNER_USER_ID, MERCHANT_ID));
    } catch (e) {
      thrown = e;
    }
    const p = asProblem(thrown).problem;
    expect(p.status).toBe(500);
    expect(p.code).toBe('decision_persist_failed');
    expect(JSON.stringify(p)).not.toContain('constraint violation xyz');
  });
});

describe('ADR-0041 GAP-2 — success response envelope is pinned', () => {
  it('returns exactly the documented keys (drift = breaking change)', async () => {
    const { decide } = build({});
    const result = (await decide(VALID_BODY, makeRequest(OWNER_USER_ID, MERCHANT_ID))) as Record<
      string,
      unknown
    >;
    expect(Object.keys(result).sort()).toEqual(
      ['decisionId', 'disposition', 'idempotencyKey', 'rankedLenders', 'replayed'].sort(),
    );
    expect(typeof result.decisionId).toBe('string');
    expect(typeof result.idempotencyKey).toBe('string');
    expect(typeof result.disposition).toBe('string');
    expect(typeof result.replayed).toBe('boolean');
    expect(Array.isArray(result.rankedLenders)).toBe(true);
  });

  it('serialises included-lender estimatedMaxCents as string-of-integer cents (ADR-0044)', async () => {
    const { decide } = build({});
    const result = (await decide(VALID_BODY, makeRequest(OWNER_USER_ID, MERCHANT_ID))) as {
      rankedLenders: Array<Record<string, unknown>>;
    };
    const included = result.rankedLenders.filter((r) => r.included === true);
    expect(included.length).toBeGreaterThan(0);
    for (const lender of included) {
      // Wire money is a string of an integer (never a JSON number).
      expect(typeof lender.estimatedMaxCents).toBe('string');
      expect(lender.estimatedMaxCents as string).toMatch(/^-?\d+$/);
    }
    // The requested $10,000 (1_000_000 cents) is within the product max → echoed.
    expect(included[0].estimatedMaxCents).toBe('1000000');
  });
});
