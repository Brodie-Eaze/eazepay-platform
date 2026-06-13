import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CoveredCareLenderAdapter,
  type CoveredCareLead,
  type CoveredCareLeadProvider,
} from '../src/adapters/covered-care.adapter.js';
import type { LenderEvaluationContext } from '../src/lender.types.js';

const ctx: LenderEvaluationContext = {
  applicationId: '11111111-1111-1111-1111-111111111111',
  userId: '22222222-2222-2222-2222-222222222222',
  category: 'medical' as never,
  requestedAmountCents: 1_200_000n, // $12,000
  termMonths: 24,
  residentState: 'TX',
  affordabilityPasses: true,
  riskScore: 690,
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
    agreeDateTime: '2026-06-13T00:00:00.000Z',
  },
};

const leadProvider: CoveredCareLeadProvider = { resolveLead: async () => lead };

function jsonResponse(body: unknown, ok = true, status = 200): Response {
  return {
    ok,
    status,
    json: async () => body,
  } as Response;
}

const APPROVED_FIXTURE = {
  coack: {
    loanAppNumber: 'LA-123',
    errstatus: {
      trackingGUID: ctx.applicationId,
      starturl: 'https://covered.example/start',
      maxapprovedamt: '15000',
      minapprovedamt: '500',
      loangradedescription: 'B',
      errornum: null,
      errordescription: null,
      offers: {
        offer: [
          {
            OfferOrder: '1',
            LoanAmount: '12000.00',
            LoanInterest: '12.99',
            EstMonthlyPaymentAmt: '600.00',
            Term: '24',
            ExpireDate: '2026-07-31',
            LoanMDR: '8.5',
            LoanGradeDescription: 'B',
            StartURL: 'https://covered.example/offer/1',
          },
          {
            // Cheaper total (lower monthly × term) — must be selected.
            OfferOrder: '2',
            LoanAmount: '12000.00',
            LoanInterest: '9.99',
            EstMonthlyPaymentAmt: '560.00',
            Term: '24',
            ExpireDate: '2026-07-31',
            LoanMDR: '7.0',
            StartURL: 'https://covered.example/offer/2',
          },
        ],
      },
    },
  },
};

const DECLINED_FIXTURE = {
  coack: {
    loanAppNumber: 'LA-456',
    errstatus: {
      trackingGUID: ctx.applicationId,
      errornum: '101',
      errordescription: 'Applicant credit score below program minimum',
      offers: { offer: [] },
    },
  },
};

describe('CoveredCareLenderAdapter', () => {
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

  it('approved-with-offers → approved with the consumer-best LenderQuote', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(jsonResponse(APPROVED_FIXTURE));
    const adapter = new CoveredCareLenderAdapter(leadProvider);

    const result = await adapter.quote(ctx, { signal });

    expect(result.outcome).toBe('approved');
    if (result.outcome !== 'approved') throw new Error('unreachable');
    expect(result.quote.amountCents).toBe(1_200_000n);
    expect(result.quote.termMonths).toBe(24);
    // Lowest total repayable: $560 × 24 = $13,440 (offer 2 beats offer 1).
    expect(result.quote.aprBps).toBe(999);
    expect(result.quote.totalRepayableCents).toBe(1_344_000n);
    expect(result.quote.lenderOfRecord).toBe('Covered Care, LLC');
    expect(result.quote.expiresAt.toISOString().startsWith('2026-07-31')).toBe(true);

    // Auth header + endpoint + consents in the request body.
    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://covered.example/Aggregator/lead-offer-request');
    expect((init.headers as Record<string, string>)['Ocp-Apim-Subscription-Key']).toBe('test-key');
    const sent = JSON.parse(init.body as string);
    expect(sent.leadInformation.trackingGUID).toBe(ctx.applicationId);
    expect(sent.leadInformation.agreeToCreditCheckAuthorization).toBe(true);
    expect(sent.leadInformation.leadContactInfo.creditScore).toBe(690);
    expect(sent.leadInformation.loanRequest.requestedAmount).toBe(12000);
  });

  it('declined/no-offers fixture → declined with in-taxonomy reason codes', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(DECLINED_FIXTURE));
    const adapter = new CoveredCareLenderAdapter(leadProvider);

    const result = await adapter.quote(ctx, { signal });

    expect(result.outcome).toBe('declined');
    if (result.outcome !== 'declined') throw new Error('unreachable');
    // "credit score below" → risk_score_below_threshold (a known raw code).
    expect(result.reasonCodes).toEqual(['risk_score_below_threshold']);
  });

  it('200 with zero offers and no errornum → declined (envelope reason)', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse({ coack: { errstatus: { offers: { offer: [] } } } }),
    );
    const adapter = new CoveredCareLenderAdapter(leadProvider);

    const result = await adapter.quote(ctx, { signal });

    expect(result.outcome).toBe('declined');
    if (result.outcome !== 'declined') throw new Error('unreachable');
    expect(result.reasonCodes).toEqual(['amount_above_max']);
  });

  it('missing subscription key → clean error (throws, no hardcoded key, no fetch)', async () => {
    delete process.env.COVERED_CARE_SUBSCRIPTION_KEY;
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const adapter = new CoveredCareLenderAdapter(leadProvider);

    await expect(adapter.quote(ctx, { signal })).rejects.toThrow(
      'covered_care_adapter_pending_api_credentials',
    );
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('lead provider not wired → clean error (no fetch, no PII fabricated)', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const adapter = new CoveredCareLenderAdapter();

    await expect(adapter.quote(ctx, { signal })).rejects.toThrow(
      'covered_care_adapter_lead_provider_not_wired',
    );
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('network failure → outcome error (operational, not a credit decline)', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('ECONNRESET'));
    const adapter = new CoveredCareLenderAdapter(leadProvider);

    const result = await adapter.quote(ctx, { signal });

    expect(result.outcome).toBe('error');
    if (result.outcome !== 'error') throw new Error('unreachable');
    expect(result.reasonCodes).toEqual(['adapter_exception']);
  });

  it('non-2xx response → outcome error', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse({}, false, 503));
    const adapter = new CoveredCareLenderAdapter(leadProvider);

    const result = await adapter.quote(ctx, { signal });
    expect(result.outcome).toBe('error');
  });

  it('isEligible never throws and returns eligible (gating is product/Covered Care side)', async () => {
    const adapter = new CoveredCareLenderAdapter(leadProvider);
    await expect(adapter.isEligible(ctx)).resolves.toEqual({ eligible: true });
  });
});
