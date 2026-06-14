import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UsBankAvvanceLenderAdapter } from '../src/adapters/us-bank-avvance.adapter.js';
import type { LenderEvaluationContext } from '../src/lender.types.js';

const ctx: LenderEvaluationContext = {
  applicationId: '11111111-1111-1111-1111-111111111111',
  userId: '22222222-2222-2222-2222-222222222222',
  category: 'home_improvement' as never,
  requestedAmountCents: 1_200_000n, // $12,000
  termMonths: 24,
  residentState: 'TX',
  affordabilityPasses: true,
  riskScore: 700,
};

function jsonResponse(body: unknown, ok = true, status = 200): Response {
  return {
    ok,
    status,
    json: async () => body,
  } as Response;
}

// SPEC: fixtures model the assumed Avvance prequalify envelope; reconcile
// against the real Avvance docs before enabling the lender.
const APPROVED_FIXTURE = {
  decision: 'approved',
  offers: [
    {
      offerId: 'AVV-1',
      approvedAmount: 12000,
      aprBps: 1299,
      comparisonAprBps: 1349,
      originationFee: 200, // $200
      totalOfPayments: 14000,
      termMonths: 24,
      expiresAt: '2026-07-31T00:00:00.000Z',
    },
    {
      // Cheaper total of payments — must be selected by the one-quote port.
      offerId: 'AVV-2',
      approvedAmount: 12000,
      aprBps: 999,
      comparisonAprBps: 1049,
      originationFee: 0,
      totalOfPayments: 13440,
      termMonths: 24,
      expiresAt: '2026-07-31T00:00:00.000Z',
    },
  ],
};

const DECLINED_FIXTURE = {
  decision: 'declined',
  declineReasons: ['CREDIT_SCORE_BELOW_MINIMUM'],
  offers: [],
};

describe('UsBankAvvanceLenderAdapter', () => {
  const signal = new AbortController().signal;

  beforeEach(() => {
    process.env.US_BANK_AVVANCE_BASE_URL = 'https://avvance.example/';
    process.env.US_BANK_AVVANCE_API_KEY = 'test-key';
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.US_BANK_AVVANCE_BASE_URL;
    delete process.env.US_BANK_AVVANCE_API_KEY;
  });

  it('approved-with-offers → approved with the consumer-best LenderQuote', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(jsonResponse(APPROVED_FIXTURE));
    const adapter = new UsBankAvvanceLenderAdapter();

    const result = await adapter.quote(ctx, { signal });

    expect(result.outcome).toBe('approved');
    if (result.outcome !== 'approved') throw new Error('unreachable');
    expect(result.quote.amountCents).toBe(1_200_000n);
    expect(result.quote.termMonths).toBe(24);
    // Lowest total of payments wins: offer 2 ($13,440) beats offer 1.
    expect(result.quote.aprBps).toBe(999);
    expect(result.quote.feesCents).toBe(0n);
    expect(result.quote.totalRepayableCents).toBe(1_344_000n);
    expect(result.quote.lenderProductId).toBe('us_bank_avvance_installment');
    expect(result.quote.lenderOfRecord).toBe('U.S. Bank, National Association (Avvance)');
    expect(result.quote.expiresAt.toISOString().startsWith('2026-07-31')).toBe(true);

    // Bearer auth + endpoint + idempotency anchor + de-identified body.
    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://avvance.example/v1/prequalify');
    const headers = init.headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer test-key');
    expect(headers['Idempotency-Key']).toBe(ctx.applicationId);
    const sent = JSON.parse(init.body as string);
    expect(sent.merchantReferenceId).toBe(ctx.applicationId);
    expect(sent.requestedAmount).toBe(12000);
    expect(sent.termMonths).toBe(24);
    expect(sent.creditScoreHint).toBe(700);
    // PII boundary: no applicant name/SSN/address leaves the adapter.
    expect(Object.keys(sent)).toEqual([
      'merchantReferenceId',
      'requestedAmount',
      'termMonths',
      'applicantState',
      'creditScoreHint',
    ]);
  });

  it('declined fixture → declined with in-taxonomy reason codes', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(DECLINED_FIXTURE));
    const adapter = new UsBankAvvanceLenderAdapter();

    const result = await adapter.quote(ctx, { signal });

    expect(result.outcome).toBe('declined');
    if (result.outcome !== 'declined') throw new Error('unreachable');
    // "credit score below" → risk_score_below_threshold (a known raw code).
    expect(result.reasonCodes).toEqual(['risk_score_below_threshold']);
  });

  it('pending decision → declined (manual review surfaced consistently)', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse({ decision: 'pending', declineReasons: [], offers: [] }),
    );
    const adapter = new UsBankAvvanceLenderAdapter();

    const result = await adapter.quote(ctx, { signal });
    expect(result.outcome).toBe('declined');
    if (result.outcome !== 'declined') throw new Error('unreachable');
    expect(result.reasonCodes).toEqual(['amount_above_max']);
  });

  it('approved with zero usable offers → declined (envelope reason)', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse({ decision: 'approved', offers: [] }),
    );
    const adapter = new UsBankAvvanceLenderAdapter();

    const result = await adapter.quote(ctx, { signal });
    expect(result.outcome).toBe('declined');
    if (result.outcome !== 'declined') throw new Error('unreachable');
    expect(result.reasonCodes).toEqual(['amount_above_max']);
  });

  it('malformed offer (missing apr/term) is dropped → declined when none parseable', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse({
        decision: 'approved',
        offers: [{ approvedAmount: 12000 }, { aprBps: 999, termMonths: 0, approvedAmount: 12000 }],
      }),
    );
    const adapter = new UsBankAvvanceLenderAdapter();

    const result = await adapter.quote(ctx, { signal });
    expect(result.outcome).toBe('declined');
  });

  it('missing API key → clean pending error (throws, no hardcoded key, no fetch)', async () => {
    delete process.env.US_BANK_AVVANCE_API_KEY;
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const adapter = new UsBankAvvanceLenderAdapter();

    await expect(adapter.quote(ctx, { signal })).rejects.toThrow(
      'us_bank_avvance_pending_api_credentials',
    );
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('missing base URL → clean pending error (throws, no fetch)', async () => {
    delete process.env.US_BANK_AVVANCE_BASE_URL;
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const adapter = new UsBankAvvanceLenderAdapter();

    await expect(adapter.quote(ctx, { signal })).rejects.toThrow(
      'us_bank_avvance_pending_api_credentials',
    );
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('network failure → outcome error (operational, not a credit decline)', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('ECONNRESET'));
    const adapter = new UsBankAvvanceLenderAdapter();

    const result = await adapter.quote(ctx, { signal });
    expect(result.outcome).toBe('error');
    if (result.outcome !== 'error') throw new Error('unreachable');
    expect(result.reasonCodes).toEqual(['adapter_exception']);
  });

  it('non-2xx response → outcome error', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse({}, false, 503));
    const adapter = new UsBankAvvanceLenderAdapter();

    const result = await adapter.quote(ctx, { signal });
    expect(result.outcome).toBe('error');
  });

  it('invalid JSON body → outcome error', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => {
        throw new Error('not json');
      },
    } as Response);
    const adapter = new UsBankAvvanceLenderAdapter();

    const result = await adapter.quote(ctx, { signal });
    expect(result.outcome).toBe('error');
  });

  it('isEligible never throws and returns eligible (gating is product/Avvance side)', async () => {
    const adapter = new UsBankAvvanceLenderAdapter();
    await expect(adapter.isEligible(ctx)).resolves.toEqual({ eligible: true });
  });
});
