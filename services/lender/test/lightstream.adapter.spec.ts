import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Logger } from '@nestjs/common';
import {
  LightStreamLenderAdapter,
  type LightStreamLead,
  type LightStreamLeadProvider,
} from '../src/adapters/lightstream.adapter.js';
import type { LenderEvaluationContext } from '../src/lender.types.js';

const ctx: LenderEvaluationContext = {
  applicationId: '11111111-1111-1111-1111-111111111111',
  userId: '22222222-2222-2222-2222-222222222222',
  category: 'personal' as never,
  requestedAmountCents: 1_200_000n, // $12,000 — in-envelope ($5k–$100k)
  termMonths: 36, // in-envelope (24–84)
  residentState: 'TX',
  affordabilityPasses: true,
  riskScore: 720,
};

const lead: LightStreamLead = {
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
  salaryAnnual: 90000,
};

const leadProvider: LightStreamLeadProvider = { resolveLead: async () => lead };

function jsonResponse(body: unknown, ok = true, status = 200): Response {
  return { ok, status, json: async () => body } as Response;
}

const APPROVED_FIXTURE = {
  decision: 'approved',
  offers: [
    {
      offerId: 'LS-1',
      approvedAmount: 12000,
      aprBps: 1099,
      comparisonAprBps: 1149,
      originationFee: 0,
      totalOfPayments: 14200,
      termMonths: 36,
      expiresAt: '2026-07-31T00:00:00.000Z',
    },
    {
      // Cheaper total of payments — must be selected by the one-quote port.
      offerId: 'LS-2',
      approvedAmount: 12000,
      aprBps: 799,
      comparisonAprBps: 849,
      originationFee: 0,
      totalOfPayments: 13440,
      termMonths: 36,
      expiresAt: '2026-07-31T00:00:00.000Z',
    },
  ],
};

const DECLINED_FIXTURE = {
  decision: 'declined',
  declineReasons: ['CREDIT_SCORE_BELOW_MINIMUM'],
  offers: [],
};

describe('LightStreamLenderAdapter', () => {
  const signal = new AbortController().signal;

  beforeEach(() => {
    process.env.LIGHTSTREAM_BASE_URL = 'https://lightstream.example/';
    process.env.LIGHTSTREAM_API_KEY = 'test-key';
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.LIGHTSTREAM_BASE_URL;
    delete process.env.LIGHTSTREAM_API_KEY;
  });

  it('isEligible → eligible for an in-envelope context', async () => {
    const adapter = new LightStreamLenderAdapter(leadProvider);
    await expect(adapter.isEligible(ctx)).resolves.toEqual({ eligible: true });
  });

  it('isEligible → ineligible when amount below the envelope floor', async () => {
    const adapter = new LightStreamLenderAdapter(leadProvider);
    const result = await adapter.isEligible({ ...ctx, requestedAmountCents: 100_000n }); // $1,000
    expect(result).toEqual({ eligible: false, reasonCodes: ['amount_above_max'] });
  });

  it('isEligible → ineligible when amount above the envelope ceiling', async () => {
    const adapter = new LightStreamLenderAdapter(leadProvider);
    const result = await adapter.isEligible({ ...ctx, requestedAmountCents: 20_000_000n }); // $200k
    expect(result).toEqual({ eligible: false, reasonCodes: ['amount_above_max'] });
  });

  it('isEligible → ineligible when term out of range', async () => {
    const adapter = new LightStreamLenderAdapter(leadProvider);
    const result = await adapter.isEligible({ ...ctx, termMonths: 6 });
    expect(result).toEqual({ eligible: false, reasonCodes: ['term_out_of_range'] });
  });

  it('isEligible → ineligible when affordability fails', async () => {
    const adapter = new LightStreamLenderAdapter(leadProvider);
    const result = await adapter.isEligible({ ...ctx, affordabilityPasses: false });
    expect(result).toEqual({ eligible: false, reasonCodes: ['affordability_fail'] });
  });

  it('approved-with-offers → approved with the consumer-best LenderQuote', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(jsonResponse(APPROVED_FIXTURE));
    const adapter = new LightStreamLenderAdapter(leadProvider);

    const result = await adapter.quote(ctx, { signal });

    expect(result.outcome).toBe('approved');
    if (result.outcome !== 'approved') throw new Error('unreachable');
    expect(result.quote.amountCents).toBe(1_200_000n);
    expect(result.quote.termMonths).toBe(36);
    // Lowest total of payments wins: offer 2 ($13,440) beats offer 1.
    expect(result.quote.aprBps).toBe(799);
    expect(result.quote.totalRepayableCents).toBe(1_344_000n);
    expect(result.quote.lenderProductId).toBe('lightstream_personal');
    expect(result.quote.lenderOfRecord).toBe('Truist Bank (LightStream)');

    // Bearer auth + endpoint + idempotency anchor.
    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://lightstream.example/v1/prequalify');
    const headers = init.headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer test-key');
    expect(headers['Idempotency-Key']).toBe(ctx.applicationId);
    const sent = JSON.parse(init.body as string);
    expect(sent.partnerReferenceId).toBe(ctx.applicationId);
    expect(sent.requestedAmount).toBe(12000);
  });

  it('declined fixture → declined with in-taxonomy reason codes', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(DECLINED_FIXTURE));
    const adapter = new LightStreamLenderAdapter(leadProvider);

    const result = await adapter.quote(ctx, { signal });

    expect(result.outcome).toBe('declined');
    if (result.outcome !== 'declined') throw new Error('unreachable');
    expect(result.reasonCodes).toEqual(['risk_score_below_threshold']);
  });

  it('missing API key → clean error (throws, no hardcoded key, no fetch)', async () => {
    delete process.env.LIGHTSTREAM_API_KEY;
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const adapter = new LightStreamLenderAdapter(leadProvider);

    await expect(adapter.quote(ctx, { signal })).rejects.toThrow(
      'lightstream_pending_api_credentials',
    );
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('missing base URL → clean error (throws, no fetch)', async () => {
    delete process.env.LIGHTSTREAM_BASE_URL;
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const adapter = new LightStreamLenderAdapter(leadProvider);

    await expect(adapter.quote(ctx, { signal })).rejects.toThrow(
      'lightstream_pending_api_credentials',
    );
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('lead provider not wired → clean error (no fetch, no PII fabricated)', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const adapter = new LightStreamLenderAdapter();

    await expect(adapter.quote(ctx, { signal })).rejects.toThrow(
      'lightstream_lead_provider_not_wired',
    );
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('network failure → outcome error (operational, not a credit decline)', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('ECONNRESET'));
    const adapter = new LightStreamLenderAdapter(leadProvider);

    const result = await adapter.quote(ctx, { signal });
    expect(result.outcome).toBe('error');
    if (result.outcome !== 'error') throw new Error('unreachable');
    expect(result.reasonCodes).toEqual(['adapter_exception']);
  });

  it('non-2xx response → outcome error', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse({}, false, 503));
    const adapter = new LightStreamLenderAdapter(leadProvider);

    const result = await adapter.quote(ctx, { signal });
    expect(result.outcome).toBe('error');
  });

  it('never logs PII — only de-identified fields reach the logger', async () => {
    const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const errorSpy = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('ECONNRESET'));
    const adapter = new LightStreamLenderAdapter(leadProvider);

    await adapter.quote(ctx, { signal });

    const allLogged = JSON.stringify([...warnSpy.mock.calls, ...errorSpy.mock.calls]);
    // No applicant PII field should ever appear in a log payload.
    expect(allLogged).not.toContain('Jane');
    expect(allLogged).not.toContain('Doe');
    expect(allLogged).not.toContain('000-00-0000');
    expect(allLogged).not.toContain('jane@example.com');
    expect(allLogged).not.toContain('1 Test St');
    expect(allLogged).not.toContain('test-key'); // never log the API key
    // De-identified identifiers are fine and expected.
    expect(allLogged).toContain(ctx.applicationId);
    expect(allLogged).toContain('lightstream');
  });
});
