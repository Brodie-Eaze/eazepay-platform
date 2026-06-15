import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Logger } from '@nestjs/common';
import {
  UpgradeLenderAdapter,
  type UpgradeLead,
  type UpgradeLeadProvider,
} from '../src/adapters/upgrade.adapter.js';
import type { LenderEvaluationContext } from '../src/lender.types.js';

const ctx: LenderEvaluationContext = {
  applicationId: '11111111-1111-1111-1111-111111111111',
  userId: '22222222-2222-2222-2222-222222222222',
  category: 'consolidation' as never,
  requestedAmountCents: 800_000n, // $8,000 — in-envelope ($5k–$100k)
  termMonths: 60, // in-envelope (24–84)
  residentState: 'FL',
  affordabilityPasses: true,
  riskScore: 700,
};

const lead: UpgradeLead = {
  leadFirstName: 'Jane',
  leadLastName: 'Doe',
  leadDateOfBirth: '1990-01-02',
  leadSsn: '000-00-0000',
  leadAddress: '1 Test St',
  leadCity: 'Miami',
  leadState: 'FL',
  leadZip: '33101',
  leadEmail: 'jane@example.com',
  leadPhone: '+13055550000',
  salaryAnnual: 75000,
};

const leadProvider: UpgradeLeadProvider = { resolveLead: async () => lead };

function jsonResponse(body: unknown, ok = true, status = 200): Response {
  return { ok, status, json: async () => body } as Response;
}

const APPROVED_FIXTURE = {
  decision: 'approved',
  offers: [
    {
      offerId: 'UPG-1',
      approvedAmount: 8000,
      aprBps: 1799,
      comparisonAprBps: 1999,
      originationFee: 400, // $400 consumer-borne
      totalOfPayments: 11000,
      termMonths: 60,
      expiresAt: '2026-07-31T00:00:00.000Z',
    },
    {
      offerId: 'UPG-2',
      approvedAmount: 8000,
      aprBps: 1499,
      comparisonAprBps: 1699,
      originationFee: 240,
      totalOfPayments: 10400,
      termMonths: 60,
      expiresAt: '2026-07-31T00:00:00.000Z',
    },
  ],
};

const DECLINED_FIXTURE = {
  decision: 'declined',
  declineReasons: ['LOAN_AMOUNT_EXCEEDS_LIMIT'],
  offers: [],
};

describe('UpgradeLenderAdapter', () => {
  const signal = new AbortController().signal;

  beforeEach(() => {
    process.env.UPGRADE_BASE_URL = 'https://upgrade.example/';
    process.env.UPGRADE_API_KEY = 'test-key';
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.UPGRADE_BASE_URL;
    delete process.env.UPGRADE_API_KEY;
  });

  it('isEligible → eligible for an in-envelope context', async () => {
    const adapter = new UpgradeLenderAdapter(leadProvider);
    await expect(adapter.isEligible(ctx)).resolves.toEqual({ eligible: true });
  });

  it('isEligible → ineligible out of amount/term envelope and on affordability fail', async () => {
    const adapter = new UpgradeLenderAdapter(leadProvider);
    expect(await adapter.isEligible({ ...ctx, requestedAmountCents: 100_000n })).toEqual({
      eligible: false,
      reasonCodes: ['amount_above_max'],
    });
    expect(await adapter.isEligible({ ...ctx, termMonths: 12 })).toEqual({
      eligible: false,
      reasonCodes: ['term_out_of_range'],
    });
    expect(await adapter.isEligible({ ...ctx, affordabilityPasses: false })).toEqual({
      eligible: false,
      reasonCodes: ['affordability_fail'],
    });
  });

  it('approved-with-offers → approved with the consumer-best LenderQuote (fees folded)', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(jsonResponse(APPROVED_FIXTURE));
    const adapter = new UpgradeLenderAdapter(leadProvider);

    const result = await adapter.quote(ctx, { signal });

    expect(result.outcome).toBe('approved');
    if (result.outcome !== 'approved') throw new Error('unreachable');
    expect(result.quote.amountCents).toBe(800_000n);
    expect(result.quote.aprBps).toBe(1499); // cheaper offer 2 wins
    expect(result.quote.feesCents).toBe(24_000n); // $240
    expect(result.quote.totalRepayableCents).toBe(1_040_000n);
    expect(result.quote.lenderProductId).toBe('upgrade_personal');
    expect(result.quote.lenderOfRecord).toBe('Upgrade, Inc. (loans by partner banks)');

    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://upgrade.example/v1/prequalify');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer test-key');
  });

  it('declined fixture → declined with in-taxonomy reason codes', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(DECLINED_FIXTURE));
    const adapter = new UpgradeLenderAdapter(leadProvider);

    const result = await adapter.quote(ctx, { signal });
    expect(result.outcome).toBe('declined');
    if (result.outcome !== 'declined') throw new Error('unreachable');
    expect(result.reasonCodes).toEqual(['amount_above_max']);
  });

  it('missing API key → clean error (throws, no hardcoded key, no fetch)', async () => {
    delete process.env.UPGRADE_API_KEY;
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const adapter = new UpgradeLenderAdapter(leadProvider);

    await expect(adapter.quote(ctx, { signal })).rejects.toThrow('upgrade_pending_api_credentials');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('lead provider not wired → clean error (no fetch, no PII fabricated)', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const adapter = new UpgradeLenderAdapter();

    await expect(adapter.quote(ctx, { signal })).rejects.toThrow('upgrade_lead_provider_not_wired');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('network failure → outcome error', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('ECONNRESET'));
    const adapter = new UpgradeLenderAdapter(leadProvider);

    const result = await adapter.quote(ctx, { signal });
    expect(result.outcome).toBe('error');
    if (result.outcome !== 'error') throw new Error('unreachable');
    expect(result.reasonCodes).toEqual(['adapter_exception']);
  });

  it('non-2xx response → outcome error', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse({}, false, 503));
    const adapter = new UpgradeLenderAdapter(leadProvider);

    const result = await adapter.quote(ctx, { signal });
    expect(result.outcome).toBe('error');
  });

  it('never logs PII — only de-identified fields reach the logger', async () => {
    const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const errorSpy = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('ECONNRESET'));
    const adapter = new UpgradeLenderAdapter(leadProvider);

    await adapter.quote(ctx, { signal });

    const allLogged = JSON.stringify([...warnSpy.mock.calls, ...errorSpy.mock.calls]);
    expect(allLogged).not.toContain('Jane');
    expect(allLogged).not.toContain('Doe');
    expect(allLogged).not.toContain('000-00-0000');
    expect(allLogged).not.toContain('jane@example.com');
    expect(allLogged).not.toContain('test-key');
    expect(allLogged).toContain(ctx.applicationId);
    expect(allLogged).toContain('upgrade');
  });
});
