import 'reflect-metadata';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { NotFoundException } from '@nestjs/common';
import { JwtAuthGuard } from '@eazepay/service-auth';
import type { SessionContext } from '@eazepay/service-auth';
import { BookingController } from '../src/booking.controller.js';

/**
 * Security tests for POST /v1/offers/select — C6 (IDOR) + C7 (idempotency).
 *
 * C6 — IDOR on hard-pull booking
 *   A JWT-authenticated user must not be able to trigger a hard credit pull
 *   on another consumer's application by supplying a foreign applicationId.
 *   The ownership check runs BEFORE bookSelectedOffer() is called.
 *
 * C7 — Idempotency-Key header
 *   A duplicate request with the same Idempotency-Key within 24 h must
 *   return the cached result without calling bookSelectedOffer() again.
 *   A request with no Idempotency-Key must log a warning.
 *
 * These tests mock PrismaClient and OrchestrationService at the class level
 * (no Nest DI bootstrap needed) so they stay fast and free of external deps.
 */

const OWNER_USER_ID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const OTHER_USER_ID = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const APPLICATION_ID = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
const OFFER_ID = 'dddddddd-dddd-dddd-dddd-dddddddddddd';

const VALID_BODY = {
  applicationId: APPLICATION_ID,
  offerId: OFFER_ID,
  consumerAuthorization: true,
};

/** Minimal fake PrismaClient — only the surface BookingController touches. */
function makePrisma(userId: string | null) {
  return {
    application: {
      findUnique: vi.fn().mockResolvedValue(
        userId === null
          ? null
          : {
              userId,
              merchantId: null,
              status: 'offers_presented',
            },
      ),
    },
  };
}

/** Build a request stub with the given authenticated user. */
function makeRequest(userId: string): { user: SessionContext } {
  return {
    user: {
      userId,
      sessionId: 'sess-1' as never,
    },
  };
}

/** Wires a BookingController with fakes — bypasses Nest DI. */
function makeController(prismaUserId: string | null) {
  const prisma = makePrisma(prismaUserId);
  const bookSelectedOffer = vi.fn().mockResolvedValue({
    outcome: 'booked',
    lenderReference: 'ref-123',
  });
  const orchestration = { bookSelectedOffer } as never;

  // Construct without Nest DI — constructor args in order: orchestration, prisma
  const controller = new (BookingController as never)(orchestration, prisma);
  return { controller, prisma, bookSelectedOffer };
}

// ── Guard metadata ────────────────────────────────────────────────────────────

describe('BookingController guard metadata', () => {
  it('binds JwtAuthGuard to the controller class', () => {
    const guards = Reflect.getMetadata('__guards__', BookingController) as unknown[] | undefined;
    expect(guards).toBeDefined();
    expect(guards).toContain(JwtAuthGuard);
  });

  it('does not opt out of auth via @Public()', () => {
    const classPublic = Reflect.getMetadata('is_public', BookingController);
    const handlerPublic = Reflect.getMetadata('is_public', BookingController.prototype.select);
    expect(classPublic).toBeUndefined();
    expect(handlerPublic).toBeUndefined();
  });
});

// ── C6: IDOR ownership ────────────────────────────────────────────────────────

describe('C6 — IDOR ownership check on POST /v1/offers/select', () => {
  it('allows booking when applicationId belongs to the authenticated user', async () => {
    const { controller, bookSelectedOffer } = makeController(OWNER_USER_ID);
    const request = makeRequest(OWNER_USER_ID);

    const result = await (controller as never).select(VALID_BODY, request, 'idem-happy-path');

    expect(bookSelectedOffer).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ status: 'booked', lenderReference: 'ref-123' });
  });

  it('returns 404 when the applicationId belongs to a different user (IDOR attempt)', async () => {
    const { controller, bookSelectedOffer } = makeController(OTHER_USER_ID);
    // Attacker is authenticated as OWNER_USER_ID but supplies OTHER user's applicationId
    const request = makeRequest(OWNER_USER_ID);

    await expect(
      (controller as never).select(VALID_BODY, request, 'idem-idor-attempt'),
    ).rejects.toThrow(NotFoundException);

    // bookSelectedOffer must NEVER be called — the hard pull must not fire
    expect(bookSelectedOffer).not.toHaveBeenCalled();
  });

  it('returns 404 when the application does not exist (not 403 — no existence leak)', async () => {
    const { controller, bookSelectedOffer } = makeController(null);
    const request = makeRequest(OWNER_USER_ID);

    await expect(
      (controller as never).select(VALID_BODY, request, 'idem-not-found'),
    ).rejects.toThrow(NotFoundException);

    expect(bookSelectedOffer).not.toHaveBeenCalled();
  });

  it('rejects when request.user is missing (unauthenticated edge case)', async () => {
    const { controller, bookSelectedOffer } = makeController(OWNER_USER_ID);
    // Guard would normally block this, but belt-and-suspenders at the handler level
    const request = {} as never;

    await expect((controller as never).select(VALID_BODY, request, 'idem-no-user')).rejects.toThrow(
      NotFoundException,
    );

    expect(bookSelectedOffer).not.toHaveBeenCalled();
  });
});

// ── C7: Idempotency ───────────────────────────────────────────────────────────

describe('C7 — Idempotency-Key on POST /v1/offers/select', () => {
  // Use a unique key per test so the module-level store does not bleed between tests
  let idemKey: string;

  beforeEach(() => {
    idemKey = `test-idem-key-${Math.random().toString(36).slice(2)}`;
  });

  it('returns the cached result on a duplicate request without calling bookSelectedOffer again', async () => {
    const { controller, bookSelectedOffer } = makeController(OWNER_USER_ID);
    const request = makeRequest(OWNER_USER_ID);

    // First call — executes and stores
    const first = await (controller as never).select(VALID_BODY, request, idemKey);
    expect(bookSelectedOffer).toHaveBeenCalledOnce();

    // Second call with the same key — must replay cached result
    const second = await (controller as never).select(VALID_BODY, request, idemKey);
    expect(bookSelectedOffer).toHaveBeenCalledOnce(); // still only once
    expect(second).toEqual(first);
  });

  it('calls bookSelectedOffer on each request when no Idempotency-Key is supplied', async () => {
    const { controller, bookSelectedOffer } = makeController(OWNER_USER_ID);
    const request = makeRequest(OWNER_USER_ID);

    await (controller as never).select(VALID_BODY, request, undefined);
    await (controller as never).select(VALID_BODY, request, undefined);

    expect(bookSelectedOffer).toHaveBeenCalledTimes(2);
  });

  it('logs a warning when no Idempotency-Key header is present', async () => {
    const { controller } = makeController(OWNER_USER_ID);
    const request = makeRequest(OWNER_USER_ID);

    // Spy on the private logger through the class prototype
    const warnSpy = vi
      .spyOn((controller as never)['logger'], 'warn')
      .mockImplementation(() => undefined);

    await (controller as never).select(VALID_BODY, request, undefined);

    expect(warnSpy).toHaveBeenCalledWith(
      expect.objectContaining({ applicationId: APPLICATION_ID }),
      'POST /v1/offers/select called without Idempotency-Key header',
    );
  });

  it('does not return stale cached results after 24 h TTL', async () => {
    const { controller, bookSelectedOffer } = makeController(OWNER_USER_ID);
    const request = makeRequest(OWNER_USER_ID);

    // First call stores with real TTL
    await (controller as never).select(VALID_BODY, request, idemKey);
    expect(bookSelectedOffer).toHaveBeenCalledOnce();

    // Simulate cache expiry by advancing time past 24 h
    const realNow = Date.now;
    vi.spyOn(Date, 'now').mockReturnValue(realNow() + 86_400_001);

    // Second call after expiry must hit bookSelectedOffer again
    await (controller as never).select(VALID_BODY, request, idemKey);
    expect(bookSelectedOffer).toHaveBeenCalledTimes(2);

    vi.restoreAllMocks();
  });

  it('uses distinct cache slots for different Idempotency-Keys', async () => {
    const { controller, bookSelectedOffer } = makeController(OWNER_USER_ID);
    const request = makeRequest(OWNER_USER_ID);
    const keyA = `${idemKey}-A`;
    const keyB = `${idemKey}-B`;

    await (controller as never).select(VALID_BODY, request, keyA);
    await (controller as never).select(VALID_BODY, request, keyB);

    expect(bookSelectedOffer).toHaveBeenCalledTimes(2);
  });
});
