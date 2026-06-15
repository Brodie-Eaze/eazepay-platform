import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Logger } from '@nestjs/common';
import {
  PrismCashflowLenderAdapter,
  type PrismCashflowLead,
  type PrismCashflowLeadProvider,
} from '../src/adapters/prism-cashflow.adapter.js';
import type { LenderEvaluationContext } from '../src/lender.types.js';

const ctx: LenderEvaluationContext = {
  applicationId: '11111111-1111-1111-1111-111111111111',
  userId: '22222222-2222-2222-2222-222222222222',
  category: 'personal' as never,
  requestedAmountCents: 300_000n, // $3,000 — in-envelope ($500–$25k)
  termMonths: 24, // in-envelope (6–48)
  residentState: 'GA',
  // Thin-file applicant: affordability not established and no bureau score —
  // exactly who this last-resort cash-flow program is for.
  affordabilityPasses: false,
  riskScore: null,
};

const lead: PrismCashflowLead = {
  leadFirstName: 'Jane',
  leadLastName: 'Doe',
  leadDateOfBirth: '1990-01-02',
  leadSsn: '000-00-0000',
  leadAddress: '1 Test St',
  leadCity: 'Atlanta',
  leadState: 'GA',
  leadZip: '30303',
  leadEmail: 'jane@example.com',
  leadPhone: '+14045550000',
  cashflow: {
    avgMonthlyNetDepositsUsd: 4200,
    depositVolatility: 0.18,
    nsfCount: 0,
    daysSinceLastNegativeBalance: 365,
    historyMonths: 12,
  },
};

const leadProvider: PrismCashflowLeadProvider = { resolveLead: async () => lead };

function jsonResponse(body: unknown, ok = true, status = 200): Response {
  return { ok, status, json: async () => body } as Response;
}

const APPROVED_FIXTURE = {
  decision: 'approved',
  offers: [
    {
      offerId: 'PRISM-1',
      approvedAmount: 3000,
      aprBps: 3499,
      comparisonAprBps: 3699,
      originationFee: 0,
      totalOfPayments: 3900,
      termMonths: 24,
      expiresAt: '2026-07-31T00:00:00.000Z',
    },
    {
      offerId: 'PRISM-2',
      approvedAmount: 3000,
      aprBps: 2999,
      comparisonAprBps: 3199,
      originationFee: 0,
      totalOfPayments: 3720,
      termMonths: 24,
      expiresAt: '2026-07-31T00:00:00.000Z',
    },
  ],
};

const DECLINED_FIXTURE = {
  decision: 'declined',
  declineReasons: ['INSUFFICIENT_DEPOSITS'],
  offers: [],
};

describe('PrismCashflowLenderAdapter', () => {
  const signal = new AbortController().signal;

  beforeEach(() => {
    process.env.PRISM_BASE_URL = 'https://prism.example/';
    process.env.PRISM_API_KEY = 'test-key';
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.PRISM_BASE_URL;
    delete process.env.PRISM_API_KEY;
  });

  it('isEligible → eligible for an in-envelope context (even with thin file)', async () => {
    const adapter = new PrismCashflowLenderAdapter(leadProvider);
    await expect(adapter.isEligible(ctx)).resolves.toEqual({ eligible: true });
  });

  it('isEligible → does NOT gate on affordability/risk (cash-flow program)', async () => {
    // The distinguishing behavior: a failed affordability flag and a null
    // bureau score do not make this specialty program ineligible — the
    // cash-flow model makes the merits call at quote time.
    const adapter = new PrismCashflowLenderAdapter(leadProvider);
    const result = await adapter.isEligible({
      ...ctx,
      affordabilityPasses: false,
      riskScore: null,
    });
    expect(result).toEqual({ eligible: true });
  });

  it('isEligible → ineligible out of amount/term envelope', async () => {
    const adapter = new PrismCashflowLenderAdapter(leadProvider);
    // $30,000 > $25,000 ceiling.
    expect(await adapter.isEligible({ ...ctx, requestedAmountCents: 3_000_000n })).toEqual({
      eligible: false,
      reasonCodes: ['amount_above_max'],
    });
    // $100 < $500 floor.
    expect(await adapter.isEligible({ ...ctx, requestedAmountCents: 10_000n })).toEqual({
      eligible: false,
      reasonCodes: ['amount_above_max'],
    });
    // 60 months > 48 ceiling.
    expect(await adapter.isEligible({ ...ctx, termMonths: 60 })).toEqual({
      eligible: false,
      reasonCodes: ['term_out_of_range'],
    });
  });

  it('approved → approved with consumer-best quote; sends cash-flow attrs, NOT a bureau score', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(jsonResponse(APPROVED_FIXTURE));
    const adapter = new PrismCashflowLenderAdapter(leadProvider);

    const result = await adapter.quote(ctx, { signal });

    expect(result.outcome).toBe('approved');
    if (result.outcome !== 'approved') throw new Error('unreachable');
    expect(result.quote.amountCents).toBe(300_000n);
    expect(result.quote.aprBps).toBe(2999); // cheaper offer 2 wins
    expect(result.quote.totalRepayableCents).toBe(372_000n);
    expect(result.quote.lenderProductId).toBe('prism_cashflow_personal');
    expect(result.quote.lenderOfRecord).toBe('Prism Data (cash-flow underwriting)');

    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://prism.example/v1/cashflow-decision');
    const sent = JSON.parse(init.body as string);
    // The underwriting basis is the cash-flow attribute bundle.
    expect(sent.cashflowAttributes.avgMonthlyNetDepositsUsd).toBe(4200);
    expect(sent.cashflowAttributes.nsfCount).toBe(0);
    // It does NOT send a bureau credit score as the basis of the decision.
    expect(sent.creditScoreHint).toBeUndefined();
    expect(JSON.stringify(sent)).not.toContain('creditScore');
  });

  it('declined (insufficient deposits) → declined as affordability_fail (not bureau risk)', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(DECLINED_FIXTURE));
    const adapter = new PrismCashflowLenderAdapter(leadProvider);

    const result = await adapter.quote(ctx, { signal });
    expect(result.outcome).toBe('declined');
    if (result.outcome !== 'declined') throw new Error('unreachable');
    // A cash-flow decline is an affordability finding, never a false bureau
    // "risk_score_below_threshold" for a program that saw no bureau score.
    expect(result.reasonCodes).toEqual(['affordability_fail']);
  });

  it('missing API key → clean error (throws, no hardcoded key, no fetch)', async () => {
    delete process.env.PRISM_API_KEY;
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const adapter = new PrismCashflowLenderAdapter(leadProvider);

    await expect(adapter.quote(ctx, { signal })).rejects.toThrow(
      'prism_cashflow_pending_api_credentials',
    );
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('lead provider not wired → clean error (no fetch, no PII/cash-flow fabricated)', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const adapter = new PrismCashflowLenderAdapter();

    await expect(adapter.quote(ctx, { signal })).rejects.toThrow(
      'prism_cashflow_lead_provider_not_wired',
    );
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('no consented cash-flow data (provider returns null) → clean error, no fetch', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const adapter = new PrismCashflowLenderAdapter({ resolveLead: async () => null });

    await expect(adapter.quote(ctx, { signal })).rejects.toThrow('prism_cashflow_lead_unavailable');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('network failure → outcome error', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('ECONNRESET'));
    const adapter = new PrismCashflowLenderAdapter(leadProvider);

    const result = await adapter.quote(ctx, { signal });
    expect(result.outcome).toBe('error');
    if (result.outcome !== 'error') throw new Error('unreachable');
    expect(result.reasonCodes).toEqual(['adapter_exception']);
  });

  it('non-2xx response → outcome error', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse({}, false, 503));
    const adapter = new PrismCashflowLenderAdapter(leadProvider);

    const result = await adapter.quote(ctx, { signal });
    expect(result.outcome).toBe('error');
  });

  it('never logs PII or cash-flow attributes — only de-identified fields reach the logger', async () => {
    const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const errorSpy = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('ECONNRESET'));
    const adapter = new PrismCashflowLenderAdapter(leadProvider);

    await adapter.quote(ctx, { signal });

    const allLogged = JSON.stringify([...warnSpy.mock.calls, ...errorSpy.mock.calls]);
    expect(allLogged).not.toContain('Jane');
    expect(allLogged).not.toContain('Doe');
    expect(allLogged).not.toContain('000-00-0000');
    expect(allLogged).not.toContain('jane@example.com');
    expect(allLogged).not.toContain('test-key');
    // The cash-flow attribute values must not leak into logs either.
    expect(allLogged).not.toContain('4200');
    expect(allLogged).toContain(ctx.applicationId);
    expect(allLogged).toContain('prism_cashflow');
  });
});
