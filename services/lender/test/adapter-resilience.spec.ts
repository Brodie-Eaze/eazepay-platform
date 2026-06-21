import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AvantLenderAdapter,
  type AvantLead,
  type AvantLeadProvider,
} from '../src/adapters/avant.adapter.js';
import type { LenderEvaluationContext } from '../src/lender.types.js';

/**
 * End-to-end resilience specs (ADR-0040) exercising a REAL adapter
 * (AvantLenderAdapter) through its `quote()` to prove the breaker + bulkhead
 * actually change failure/latency behavior — while leaving the happy path
 * outcome-identical.
 */

const ctx: LenderEvaluationContext = {
  applicationId: '11111111-1111-1111-1111-111111111111',
  userId: '22222222-2222-2222-2222-222222222222',
  category: 'personal' as never,
  requestedAmountCents: 500_000n, // $5,000 — in-envelope ($2k–$50k)
  termMonths: 48,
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
      aprBps: 2499,
      comparisonAprBps: 2999,
      originationFee: 150,
      totalOfPayments: 7200,
      termMonths: 48,
      expiresAt: '2026-07-31T00:00:00.000Z',
    },
  ],
};

describe('adapter resilience — circuit breaker on quote() (ADR-0040)', () => {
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

  it('outcome-neutral: a healthy quote returns the same approved offer', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(APPROVED_FIXTURE));
    const adapter = new AvantLenderAdapter(leadProvider);

    const result = await adapter.quote(ctx, { signal });
    expect(result.outcome).toBe('approved');
    if (result.outcome !== 'approved') throw new Error('unreachable');
    expect(result.quote.aprBps).toBe(2499);
    expect(result.quote.totalRepayableCents).toBe(720_000n);
  });

  it('the first 5 failures still hit the network and return adapter_exception', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('ECONNRESET'));
    const adapter = new AvantLenderAdapter(leadProvider);

    for (let i = 0; i < 5; i++) {
      const r = await adapter.quote(ctx, { signal });
      expect(r.outcome).toBe('error');
      if (r.outcome !== 'error') throw new Error('unreachable');
      expect(r.reasonCodes).toEqual(['adapter_exception']);
    }
    expect(fetchSpy).toHaveBeenCalledTimes(5);
  });

  it('the 6th call FAST-FAILS with circuit_open and makes NO further fetch', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('ECONNRESET'));
    const adapter = new AvantLenderAdapter(leadProvider);

    for (let i = 0; i < 5; i++) await adapter.quote(ctx, { signal }); // trip it
    expect(fetchSpy).toHaveBeenCalledTimes(5);

    const sixth = await adapter.quote(ctx, { signal });
    expect(sixth.outcome).toBe('error');
    if (sixth.outcome !== 'error') throw new Error('unreachable');
    expect(sixth.reasonCodes).toEqual(['circuit_open']); // shed, not adapter_exception
    // Crucially: no extra network call once the breaker is open — this is the
    // "don't burn the AbortSignal timeout on a dead lender" guarantee.
    expect(fetchSpy).toHaveBeenCalledTimes(5);
  });

  it('a recovered lender closes the breaker again after the reset window', async () => {
    vi.useFakeTimers();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('ECONNRESET'));
    const adapter = new AvantLenderAdapter(leadProvider);

    for (let i = 0; i < 5; i++) await adapter.quote(ctx, { signal }); // open
    expect((await adapter.quote(ctx, { signal })).outcome).toBe('error'); // circuit_open
    expect(fetchSpy).toHaveBeenCalledTimes(5);

    // Lender recovers; advance past the 30s reset window so the breaker half-opens.
    fetchSpy.mockResolvedValue(jsonResponse(APPROVED_FIXTURE));
    vi.advanceTimersByTime(30_001);

    const recovered = await adapter.quote(ctx, { signal });
    expect(recovered.outcome).toBe('approved'); // probe got through and succeeded
    expect(fetchSpy).toHaveBeenCalledTimes(6); // one probe fetch after reset
    vi.useRealTimers();
  });

  it('a credit DECLINE is not a breaker failure (does not count toward opening)', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(
        jsonResponse({ decision: 'declined', declineReasons: ['amount'], offers: [] }),
      );
    const adapter = new AvantLenderAdapter(leadProvider);

    // 6 declines in a row — the circuit must stay CLOSED (declines are normal).
    for (let i = 0; i < 6; i++) {
      const r = await adapter.quote(ctx, { signal });
      expect(r.outcome).toBe('declined');
    }
    expect(fetchSpy).toHaveBeenCalledTimes(6); // every decline still reached the lender
  });
});

describe('adapter resilience — bulkhead on quote() (ADR-0040)', () => {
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

  it('sheds the (maxConcurrent+1)-th concurrent quote with bulkhead_full', async () => {
    // Default bulkhead maxConcurrent = 8. Hold all 8 slots with hanging fetches,
    // then fire a 9th concurrent quote → it must shed immediately.
    let releaseAll!: () => void;
    const gate = new Promise<Response>((resolve) => {
      releaseAll = () => resolve(jsonResponse(APPROVED_FIXTURE));
    });
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockReturnValue(gate as unknown as Promise<Response>);
    const adapter = new AvantLenderAdapter(leadProvider);

    // 8 in-flight (each awaits the gate, holding a bulkhead slot).
    const inFlight = Array.from({ length: 8 }, () => adapter.quote(ctx, { signal }));
    // Let the 8 fetches start and park on the gate.
    await Promise.resolve();
    await Promise.resolve();

    const ninth = await adapter.quote(ctx, { signal });
    expect(ninth.outcome).toBe('error');
    if (ninth.outcome !== 'error') throw new Error('unreachable');
    expect(ninth.reasonCodes).toEqual(['bulkhead_full']); // shed, not queued

    // The 9th never reached the network (only the 8 in-flight did).
    expect(fetchSpy).toHaveBeenCalledTimes(8);

    releaseAll();
    const settled = await Promise.all(inFlight);
    for (const r of settled) expect(r.outcome).toBe('approved');

    // After draining, a fresh quote gets a slot again (slots were released).
    const after = await adapter.quote(ctx, { signal });
    expect(after.outcome).toBe('approved');
  });
});
