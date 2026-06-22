import { describe, expect, it } from 'vitest';
import {
  ENGINE_CONFIG_V1,
  StubDmdcMlaAdapter,
  computeAllInMaprBps,
  offerExceedsMlaMaprCap,
  type MaprQuoteInput,
} from '../src/decision/engine/index.js';

/**
 * B8 / ADR-0046 — true all-in MLA MAPR (32 CFR 232.4) + DMDC verification port.
 *
 * The cap under test is ENGINE_CONFIG_V1.mlaMaprCapBps = 3600 (36%).
 */

/** $10,000 principal, 36 months — the baseline financed amount/term. */
const baseQuote = (over: Partial<MaprQuoteInput> = {}): MaprQuoteInput => ({
  aprBps: 3000,
  feesCents: 0n,
  amountCents: 1_000_000n,
  termMonths: 36,
  ...over,
});

describe('computeAllInMaprBps — folds covered charges into the MAPR (32 CFR 232.4)', () => {
  it('a zero-fee offer has a MAPR equal to its interest APR (no regression vs the old filter)', () => {
    expect(computeAllInMaprBps(baseQuote({ aprBps: 3000, feesCents: 0n }))).toBe(3000);
    expect(computeAllInMaprBps(baseQuote({ aprBps: 3600, feesCents: 0n }))).toBe(3600);
  });

  it('folds an annualized covered fee charge ON TOP of the interest APR', () => {
    // $1,500 fee on $10,000 over 36 months (3 years):
    //   150000 cents * 10000 bps * 12 / (1_000_000 cents * 36) = 500 bps (5% / yr)
    // MAPR = 3000 (interest) + 500 (fee) = 3500 bps.
    const mapr = computeAllInMaprBps(
      baseQuote({ aprBps: 3000, feesCents: 150_000n, amountCents: 1_000_000n, termMonths: 36 }),
    );
    expect(mapr).toBe(3500);
  });

  it('is monotonic: more covered fee => higher MAPR', () => {
    const low = computeAllInMaprBps(baseQuote({ feesCents: 10_000n }));
    const high = computeAllInMaprBps(baseQuote({ feesCents: 50_000n }));
    expect(high).toBeGreaterThan(low);
  });

  it('rounds the annualized fee charge half-up (deterministic, fixed-point)', () => {
    // Choose a fee that yields a fractional bps before rounding.
    // 5 cents * 10000 * 12 / (1_000_000 * 36) = 600000 / 36_000_000 = 0.0166.. -> 0 bps
    expect(computeAllInMaprBps(baseQuote({ aprBps: 3000, feesCents: 5n }))).toBe(3000);
    // A fee that lands just over half a bps rounds up to 1 bps.
    // x cents * 120000 / 36_000_000 >= 0.5  => x >= 150 cents
    expect(computeAllInMaprBps(baseQuote({ aprBps: 3000, feesCents: 150n }))).toBe(3001);
  });

  it('fails closed (POSITIVE_INFINITY) when a fee cannot be annualized (zero amount/term)', () => {
    expect(computeAllInMaprBps(baseQuote({ feesCents: 1n, amountCents: 0n }))).toBe(
      Number.POSITIVE_INFINITY,
    );
    expect(computeAllInMaprBps(baseQuote({ feesCents: 1n, termMonths: 0 }))).toBe(
      Number.POSITIVE_INFINITY,
    );
  });

  it('a degenerate but fee-free quote is just its interest APR (no spurious infinity)', () => {
    expect(computeAllInMaprBps(baseQuote({ feesCents: 0n, amountCents: 0n }))).toBe(3000);
  });
});

describe('offerExceedsMlaMaprCap — the definitive 36% gate against the all-in MAPR', () => {
  it('passes an offer whose all-in MAPR is at or below 36%', () => {
    // Interest 3000 + fee 500 bps = 3500 <= 3600.
    // 500 bps needs feesCents = 500 * 1_000_000 * 36 / (10000 * 12) = 150_000 cents ($1,500).
    const quote = baseQuote({ aprBps: 3000, feesCents: 150_000n });
    expect(computeAllInMaprBps(quote)).toBe(3500);
    expect(offerExceedsMlaMaprCap(quote, ENGINE_CONFIG_V1)).toBe(false);
  });

  it('GATES an offer whose interest APR is UNDER 36% but whose fees push the all-in MAPR OVER 36%', () => {
    // The exact defect B8 closes: interest 3500 (< 3600) would PASS the old
    // aprBps<=3600 filter, but a fee adding 200 bps pushes the all-in MAPR to
    // 3700 > 3600. 200 bps needs feesCents = 200 * 1_000_000 * 36 / (10000 * 12)
    // = 60_000 cents ($600).
    const quote = baseQuote({ aprBps: 3500, feesCents: 60_000n });
    expect(quote.aprBps).toBeLessThan(ENGINE_CONFIG_V1.mlaMaprCapBps); // would PASS the old aprBps<=3600 filter
    expect(computeAllInMaprBps(quote)).toBe(3700);
    expect(offerExceedsMlaMaprCap(quote, ENGINE_CONFIG_V1)).toBe(true); // correctly GATED now
  });

  it('a zero-fee offer at exactly the cap passes; one bp over is gated', () => {
    expect(
      offerExceedsMlaMaprCap(baseQuote({ aprBps: 3600, feesCents: 0n }), ENGINE_CONFIG_V1),
    ).toBe(false);
    expect(
      offerExceedsMlaMaprCap(baseQuote({ aprBps: 3601, feesCents: 0n }), ENGINE_CONFIG_V1),
    ).toBe(true);
  });

  it('a degenerate quote with a fee is gated (fail-closed protects the covered borrower)', () => {
    expect(
      offerExceedsMlaMaprCap(baseQuote({ feesCents: 1n, amountCents: 0n }), ENGINE_CONFIG_V1),
    ).toBe(true);
  });
});

describe('StubDmdcMlaAdapter — no live DMDC creds; never an authoritative determination', () => {
  it('returns not_configured (the orchestrator then falls back to the bureau flag)', async () => {
    const adapter = new StubDmdcMlaAdapter();
    const result = await adapter.verify(
      { applicationId: 'app_1', userId: 'usr_1', subjectRef: 'usr_1' },
      { signal: AbortSignal.timeout(1000) },
    );
    expect(result).toEqual({ status: 'not_configured', reason: 'dmdc_credentials_absent' });
  });

  it('is throw-free even with an already-aborted signal', async () => {
    const adapter = new StubDmdcMlaAdapter();
    await expect(
      adapter.verify(
        { applicationId: 'app_1', userId: 'usr_1', subjectRef: 'usr_1' },
        { signal: AbortSignal.abort() },
      ),
    ).resolves.toEqual({ status: 'not_configured', reason: 'dmdc_credentials_absent' });
  });
});
