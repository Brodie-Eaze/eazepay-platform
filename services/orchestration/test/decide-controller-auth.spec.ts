import 'reflect-metadata';
import { describe, expect, it, vi } from 'vitest';
import { NotFoundException } from '@nestjs/common';
import { JwtAuthGuard } from '@eazepay/service-auth';
import type { SessionContext } from '@eazepay/service-auth';
import { DecideController } from '../src/decide.controller.js';
import {
  IdentityBasisCipher,
  InMemoryCatalogSource,
  InMemoryDecisionRepository,
  decideRequestSchema,
  deriveIdempotencyKey,
  type CatalogProductFingerprint,
  type DecideRequestWire,
} from '../src/decision/engine/index.js';

/**
 * P0 #5 (DECISION-ENGINE-GAP-AUDIT §7): /v1/decide consumes and persists
 * consumer financial PII and must not be reachable unauthenticated.
 *
 * These specs assert the platform's standard bearer guard (`JwtAuthGuard`)
 * is bound to the controller via `@UseGuards`, so any request without a
 * valid session is rejected by the guard before the handler runs. We assert
 * on the Nest guard metadata rather than booting the full app because the
 * engine package is a standalone, DB-free unit (ADR-0027) — wiring
 * TokenService + Prisma here would pull the whole auth stack into a pure
 * unit suite. The guard's own rejection behaviour (missing_bearer /
 * invalid_token / session_revoked) is covered in service-auth's suite.
 *
 * `@UseGuards` stores its guards under the framework `__guards__` metadata
 * key on the controller class; this is the same key Nest reads at request
 * time to build the guard chain.
 */
const GUARDS_METADATA_KEY = '__guards__';

describe('DecideController auth guard', () => {
  it('binds JwtAuthGuard to the controller', () => {
    const guards = Reflect.getMetadata(GUARDS_METADATA_KEY, DecideController) as
      | unknown[]
      | undefined;

    expect(guards).toBeDefined();
    expect(guards).toContain(JwtAuthGuard);
  });

  it('does not opt the controller out of auth via @Public()', () => {
    // @Public() sets `is_public` metadata that JwtAuthGuard honours to skip
    // auth. The PII path must never carry it — assert it is absent at both
    // the class and the handler level.
    const classPublic = Reflect.getMetadata('is_public', DecideController);
    const handlerPublic = Reflect.getMetadata('is_public', DecideController.prototype.decide);

    expect(classPublic).toBeUndefined();
    expect(handlerPublic).toBeUndefined();
  });
});

// ── F-001: IDOR ownership check on POST /v1/decide ──────────────────────────
//
// The handler durably persists a credit decision + encrypted §615(a) basis
// against the body's applicationId. A JWT-authenticated user must not be able
// to run/persist (or replay-read) a decision on another consumer's application
// by supplying a foreign applicationId. The ownership check runs BEFORE the
// catalog is loaded, the engine runs, or anything is written.

const OWNER_USER_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_USER_ID = '22222222-2222-4222-8222-222222222222';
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
/** The controller derives the idempotency key from the PARSED (numeric) request. */
const PARSED_BODY = decideRequestSchema.parse(VALID_BODY);

/** A single enabled product so the OFFERS path runs end-to-end. */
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

/** Fake PrismaClient exposing only application.findUnique, like the handler uses. */
function makePrisma(row: { userId: string; merchantId: string | null } | null) {
  return {
    application: {
      findUnique: vi.fn().mockResolvedValue(row),
    },
  };
}

function makeRequest(
  userId: string | undefined,
  merchantId: string | null = null,
): {
  user?: SessionContext;
} {
  if (userId === undefined) return {};
  return { user: { userId, sessionId: 'sess-1', merchantId } as SessionContext };
}

function makeController(prismaRow: { userId: string; merchantId: string | null } | null): {
  controller: InstanceType<typeof DecideController>;
  prisma: ReturnType<typeof makePrisma>;
  repo: InMemoryDecisionRepository;
} {
  const repo = new InMemoryDecisionRepository();
  const cipher = new IdentityBasisCipher();
  const catalog = new InMemoryCatalogSource([PRODUCT]);
  const prisma = makePrisma(prismaRow);
  // Constructor arg order: repository, cipher, catalog, prisma
  const controller = new (DecideController as unknown as new (
    ...args: unknown[]
  ) => InstanceType<typeof DecideController>)(repo, cipher, catalog, prisma);
  return { controller, prisma, repo };
}

describe('F-001 — IDOR ownership check on POST /v1/decide', () => {
  it('runs + persists when the application belongs to the authenticated user', async () => {
    const { controller, repo } = makeController({ userId: OWNER_USER_ID, merchantId: MERCHANT_ID });
    const req = makeRequest(OWNER_USER_ID, MERCHANT_ID);

    const result = await (
      controller as unknown as {
        decide: (body: unknown, req: unknown) => Promise<{ decisionId: string; replayed: boolean }>;
      }
    ).decide(VALID_BODY, req);

    expect(result.decisionId).toBeDefined();
    expect(result.replayed).toBe(false);
    expect(repo.size).toBe(1);
  });

  it('returns 404 when the applicationId belongs to a different user (IDOR attempt) and writes nothing', async () => {
    const { controller, repo } = makeController({ userId: OTHER_USER_ID, merchantId: MERCHANT_ID });
    // Attacker authenticated as OWNER but supplies a foreign application.
    const req = makeRequest(OWNER_USER_ID, null);

    await expect(
      (
        controller as unknown as {
          decide: (
            body: unknown,
            req: unknown,
          ) => Promise<{ decisionId: string; replayed: boolean }>;
        }
      ).decide(VALID_BODY, req),
    ).rejects.toThrow(NotFoundException);

    // No decision row was written — the forged-compliance-record vector is closed.
    expect(repo.size).toBe(0);
  });

  it('returns 404 (not 403, no existence leak) when the application does not exist', async () => {
    const { controller, repo } = makeController(null);
    const req = makeRequest(OWNER_USER_ID, null);

    await expect(
      (
        controller as unknown as {
          decide: (
            body: unknown,
            req: unknown,
          ) => Promise<{ decisionId: string; replayed: boolean }>;
        }
      ).decide(VALID_BODY, req),
    ).rejects.toThrow(NotFoundException);
    expect(repo.size).toBe(0);
  });

  it('rejects with 404 when request.user is missing (belt-and-suspenders past the guard)', async () => {
    const { controller, repo } = makeController({ userId: OWNER_USER_ID, merchantId: null });
    const req = makeRequest(undefined);

    await expect(
      (
        controller as unknown as {
          decide: (
            body: unknown,
            req: unknown,
          ) => Promise<{ decisionId: string; replayed: boolean }>;
        }
      ).decide(VALID_BODY, req),
    ).rejects.toThrow(NotFoundException);
    expect(repo.size).toBe(0);
  });

  it('F-002: a merchant-B token cannot decide on a merchant-A application (tenant cross-check)', async () => {
    // The user owns the application (userId matches) but the session is scoped
    // to a DIFFERENT merchant — the tenant cross-check must still 404.
    const { controller, repo } = makeController({
      userId: OWNER_USER_ID,
      merchantId: MERCHANT_ID,
    });
    const foreignMerchant = '55555555-5555-4555-8555-555555555555';
    const req = makeRequest(OWNER_USER_ID, foreignMerchant);

    await expect(
      (
        controller as unknown as {
          decide: (
            body: unknown,
            req: unknown,
          ) => Promise<{ decisionId: string; replayed: boolean }>;
        }
      ).decide(VALID_BODY, req),
    ).rejects.toThrow(NotFoundException);
    expect(repo.size).toBe(0);
  });

  it("F-001+F-002: persists under the owning application's real merchantId (was hardcoded null)", async () => {
    const { controller, repo } = makeController({ userId: OWNER_USER_ID, merchantId: MERCHANT_ID });
    const req = makeRequest(OWNER_USER_ID, MERCHANT_ID);

    await (
      controller as unknown as {
        decide: (body: unknown, req: unknown) => Promise<{ decisionId: string; replayed: boolean }>;
      }
    ).decide(VALID_BODY, req);

    // The durable record carries the real tenant, and F-003's idempotency key
    // is merchant-bound (merchant:<mid>:<appId>:<hash>).
    const { idempotencyKey } = deriveIdempotencyKey(PARSED_BODY, MERCHANT_ID);
    expect(idempotencyKey.startsWith(`merchant:${MERCHANT_ID}:`)).toBe(true);
    const stored = await repo.findByIdempotencyKey(idempotencyKey);
    expect(stored).not.toBeNull();
    const record = repo.getRecord(stored!.decisionId);
    expect(record?.merchantId).toBe(MERCHANT_ID);
  });
});
