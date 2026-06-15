import { afterEach, describe, expect, it, vi } from 'vitest';
import { OrchestrationService } from '../src/orchestration.service.js';
import { DecisionService } from '../src/decision/decision.service.js';
import {
  InMemoryCatalogSource,
  InMemoryDecisionRepository,
  IdentityBasisCipher,
} from '../src/decision/engine/index.js';
import type {
  LenderBookingContext,
  LenderBookingResult,
  LenderEvaluationContext,
} from '@eazepay/service-lender';

/**
 * Offer-selection → hard-pull → booking loop (ADR-0034).
 *
 * Proves the new transition offers_presented → funded (or → declined on a
 * hard-pull denial, or restore → offers_presented on a system error) follows
 * the SAME disciplines as evaluate():
 *   • TOCTOU guard so a double-submit can never double-book.
 *   • Hard pull fires ONLY after explicit per-lender authorization.
 *   • An expired / foreign offer is a clean error, no pull, status restored.
 *   • A declined_on_hard_pull IS an adverse action → real AAN path + Reg B codes.
 *   • An error / not_supported is NOT an adverse action → restore, no AAN.
 *   • Booking is atomic (offer-selection + application writes in one txn).
 */

const APPLICATION_ID = '55555555-5555-5555-5555-555555555555';
const USER_ID = '66666666-6666-6666-6666-666666666666';
const OFFER_ID = '77777777-7777-7777-7777-777777777777';
const LENDER_PRODUCT_ID = '88888888-8888-8888-8888-888888888888';

interface AuditRow {
  action: string;
  targetId: string;
  after: Record<string, unknown> | null;
}

interface FakeOffer {
  id: string;
  lenderProductId: string;
  lenderOfRecord: string;
  amountCents: bigint;
  termMonths: number;
  aprBps: number;
  status: string;
  expiresAt: Date;
}

interface OfferSelectionRow {
  applicationId: string;
  offerId: string;
  merchantId: string | null;
  hardPullStatus: string;
  bookingStatus: string;
  lenderReference: string | null;
  failureReason: string | null;
  consumerAuthorizationAt: Date | null;
}

/**
 * A Prisma double covering the booking surface: application.findUnique (with
 * the offers include), the TOCTOU-guarded application.update, offerSelection
 * upsert, offer.update, auditOutbox.create, consumerProfile.findUnique, and a
 * $transaction that runs the callback against the same in-memory state.
 *
 * The TOCTOU guard is modelled faithfully: an application.update whose `where`
 * carries a `status` that no longer matches throws a P2025-shaped error, so a
 * concurrent double-submit loses the race exactly as in production.
 */
function makeFakePrisma(opts: { offer?: FakeOffer | null; initialStatus?: string }) {
  const audit: AuditRow[] = [];
  let appStatus = opts.initialStatus ?? 'offers_presented';
  let offerSelection: OfferSelectionRow | null = null;
  const offer: FakeOffer | null =
    opts.offer === undefined
      ? {
          id: OFFER_ID,
          lenderProductId: LENDER_PRODUCT_ID,
          lenderOfRecord: 'Test Bank, N.A.',
          amountCents: 1_200_000n,
          termMonths: 24,
          aprBps: 1199,
          status: 'presented',
          expiresAt: new Date(Date.now() + 60 * 60 * 1000),
        }
      : opts.offer;

  function notFound(): Error {
    return Object.assign(new Error('Record to update not found.'), { code: 'P2025' });
  }

  const applyUpdate = (args: {
    where: { id: string; status?: string };
    data: { status?: string };
  }) => {
    // TOCTOU: if the where-clause pins a status, it must match the live status.
    if (args.where.status !== undefined && args.where.status !== appStatus) {
      throw notFound();
    }
    if (args.data.status) appStatus = args.data.status;
    return Promise.resolve({});
  };

  const tx = {
    application: { update: applyUpdate },
    offer: {
      update: ({ where, data }: { where: { id: string }; data: { status?: string } }) => {
        if (offer && offer.id === where.id && data.status) offer.status = data.status;
        return Promise.resolve({});
      },
    },
    offerSelection: {
      upsert: ({
        create,
        update,
      }: {
        where: { applicationId: string };
        create: OfferSelectionRow;
        update: Partial<OfferSelectionRow>;
      }) => {
        offerSelection = offerSelection === null ? { ...create } : { ...offerSelection, ...update };
        return Promise.resolve(offerSelection);
      },
    },
    auditOutbox: {
      create: ({ data }: { data: AuditRow }) => {
        audit.push({ action: data.action, targetId: data.targetId, after: data.after ?? null });
        return Promise.resolve({});
      },
    },
  };

  const prisma = {
    application: {
      findUnique: () =>
        Promise.resolve({
          id: APPLICATION_ID,
          userId: USER_ID,
          status: appStatus,
          merchantId: null,
          category: 'medical',
          channel: 'partner',
          requestedAmountCents: 1_200_000n,
          termMonths: 24,
          riskScore: 690,
          offers: offer ? [offer] : [],
        }),
      update: applyUpdate,
    },
    consumerProfile: {
      findUnique: () => Promise.resolve({ residentState: 'TX' }),
    },
    offerSelection: tx.offerSelection,
    offer: tx.offer,
    auditOutbox: tx.auditOutbox,
    $transaction: async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx),
  };

  return {
    prisma,
    audit,
    getStatus: () => appStatus,
    getSelection: () => offerSelection,
    getOffer: () => offer,
  };
}

/** A registry returning a single candidate whose adapter.book() is configurable. */
function makeRegistry(book: (ctx: LenderBookingContext) => Promise<LenderBookingResult>) {
  const calls: LenderBookingContext[] = [];
  const adapter = {
    adapterKey: 'test_lender',
    isEligible: (_ctx: LenderEvaluationContext) => Promise.resolve({ eligible: true as const }),
    quote: () => Promise.resolve({ outcome: 'error' as const, reasonCodes: ['unused'] }),
    book: (ctx: LenderBookingContext) => {
      calls.push(ctx);
      return book(ctx);
    },
  };
  const registry = {
    listEnabled: () =>
      Promise.resolve([
        {
          adapter,
          lenderId: 'lender_test',
          lenderProductId: LENDER_PRODUCT_ID,
          lenderOfRecord: 'Test Bank, N.A.',
          priority: 10,
          tier: 'prime' as const,
          minAmountCents: 0n,
          maxAmountCents: 100_000_000n,
          minTermMonths: 1,
          maxTermMonths: 120,
          permittedStates: [],
        },
      ]),
  };
  return { registry, bookCalls: calls };
}

/** A registry with NO booking-capable candidate matching the offer. */
const emptyRegistry = { listEnabled: () => Promise.resolve([]) };

function makeService(
  prisma: ReturnType<typeof makeFakePrisma>['prisma'],
  registry: { listEnabled: (...a: never[]) => Promise<unknown[]> },
  notify?: { notify: (...a: never[]) => Promise<void> },
) {
  return new OrchestrationService(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    prisma as any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    registry as any,
    new DecisionService(),
    new InMemoryCatalogSource([]),
    new InMemoryDecisionRepository(),
    new IdentityBasisCipher(),
    undefined, // risk
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    notify as any, // notify
    undefined, // complianceDoc
    undefined, // webhooks
    undefined, // creditPull
  );
}

afterEach(() => vi.restoreAllMocks());

describe('bookSelectedOffer() — offer-selection → hard-pull → booking', () => {
  it('happy path: authorized + valid offer → lender books → application funded, selection booked, atomic', async () => {
    const { prisma, audit, getStatus, getSelection, getOffer } = makeFakePrisma({});
    const { registry, bookCalls } = makeRegistry(async () => ({
      outcome: 'booked',
      lenderReference: 'LOAN-XYZ-1',
    }));

    const result = await makeService(prisma, registry).bookSelectedOffer({
      applicationId: APPLICATION_ID,
      offerId: OFFER_ID,
      consumerAuthorization: true,
    });

    expect(result).toEqual({ outcome: 'booked', lenderReference: 'LOAN-XYZ-1' });
    expect(getStatus()).toBe('funded');

    const selection = getSelection();
    expect(selection?.bookingStatus).toBe('booked');
    expect(selection?.hardPullStatus).toBe('passed');
    expect(selection?.lenderReference).toBe('LOAN-XYZ-1');
    // Hard-pull authorization was captured.
    expect(selection?.consumerAuthorizationAt).toBeInstanceOf(Date);

    // Offer marked accepted; funded audit row written.
    expect(getOffer()?.status).toBe('accepted');
    expect(audit.some((a) => a.action === 'application.funded')).toBe(true);

    // The hard pull received the chosen offer's terms (consumer's CHOICE) and
    // the authorization timestamp — never PII.
    expect(bookCalls).toHaveLength(1);
    expect(bookCalls[0].offerId).toBe(OFFER_ID);
    expect(bookCalls[0].amountCents).toBe(1_200_000n);
    expect(bookCalls[0].termMonths).toBe(24);
    expect(bookCalls[0].consumerAuthorizationAt).toBeInstanceOf(Date);
    // No AAN on a successful booking.
    expect(audit.some((a) => a.action === 'compliance.adverse_action_notice.pending')).toBe(false);
  });

  it('double-submit: the second concurrent call loses the TOCTOU race and does NOT double-book', async () => {
    const { prisma, getStatus } = makeFakePrisma({});
    let bookCount = 0;
    const { registry } = makeRegistry(async () => {
      bookCount += 1;
      // Slow book so the second call reaches the TOCTOU guard while the first
      // is still in flight (status already moved to 'booking').
      await new Promise((r) => setTimeout(r, 10));
      return { outcome: 'booked', lenderReference: `LOAN-${bookCount}` };
    });
    const svc = makeService(prisma, registry);

    const [a, b] = await Promise.all([
      svc.bookSelectedOffer({
        applicationId: APPLICATION_ID,
        offerId: OFFER_ID,
        consumerAuthorization: true,
      }),
      svc.bookSelectedOffer({
        applicationId: APPLICATION_ID,
        offerId: OFFER_ID,
        consumerAuthorization: true,
      }),
    ]);

    const outcomes = [a.outcome, b.outcome].sort();
    // Exactly one books; the other loses the race (in_flight) — never two books.
    expect(outcomes).toEqual(['booked', 'in_flight']);
    expect(bookCount).toBe(1);
    expect(getStatus()).toBe('funded');
  });

  it('missing authorization → rejected before any pull (NO hard pull fired)', async () => {
    const { prisma, audit, getStatus } = makeFakePrisma({});
    let booked = false;
    const { registry } = makeRegistry(async () => {
      booked = true;
      return { outcome: 'booked', lenderReference: 'SHOULD-NOT-HAPPEN' };
    });

    const result = await makeService(prisma, registry).bookSelectedOffer({
      applicationId: APPLICATION_ID,
      offerId: OFFER_ID,
      consumerAuthorization: false,
    });

    expect(result).toEqual({ outcome: 'authorization_required' });
    expect(booked).toBe(false);
    // Status untouched — never moved out of offers_presented.
    expect(getStatus()).toBe('offers_presented');
    expect(audit).toHaveLength(0);
  });

  it('expired offer → clean error, no booking, status restored to offers_presented', async () => {
    const { prisma, getStatus } = makeFakePrisma({
      offer: {
        id: OFFER_ID,
        lenderProductId: LENDER_PRODUCT_ID,
        lenderOfRecord: 'Test Bank, N.A.',
        amountCents: 1_200_000n,
        termMonths: 24,
        aprBps: 1199,
        status: 'presented',
        expiresAt: new Date(Date.now() - 1000), // expired
      },
    });
    let booked = false;
    const { registry } = makeRegistry(async () => {
      booked = true;
      return { outcome: 'booked', lenderReference: 'NO' };
    });

    const result = await makeService(prisma, registry).bookSelectedOffer({
      applicationId: APPLICATION_ID,
      offerId: OFFER_ID,
      consumerAuthorization: true,
    });

    expect(result).toEqual({ outcome: 'offer_invalid', reason: 'offer_expired' });
    expect(booked).toBe(false);
    // Offer validity is checked BEFORE the TOCTOU transition, so status is
    // still offers_presented (never moved into booking).
    expect(getStatus()).toBe('offers_presented');
  });

  it('foreign offer (not on this application) → clean error, no booking', async () => {
    const { prisma, getStatus } = makeFakePrisma({ offer: null });
    let booked = false;
    const { registry } = makeRegistry(async () => {
      booked = true;
      return { outcome: 'booked', lenderReference: 'NO' };
    });

    const result = await makeService(prisma, registry).bookSelectedOffer({
      applicationId: APPLICATION_ID,
      offerId: OFFER_ID,
      consumerAuthorization: true,
    });

    expect(result).toEqual({ outcome: 'offer_invalid', reason: 'offer_not_found' });
    expect(booked).toBe(false);
    expect(getStatus()).toBe('offers_presented');
  });

  it('declined_on_hard_pull → routes through the AAN path with Reg B codes (atomic)', async () => {
    const { prisma, audit, getStatus, getSelection } = makeFakePrisma({});
    const { registry } = makeRegistry(async () => ({
      outcome: 'declined_on_hard_pull',
      reasonCodes: ['risk_score_below_threshold'],
    }));

    const result = await makeService(prisma, registry).bookSelectedOffer({
      applicationId: APPLICATION_ID,
      offerId: OFFER_ID,
      consumerAuthorization: true,
    });

    expect(result).toEqual({
      outcome: 'declined_on_hard_pull',
      reasonCodes: ['risk_score_below_threshold'],
    });
    expect(getStatus()).toBe('declined');

    // The AAN seam fired: the application.declined audit row AND the atomic
    // compliance.adverse_action_notice.pending marker (Reg B / §615(a)).
    const declinedRow = audit.find((a) => a.action === 'application.declined');
    expect(declinedRow?.after?.stage).toBe('hard_pull');
    expect(declinedRow?.after?.reasonCodes).toEqual(['risk_score_below_threshold']);
    const aanRow = audit.find((a) => a.action === 'compliance.adverse_action_notice.pending');
    expect(aanRow).toBeDefined();
    expect(aanRow?.after?.reasonCodes).toEqual(['risk_score_below_threshold']);

    // Selection recorded the hard-pull failure.
    const selection = getSelection();
    expect(selection?.hardPullStatus).toBe('failed');
    expect(selection?.bookingStatus).toBe('failed');
    expect(selection?.failureReason).toBe('declined_on_hard_pull');
    // NOT a NO_OFFER — this is a real adverse action.
    expect(audit.some((a) => a.action === 'application.no_offer')).toBe(false);
  });

  it('declined_on_hard_pull fires the adverse-action notify template', async () => {
    const { prisma } = makeFakePrisma({});
    const notifyCalls: Array<{ templateKey: string }> = [];
    const notify = {
      notify: (input: { templateKey: string }) => {
        notifyCalls.push(input);
        return Promise.resolve();
      },
    };
    const { registry } = makeRegistry(async () => ({
      outcome: 'declined_on_hard_pull',
      reasonCodes: ['affordability_fail'],
    }));

    await makeService(prisma, registry, notify).bookSelectedOffer({
      applicationId: APPLICATION_ID,
      offerId: OFFER_ID,
      consumerAuthorization: true,
    });

    expect(notifyCalls.some((c) => c.templateKey === 'application.declined')).toBe(true);
  });

  it('adapter error → status restored to offers_presented, NO AAN', async () => {
    const { prisma, audit, getStatus, getSelection } = makeFakePrisma({});
    const { registry } = makeRegistry(async () => ({
      outcome: 'error',
      reasonCodes: ['adapter_exception'],
    }));

    const result = await makeService(prisma, registry).bookSelectedOffer({
      applicationId: APPLICATION_ID,
      offerId: OFFER_ID,
      consumerAuthorization: true,
    });

    expect(result).toEqual({ outcome: 'error', retryable: true, reason: 'adapter_exception' });
    expect(getStatus()).toBe('offers_presented');
    // System error is NOT an adverse action — no AAN, no decline.
    expect(audit.some((a) => a.action === 'compliance.adverse_action_notice.pending')).toBe(false);
    expect(audit.some((a) => a.action === 'application.declined')).toBe(false);
    expect(audit.some((a) => a.action === 'application.booking_failed')).toBe(true);

    const selection = getSelection();
    expect(selection?.bookingStatus).toBe('failed');
    expect(selection?.failureReason).toBe('adapter_exception');
  });

  it('adapter not_supported → status restored, NO AAN, non-retryable', async () => {
    const { prisma, audit, getStatus } = makeFakePrisma({});
    const { registry } = makeRegistry(async () => ({ outcome: 'not_supported' }));

    const result = await makeService(prisma, registry).bookSelectedOffer({
      applicationId: APPLICATION_ID,
      offerId: OFFER_ID,
      consumerAuthorization: true,
    });

    expect(result).toEqual({ outcome: 'error', retryable: false, reason: 'not_supported' });
    expect(getStatus()).toBe('offers_presented');
    expect(audit.some((a) => a.action === 'compliance.adverse_action_notice.pending')).toBe(false);
    expect(audit.some((a) => a.action === 'application.declined')).toBe(false);
  });

  it('lender no longer resolvable → restore offers_presented, no AAN, no pull', async () => {
    const { prisma, audit, getStatus } = makeFakePrisma({});

    const result = await makeService(prisma, emptyRegistry).bookSelectedOffer({
      applicationId: APPLICATION_ID,
      offerId: OFFER_ID,
      consumerAuthorization: true,
    });

    expect(result).toEqual({
      outcome: 'error',
      retryable: true,
      reason: 'lender_not_resolvable',
    });
    expect(getStatus()).toBe('offers_presented');
    expect(audit.some((a) => a.action === 'compliance.adverse_action_notice.pending')).toBe(false);
  });

  it('application not in offers_presented → invalid_state, no pull', async () => {
    const { prisma, getStatus } = makeFakePrisma({ initialStatus: 'underwriting' });
    let booked = false;
    const { registry } = makeRegistry(async () => {
      booked = true;
      return { outcome: 'booked', lenderReference: 'NO' };
    });

    const result = await makeService(prisma, registry).bookSelectedOffer({
      applicationId: APPLICATION_ID,
      offerId: OFFER_ID,
      consumerAuthorization: true,
    });

    expect(result).toEqual({ outcome: 'invalid_state', status: 'underwriting' });
    expect(booked).toBe(false);
    expect(getStatus()).toBe('underwriting');
  });
});
