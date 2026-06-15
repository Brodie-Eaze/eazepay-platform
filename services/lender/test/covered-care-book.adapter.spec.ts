import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CoveredCareLenderAdapter,
  type CoveredCareLead,
  type CoveredCareLeadProvider,
} from '../src/adapters/covered-care.adapter.js';
import type { LenderBookingContext } from '../src/lender.types.js';

/**
 * Covered Care book() — the hard-pull-and-book step (ADR-0034).
 *
 * Mirrors the quote() spec disciplines: env-gated (no hardcoded key, clean
 * fallback when unwired), AbortSignal honoured, PII resolved only behind the
 * vault lead provider and NEVER logged, and the FCRA-critical result mapping
 * (a hard-pull credit decline → declined_on_hard_pull; an operational failure
 * → error).
 */

const bookingCtx: LenderBookingContext = {
  applicationId: '11111111-1111-1111-1111-111111111111',
  userId: '22222222-2222-2222-2222-222222222222',
  offerId: '99999999-9999-9999-9999-999999999999',
  category: 'medical' as never,
  residentState: 'TX',
  amountCents: 1_200_000n, // $12,000
  termMonths: 24,
  aprBps: 999,
  lenderOfRecord: 'Covered Care, LLC',
  subjectRef: '22222222-2222-2222-2222-222222222222',
  consumerAuthorizationAt: new Date('2026-06-15T12:00:00.000Z'),
};

const lead: CoveredCareLead = {
  partnerGuid: '33333333-3333-3333-3333-333333333333',
  branchLocationGuid: '44444444-4444-4444-4444-444444444444',
  leadFirstName: 'Jane',
  leadLastName: 'Doe',
  leadDateOfBirth: '1990-01-02',
  leadSsn: '000-00-0000',
  leadAddress: '1 Test St',
  leadCity: 'Austin',
  leadState: 'TX',
  leadZip: '78701',
  leadEmail: 'jane@example.com',
  leadPhone: '+15125550000',
  salaryAnnual: 80000,
  procedures: [{ procedureName: 'Dental', procedureAmount: 12000, procedureDate: '2026-07-01' }],
  consents: {
    agreeToEsignConsent: true,
    agreeToPrivacyPolicy: true,
    agreeToCreditCheckAuthorization: true,
    agreeToServicingComms: true,
    agreeToBankPrivacyPolicy: true,
    agreeToPatriotAct: true,
    agreeDateTime: '2026-06-15T12:00:00.000Z',
  },
};

const leadProvider: CoveredCareLeadProvider = { resolveLead: async () => lead };

function jsonResponse(body: unknown, ok = true, status = 200): Response {
  return { ok, status, json: async () => body } as Response;
}

const BOOKED_FIXTURE = {
  coack: {
    loanAppNumber: 'LA-BOOKED-789',
    errstatus: {
      trackingGUID: bookingCtx.applicationId,
      errornum: null,
      errordescription: null,
      offers: { offer: [] },
    },
  },
};

const HARD_PULL_DECLINE_FIXTURE = {
  coack: {
    loanAppNumber: null,
    errstatus: {
      trackingGUID: bookingCtx.applicationId,
      errornum: '101',
      errordescription: 'Applicant credit score below program minimum',
      offers: { offer: [] },
    },
  },
};

describe('CoveredCareLenderAdapter.book()', () => {
  const signal = new AbortController().signal;

  beforeEach(() => {
    process.env.COVERED_CARE_BASE_URL = 'https://covered.example/';
    process.env.COVERED_CARE_SUBSCRIPTION_KEY = 'test-key';
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.COVERED_CARE_BASE_URL;
    delete process.env.COVERED_CARE_SUBSCRIPTION_KEY;
  });

  it('booked fixture → outcome booked with the lender reference + chosen terms', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(BOOKED_FIXTURE));
    const adapter = new CoveredCareLenderAdapter(leadProvider);

    const result = await adapter.book(bookingCtx, { signal });

    expect(result.outcome).toBe('booked');
    if (result.outcome !== 'booked') throw new Error('unreachable');
    expect(result.lenderReference).toBe('LA-BOOKED-789');
    expect(result.bookedAmountCents).toBe(1_200_000n);
    expect(result.bookedTermMonths).toBe(24);

    // Endpoint + auth header + the chosen offer terms + the hard-pull
    // authorization timestamp are in the request — never re-ranked.
    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://covered.example/Aggregator/book-loan');
    expect((init.headers as Record<string, string>)['Ocp-Apim-Subscription-Key']).toBe('test-key');
    const sent = JSON.parse(init.body as string);
    expect(sent.bookingInformation.trackingGUID).toBe(bookingCtx.applicationId);
    expect(sent.bookingInformation.selectedOfferRef).toBe(bookingCtx.offerId);
    expect(sent.bookingInformation.agreeToCreditCheckAuthorization).toBe(true);
    expect(sent.bookingInformation.creditCheckAuthorizedAt).toBe('2026-06-15T12:00:00.000Z');
    expect(sent.bookingInformation.loanRequest.requestedAmount).toBe(12000);
    expect(sent.bookingInformation.loanRequest.termMonths).toBe(24);
  });

  it('hard-pull decline (errornum set) → declined_on_hard_pull with in-taxonomy codes', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(HARD_PULL_DECLINE_FIXTURE));
    const adapter = new CoveredCareLenderAdapter(leadProvider);

    const result = await adapter.book(bookingCtx, { signal });

    expect(result.outcome).toBe('declined_on_hard_pull');
    if (result.outcome !== 'declined_on_hard_pull') throw new Error('unreachable');
    // "credit score below" → risk_score_below_threshold (a known raw code).
    expect(result.reasonCodes).toEqual(['risk_score_below_threshold']);
  });

  it('missing subscription key → clean error (no hardcoded key, no fetch)', async () => {
    delete process.env.COVERED_CARE_SUBSCRIPTION_KEY;
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const adapter = new CoveredCareLenderAdapter(leadProvider);

    const result = await adapter.book(bookingCtx, { signal });

    expect(result.outcome).toBe('error');
    if (result.outcome !== 'error') throw new Error('unreachable');
    expect(result.reasonCodes).toEqual(['adapter_pending_api_credentials']);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('lead provider not wired → clean error (no fetch, no PII fabricated)', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const adapter = new CoveredCareLenderAdapter(); // no provider

    const result = await adapter.book(bookingCtx, { signal });

    expect(result.outcome).toBe('error');
    if (result.outcome !== 'error') throw new Error('unreachable');
    expect(result.reasonCodes).toEqual(['lead_provider_not_wired']);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('lead lacks credit-check authorization → refuses the hard pull (no fetch)', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const noConsentProvider: CoveredCareLeadProvider = {
      resolveLead: async () => ({
        ...lead,
        consents: { ...lead.consents, agreeToCreditCheckAuthorization: false },
      }),
    };
    const adapter = new CoveredCareLenderAdapter(noConsentProvider);

    const result = await adapter.book(bookingCtx, { signal });

    expect(result.outcome).toBe('error');
    if (result.outcome !== 'error') throw new Error('unreachable');
    expect(result.reasonCodes).toEqual(['hard_pull_authorization_missing']);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('AbortSignal is honoured — the abort propagates to fetch', async () => {
    const controller = new AbortController();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((_url, init) => {
      // Mirror fetch semantics: reject when the passed signal is aborted.
      return new Promise((_resolve, reject) => {
        const sig = (init as RequestInit).signal;
        if (sig?.aborted) {
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
          return;
        }
        sig?.addEventListener('abort', () =>
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' })),
        );
      });
    });
    const adapter = new CoveredCareLenderAdapter(leadProvider);

    const p = adapter.book(bookingCtx, { signal: controller.signal });
    controller.abort();
    const result = await p;

    // The adapter passed our signal straight to fetch, and the resulting abort
    // mapped to an operational error (not a credit decline).
    expect((fetchSpy.mock.calls[0][1] as RequestInit).signal).toBe(controller.signal);
    expect(result.outcome).toBe('error');
    if (result.outcome !== 'error') throw new Error('unreachable');
    expect(result.reasonCodes).toEqual(['adapter_exception']);
  });

  it('network failure → outcome error (operational, not a credit decline)', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('ECONNRESET'));
    const adapter = new CoveredCareLenderAdapter(leadProvider);

    const result = await adapter.book(bookingCtx, { signal });
    expect(result.outcome).toBe('error');
    if (result.outcome !== 'error') throw new Error('unreachable');
    expect(result.reasonCodes).toEqual(['adapter_exception']);
  });

  it('non-2xx response → outcome error', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse({}, false, 503));
    const adapter = new CoveredCareLenderAdapter(leadProvider);

    const result = await adapter.book(bookingCtx, { signal });
    expect(result.outcome).toBe('error');
  });

  it('booked-without-loanAppNumber → error (never fabricate a reference)', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse({ coack: { loanAppNumber: null, errstatus: { errornum: null } } }),
    );
    const adapter = new CoveredCareLenderAdapter(leadProvider);

    const result = await adapter.book(bookingCtx, { signal });
    expect(result.outcome).toBe('error');
  });

  it('never logs PII — applicant fields never reach the logger across success, decline, and error paths', async () => {
    const logged: unknown[] = [];
    const adapter = new CoveredCareLenderAdapter(leadProvider);
    // Spy the instance logger and record every argument (message + structured
    // object) passed at any level.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const logger = (adapter as any).logger;
    for (const level of ['log', 'warn', 'error', 'debug', 'verbose'] as const) {
      vi.spyOn(logger, level).mockImplementation((...args: unknown[]) => {
        logged.push(...args);
      });
    }

    // Exercise booked (logs), hard-pull decline (logs errornum), and a network
    // error (logs err) — every branch that emits a log line.
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    fetchSpy.mockResolvedValueOnce(jsonResponse(BOOKED_FIXTURE));
    await adapter.book(bookingCtx, { signal });
    fetchSpy.mockResolvedValueOnce(jsonResponse(HARD_PULL_DECLINE_FIXTURE));
    await adapter.book(bookingCtx, { signal });
    fetchSpy.mockRejectedValueOnce(new Error('ECONNRESET'));
    await adapter.book(bookingCtx, { signal });

    const haystack = JSON.stringify(logged);
    // No PII tokens from the lead leak into ANY log line.
    expect(haystack).not.toContain('000-00-0000'); // SSN
    expect(haystack).not.toContain('Jane');
    expect(haystack).not.toContain('jane@example.com');
    expect(haystack).not.toContain('1 Test St');
    expect(haystack).not.toContain('+15125550000');
    // Sanity: the logger WAS exercised (so the assertion above is meaningful).
    expect(logged.length).toBeGreaterThan(0);
  });
});
