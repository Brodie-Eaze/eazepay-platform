import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Logger } from '@nestjs/common';
import {
  SoFiLenderAdapter,
  type SoFiLead,
  type SoFiLeadProvider,
} from '../src/adapters/sofi.adapter.js';
import type { LenderEvaluationContext } from '../src/lender.types.js';

const ctx: LenderEvaluationContext = {
  applicationId: '11111111-1111-1111-1111-111111111111',
  userId: '22222222-2222-2222-2222-222222222222',
  category: 'personal' as never,
  requestedAmountCents: 1_500_000n, // $15,000 — in-envelope ($5k–$100k)
  termMonths: 48, // in-envelope (24–84)
  residentState: 'CA',
  affordabilityPasses: true,
  riskScore: 730,
};

const lead: SoFiLead = {
  leadFirstName: 'Jane',
  leadLastName: 'Doe',
  leadDateOfBirth: '1990-01-02',
  leadSsn: '000-00-0000',
  leadAddress: '1 Test St',
  leadCity: 'San Jose',
  leadState: 'CA',
  leadZip: '95113',
  leadEmail: 'jane@example.com',
  leadPhone: '+14085550000',
  salaryAnnual: 110000,
};

const leadProvider: SoFiLeadProvider = { resolveLead: async () => lead };

function jsonResponse(body: unknown, ok = true, status = 200): Response {
  return { ok, status, json: async () => body } as Response;
}

const APPROVED_FIXTURE = {
  decision: 'approved',
  offers: [
    {
      offerId: 'SOFI-1',
      approvedAmount: 15000,
      aprBps: 1199,
      comparisonAprBps: 1199,
      originationFee: 0,
      totalOfPayments: 18000,
      termMonths: 48,
      expiresAt: '2026-07-31T00:00:00.000Z',
    },
    {
      offerId: 'SOFI-2',
      approvedAmount: 15000,
      aprBps: 899,
      comparisonAprBps: 899,
      originationFee: 0,
      totalOfPayments: 16800,
      termMonths: 48,
      expiresAt: '2026-07-31T00:00:00.000Z',
    },
  ],
};

const DECLINED_FIXTURE = {
  decision: 'declined',
  declineReasons: ['DTI_TOO_HIGH'],
  offers: [],
};

describe('SoFiLenderAdapter', () => {
  const signal = new AbortController().signal;

  beforeEach(() => {
    process.env.SOFI_BASE_URL = 'https://sofi.example/';
    process.env.SOFI_API_KEY = 'test-key';
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.SOFI_BASE_URL;
    delete process.env.SOFI_API_KEY;
  });

  it('isEligible → eligible for an in-envelope context', async () => {
    const adapter = new SoFiLenderAdapter(leadProvider);
    await expect(adapter.isEligible(ctx)).resolves.toEqual({ eligible: true });
  });

  it('isEligible → ineligible when amount out of envelope', async () => {
    const adapter = new SoFiLenderAdapter(leadProvider);
    const low = await adapter.isEligible({ ...ctx, requestedAmountCents: 100_000n }); // $1,000
    expect(low).toEqual({ eligible: false, reasonCodes: ['amount_above_max'] });
    const high = await adapter.isEligible({ ...ctx, requestedAmountCents: 20_000_000n }); // $200k
    expect(high).toEqual({ eligible: false, reasonCodes: ['amount_above_max'] });
  });

  it('isEligible → ineligible when term out of range', async () => {
    const adapter = new SoFiLenderAdapter(leadProvider);
    const result = await adapter.isEligible({ ...ctx, termMonths: 120 });
    expect(result).toEqual({ eligible: false, reasonCodes: ['term_out_of_range'] });
  });

  it('isEligible → ineligible when affordability fails', async () => {
    const adapter = new SoFiLenderAdapter(leadProvider);
    const result = await adapter.isEligible({ ...ctx, affordabilityPasses: false });
    expect(result).toEqual({ eligible: false, reasonCodes: ['affordability_fail'] });
  });

  it('approved-with-offers → approved with the consumer-best LenderQuote', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(jsonResponse(APPROVED_FIXTURE));
    const adapter = new SoFiLenderAdapter(leadProvider);

    const result = await adapter.quote(ctx, { signal });

    expect(result.outcome).toBe('approved');
    if (result.outcome !== 'approved') throw new Error('unreachable');
    expect(result.quote.amountCents).toBe(1_500_000n);
    expect(result.quote.aprBps).toBe(899); // cheaper offer 2 wins
    expect(result.quote.totalRepayableCents).toBe(1_680_000n);
    expect(result.quote.lenderProductId).toBe('sofi_personal');
    expect(result.quote.lenderOfRecord).toBe('SoFi Bank, N.A.');

    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://sofi.example/v1/prequalify');
    const headers = init.headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer test-key');
    expect(headers['Idempotency-Key']).toBe(ctx.applicationId);
  });

  it('declined fixture → declined with in-taxonomy reason codes', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(DECLINED_FIXTURE));
    const adapter = new SoFiLenderAdapter(leadProvider);

    const result = await adapter.quote(ctx, { signal });
    expect(result.outcome).toBe('declined');
    if (result.outcome !== 'declined') throw new Error('unreachable');
    // "DTI" → affordability_fail.
    expect(result.reasonCodes).toEqual(['affordability_fail']);
  });

  it('missing API key → clean error (throws, no hardcoded key, no fetch)', async () => {
    delete process.env.SOFI_API_KEY;
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const adapter = new SoFiLenderAdapter(leadProvider);

    await expect(adapter.quote(ctx, { signal })).rejects.toThrow('sofi_pending_api_credentials');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('lead provider not wired → clean error (no fetch, no PII fabricated)', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const adapter = new SoFiLenderAdapter();

    await expect(adapter.quote(ctx, { signal })).rejects.toThrow('sofi_lead_provider_not_wired');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('network failure → outcome error', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('ECONNRESET'));
    const adapter = new SoFiLenderAdapter(leadProvider);

    const result = await adapter.quote(ctx, { signal });
    expect(result.outcome).toBe('error');
    if (result.outcome !== 'error') throw new Error('unreachable');
    expect(result.reasonCodes).toEqual(['adapter_exception']);
  });

  it('non-2xx response → outcome error', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse({}, false, 503));
    const adapter = new SoFiLenderAdapter(leadProvider);

    const result = await adapter.quote(ctx, { signal });
    expect(result.outcome).toBe('error');
  });

  it('never logs PII — only de-identified fields reach the logger', async () => {
    const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const errorSpy = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('ECONNRESET'));
    const adapter = new SoFiLenderAdapter(leadProvider);

    await adapter.quote(ctx, { signal });

    const allLogged = JSON.stringify([...warnSpy.mock.calls, ...errorSpy.mock.calls]);
    expect(allLogged).not.toContain('Jane');
    expect(allLogged).not.toContain('Doe');
    expect(allLogged).not.toContain('000-00-0000');
    expect(allLogged).not.toContain('jane@example.com');
    expect(allLogged).not.toContain('test-key');
    expect(allLogged).toContain(ctx.applicationId);
    expect(allLogged).toContain('sofi');
  });
});
