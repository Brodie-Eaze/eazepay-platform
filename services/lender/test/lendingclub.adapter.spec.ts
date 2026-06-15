import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Logger } from '@nestjs/common';
import {
  LendingClubLenderAdapter,
  type LendingClubLead,
  type LendingClubLeadProvider,
} from '../src/adapters/lendingclub.adapter.js';
import type { LenderEvaluationContext } from '../src/lender.types.js';

const ctx: LenderEvaluationContext = {
  applicationId: '11111111-1111-1111-1111-111111111111',
  userId: '22222222-2222-2222-2222-222222222222',
  category: 'consolidation' as never,
  requestedAmountCents: 1_000_000n, // $10,000 — in-envelope ($2k–$50k)
  termMonths: 36, // in-envelope (24–60)
  residentState: 'NY',
  affordabilityPasses: true,
  riskScore: 660,
};

const lead: LendingClubLead = {
  leadFirstName: 'Jane',
  leadLastName: 'Doe',
  leadDateOfBirth: '1990-01-02',
  leadSsn: '000-00-0000',
  leadAddress: '1 Test St',
  leadCity: 'Albany',
  leadState: 'NY',
  leadZip: '12207',
  leadEmail: 'jane@example.com',
  leadPhone: '+15185550000',
  salaryAnnual: 62000,
};

const leadProvider: LendingClubLeadProvider = { resolveLead: async () => lead };

function jsonResponse(body: unknown, ok = true, status = 200): Response {
  return { ok, status, json: async () => body } as Response;
}

const APPROVED_FIXTURE = {
  decision: 'approved',
  offers: [
    {
      offerId: 'LC-1',
      approvedAmount: 10000,
      aprBps: 1999,
      comparisonAprBps: 2299,
      originationFee: 500,
      totalOfPayments: 13500,
      termMonths: 36,
      expiresAt: '2026-07-31T00:00:00.000Z',
    },
    {
      offerId: 'LC-2',
      approvedAmount: 10000,
      aprBps: 1699,
      comparisonAprBps: 1999,
      originationFee: 300,
      totalOfPayments: 12800,
      termMonths: 36,
      expiresAt: '2026-07-31T00:00:00.000Z',
    },
  ],
};

const DECLINED_FIXTURE = {
  decision: 'declined',
  declineReasons: ['CREDIT_BUREAU_THIN_FILE'],
  offers: [],
};

describe('LendingClubLenderAdapter', () => {
  const signal = new AbortController().signal;

  beforeEach(() => {
    process.env.LENDINGCLUB_BASE_URL = 'https://lendingclub.example/';
    process.env.LENDINGCLUB_API_KEY = 'test-key';
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.LENDINGCLUB_BASE_URL;
    delete process.env.LENDINGCLUB_API_KEY;
  });

  it('isEligible → eligible for an in-envelope context', async () => {
    const adapter = new LendingClubLenderAdapter(leadProvider);
    await expect(adapter.isEligible(ctx)).resolves.toEqual({ eligible: true });
  });

  it('isEligible → ineligible out of envelope', async () => {
    const adapter = new LendingClubLenderAdapter(leadProvider);
    // $1,000 < $2,000 floor.
    expect(await adapter.isEligible({ ...ctx, requestedAmountCents: 100_000n })).toEqual({
      eligible: false,
      reasonCodes: ['amount_above_max'],
    });
    // $60,000 > $50,000 ceiling.
    expect(await adapter.isEligible({ ...ctx, requestedAmountCents: 6_000_000n })).toEqual({
      eligible: false,
      reasonCodes: ['amount_above_max'],
    });
    // 72 months > 60 ceiling.
    expect(await adapter.isEligible({ ...ctx, termMonths: 72 })).toEqual({
      eligible: false,
      reasonCodes: ['term_out_of_range'],
    });
    expect(await adapter.isEligible({ ...ctx, affordabilityPasses: false })).toEqual({
      eligible: false,
      reasonCodes: ['affordability_fail'],
    });
  });

  it('approved-with-offers → approved with the consumer-best LenderQuote', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(jsonResponse(APPROVED_FIXTURE));
    const adapter = new LendingClubLenderAdapter(leadProvider);

    const result = await adapter.quote(ctx, { signal });

    expect(result.outcome).toBe('approved');
    if (result.outcome !== 'approved') throw new Error('unreachable');
    expect(result.quote.amountCents).toBe(1_000_000n);
    expect(result.quote.aprBps).toBe(1699); // cheaper offer 2 wins
    expect(result.quote.feesCents).toBe(30_000n); // $300
    expect(result.quote.totalRepayableCents).toBe(1_280_000n);
    expect(result.quote.lenderProductId).toBe('lendingclub_personal');
    expect(result.quote.lenderOfRecord).toBe('LendingClub Bank, N.A.');

    const [url] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://lendingclub.example/v1/prequalify');
  });

  it('declined fixture → declined with in-taxonomy reason codes', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(DECLINED_FIXTURE));
    const adapter = new LendingClubLenderAdapter(leadProvider);

    const result = await adapter.quote(ctx, { signal });
    expect(result.outcome).toBe('declined');
    if (result.outcome !== 'declined') throw new Error('unreachable');
    // "credit bureau" → risk_score_below_threshold.
    expect(result.reasonCodes).toEqual(['risk_score_below_threshold']);
  });

  it('missing API key → clean error (throws, no hardcoded key, no fetch)', async () => {
    delete process.env.LENDINGCLUB_API_KEY;
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const adapter = new LendingClubLenderAdapter(leadProvider);

    await expect(adapter.quote(ctx, { signal })).rejects.toThrow(
      'lendingclub_pending_api_credentials',
    );
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('lead provider not wired → clean error (no fetch, no PII fabricated)', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const adapter = new LendingClubLenderAdapter();

    await expect(adapter.quote(ctx, { signal })).rejects.toThrow(
      'lendingclub_lead_provider_not_wired',
    );
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('network failure → outcome error', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('ECONNRESET'));
    const adapter = new LendingClubLenderAdapter(leadProvider);

    const result = await adapter.quote(ctx, { signal });
    expect(result.outcome).toBe('error');
    if (result.outcome !== 'error') throw new Error('unreachable');
    expect(result.reasonCodes).toEqual(['adapter_exception']);
  });

  it('non-2xx response → outcome error', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse({}, false, 503));
    const adapter = new LendingClubLenderAdapter(leadProvider);

    const result = await adapter.quote(ctx, { signal });
    expect(result.outcome).toBe('error');
  });

  it('never logs PII — only de-identified fields reach the logger', async () => {
    const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const errorSpy = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('ECONNRESET'));
    const adapter = new LendingClubLenderAdapter(leadProvider);

    await adapter.quote(ctx, { signal });

    const allLogged = JSON.stringify([...warnSpy.mock.calls, ...errorSpy.mock.calls]);
    expect(allLogged).not.toContain('Jane');
    expect(allLogged).not.toContain('Doe');
    expect(allLogged).not.toContain('000-00-0000');
    expect(allLogged).not.toContain('jane@example.com');
    expect(allLogged).not.toContain('test-key');
    expect(allLogged).toContain(ctx.applicationId);
    expect(allLogged).toContain('lendingclub');
  });
});
