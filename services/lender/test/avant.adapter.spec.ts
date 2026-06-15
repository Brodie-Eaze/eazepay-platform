import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Logger } from '@nestjs/common';
import {
  AvantLenderAdapter,
  type AvantLead,
  type AvantLeadProvider,
} from '../src/adapters/avant.adapter.js';
import type { LenderEvaluationContext } from '../src/lender.types.js';

const ctx: LenderEvaluationContext = {
  applicationId: '11111111-1111-1111-1111-111111111111',
  userId: '22222222-2222-2222-2222-222222222222',
  category: 'personal' as never,
  requestedAmountCents: 500_000n, // $5,000 — in-envelope ($2k–$50k)
  termMonths: 48, // in-envelope (24–60)
  residentState: 'IL',
  affordabilityPasses: true,
  riskScore: 640,
};

const lead: AvantLead = {
  leadFirstName: 'Jane',
  leadLastName: 'Doe',
  leadDateOfBirth: '1990-01-02',
  leadSsn: '000-00-0000',
  leadAddress: '1 Test St',
  leadCity: 'Chicago',
  leadState: 'IL',
  leadZip: '60601',
  leadEmail: 'jane@example.com',
  leadPhone: '+13125550000',
  salaryAnnual: 55000,
};

const leadProvider: AvantLeadProvider = { resolveLead: async () => lead };

function jsonResponse(body: unknown, ok = true, status = 200): Response {
  return { ok, status, json: async () => body } as Response;
}

const APPROVED_FIXTURE = {
  decision: 'approved',
  offers: [
    {
      offerId: 'AV-1',
      approvedAmount: 5000,
      aprBps: 2999,
      comparisonAprBps: 3499,
      originationFee: 225,
      totalOfPayments: 7800,
      termMonths: 48,
      expiresAt: '2026-07-31T00:00:00.000Z',
    },
    {
      offerId: 'AV-2',
      approvedAmount: 5000,
      aprBps: 2499,
      comparisonAprBps: 2999,
      originationFee: 150,
      totalOfPayments: 7200,
      termMonths: 48,
      expiresAt: '2026-07-31T00:00:00.000Z',
    },
  ],
};

const DECLINED_FIXTURE = {
  decision: 'declined',
  declineReasons: ['INSUFFICIENT_INCOME'],
  offers: [],
};

describe('AvantLenderAdapter', () => {
  const signal = new AbortController().signal;

  beforeEach(() => {
    process.env.AVANT_BASE_URL = 'https://avant.example/';
    process.env.AVANT_API_KEY = 'test-key';
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.AVANT_BASE_URL;
    delete process.env.AVANT_API_KEY;
  });

  it('isEligible → eligible for an in-envelope context', async () => {
    const adapter = new AvantLenderAdapter(leadProvider);
    await expect(adapter.isEligible(ctx)).resolves.toEqual({ eligible: true });
  });

  it('isEligible → ineligible out of envelope / affordability fail', async () => {
    const adapter = new AvantLenderAdapter(leadProvider);
    expect(await adapter.isEligible({ ...ctx, requestedAmountCents: 100_000n })).toEqual({
      eligible: false,
      reasonCodes: ['amount_above_max'],
    });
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
    const adapter = new AvantLenderAdapter(leadProvider);

    const result = await adapter.quote(ctx, { signal });

    expect(result.outcome).toBe('approved');
    if (result.outcome !== 'approved') throw new Error('unreachable');
    expect(result.quote.amountCents).toBe(500_000n);
    expect(result.quote.aprBps).toBe(2499); // cheaper offer 2 wins
    expect(result.quote.feesCents).toBe(15_000n); // $150
    expect(result.quote.totalRepayableCents).toBe(720_000n);
    expect(result.quote.lenderProductId).toBe('avant_personal');
    expect(result.quote.lenderOfRecord).toBe('WebBank (Avant)');

    const [url] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://avant.example/v1/prequalify');
  });

  it('declined fixture → declined with in-taxonomy reason codes', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(DECLINED_FIXTURE));
    const adapter = new AvantLenderAdapter(leadProvider);

    const result = await adapter.quote(ctx, { signal });
    expect(result.outcome).toBe('declined');
    if (result.outcome !== 'declined') throw new Error('unreachable');
    // "income" → affordability_fail.
    expect(result.reasonCodes).toEqual(['affordability_fail']);
  });

  it('missing API key → clean error (throws, no hardcoded key, no fetch)', async () => {
    delete process.env.AVANT_API_KEY;
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const adapter = new AvantLenderAdapter(leadProvider);

    await expect(adapter.quote(ctx, { signal })).rejects.toThrow('avant_pending_api_credentials');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('lead provider not wired → clean error (no fetch, no PII fabricated)', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const adapter = new AvantLenderAdapter();

    await expect(adapter.quote(ctx, { signal })).rejects.toThrow('avant_lead_provider_not_wired');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('network failure → outcome error', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('ECONNRESET'));
    const adapter = new AvantLenderAdapter(leadProvider);

    const result = await adapter.quote(ctx, { signal });
    expect(result.outcome).toBe('error');
    if (result.outcome !== 'error') throw new Error('unreachable');
    expect(result.reasonCodes).toEqual(['adapter_exception']);
  });

  it('non-2xx response → outcome error', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse({}, false, 503));
    const adapter = new AvantLenderAdapter(leadProvider);

    const result = await adapter.quote(ctx, { signal });
    expect(result.outcome).toBe('error');
  });

  it('never logs PII — only de-identified fields reach the logger', async () => {
    const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const errorSpy = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('ECONNRESET'));
    const adapter = new AvantLenderAdapter(leadProvider);

    await adapter.quote(ctx, { signal });

    const allLogged = JSON.stringify([...warnSpy.mock.calls, ...errorSpy.mock.calls]);
    expect(allLogged).not.toContain('Jane');
    expect(allLogged).not.toContain('Doe');
    expect(allLogged).not.toContain('000-00-0000');
    expect(allLogged).not.toContain('jane@example.com');
    expect(allLogged).not.toContain('test-key');
    expect(allLogged).toContain(ctx.applicationId);
    expect(allLogged).toContain('avant');
  });
});
