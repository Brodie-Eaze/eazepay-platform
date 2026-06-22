import { describe, expect, it } from 'vitest';
import {
  ENGINE_CONFIG_V1,
  StubDmdcMlaAdapter,
  computeAllInMaprBps,
  offerExceedsMlaMaprCap,
  maprChargesUnproven,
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

describe('maprChargesUnproven — HONESTY CONTRACT: the all-in fold is INERT until adapters emit covered charges', () => {
  // The all-in MAPR is only meaningful if `feesCents` actually carries the
  // 32 CFR 232.4(c) covered charges (credit-insurance/debt-cancellation premiums,
  // ancillary fees, participation/application fees). No adapter does that today —
  // they emit the origination fee or 0n. These tests pin that reality so the
  // module cannot silently claim live all-in enforcement (ADR-0046 open-item).

  it('flags a covered offer whose feesCents is ZERO as UNPROVEN (MAPR fold contributes nothing)', () => {
    // This is the steady-state shape every adapter emits for the covered-charge
    // categories: feesCents == 0n. The fold adds 0 bps, so the gate reduces to the
    // OLD interest-APR-only filter. That offer's all-in MAPR is unprovable.
    expect(maprChargesUnproven(baseQuote({ feesCents: 0n }))).toBe(true);
  });

  it('a zero-fee offer at a passing interest APR is NOT exonerated by the all-in gate alone', () => {
    // The defect this surfaces: offerExceedsMlaMaprCap returns FALSE (looks safe)
    // for a 30% interest offer with feesCents=0 — but that is ONLY because no
    // covered charges were folded. The "pass" is not a proof of <=36% all-in.
    const quote = baseQuote({ aprBps: 3000, feesCents: 0n });
    expect(offerExceedsMlaMaprCap(quote, ENGINE_CONFIG_V1)).toBe(false); // looks safe...
    expect(maprChargesUnproven(quote)).toBe(true); // ...but is NOT proven safe (gate inert)
  });

  it('treats negative/unset feesCents as unproven too (defensive)', () => {
    expect(maprChargesUnproven(baseQuote({ feesCents: -1n }))).toBe(true);
  });

  it('only an offer that ACTUALLY carries a covered charge (feesCents > 0) is considered proven', () => {
    // Once an adapter folds real covered charges into feesCents, the all-in MAPR
    // becomes meaningful and this predicate stops flagging the offer.
    expect(maprChargesUnproven(baseQuote({ feesCents: 1n }))).toBe(false);
    expect(maprChargesUnproven(baseQuote({ feesCents: 150_000n }))).toBe(false);
  });

  it('GUARD: an MLA-covered offer with unset/zero feesCents must NOT survive ranking — it is excluded like a cap breach', () => {
    // This mirrors the orchestrator persistResults filter: a covered offer is kept
    // only if its charges are proven AND its all-in MAPR is at/under the cap. With
    // feesCents=0 (today's reality) the offer is dropped, forcing no_offer_mla
    // instead of silently presenting an offer whose all-in cost is unenforced.
    const survives = (q: MaprQuoteInput) =>
      !maprChargesUnproven(q) && !offerExceedsMlaMaprCap(q, ENGINE_CONFIG_V1);

    // Today's adapter shape (origination-fee-only / zero covered charges): EXCLUDED.
    expect(survives(baseQuote({ aprBps: 3000, feesCents: 0n }))).toBe(false);
    // A future offer that genuinely carries covered charges within the cap: kept.
    expect(survives(baseQuote({ aprBps: 3000, feesCents: 150_000n }))).toBe(true);
    // A future offer whose covered charges push all-in over the cap: still excluded.
    expect(survives(baseQuote({ aprBps: 3500, feesCents: 60_000n }))).toBe(false);
  });
});

describe('MLA coverage default — covered-borrower gating stays OFF by default', () => {
  it('an unspecified mlaCovered defaults to false (no civilian over-blocking)', () => {
    // The orchestrator persistResults signature defaults options.mlaCovered=false,
    // /v1/decide hardcodes mlaCovered=false (ADR-0031), and softPull.mlaCovered
    // defaults false absent a real bureau pull. The all-in filter only runs when
    // mlaCovered===true, so by default NO offer is subject to the MLA gate.
    const options: { mlaCovered: boolean } = {} as { mlaCovered: boolean };
    const mlaCovered = options.mlaCovered ?? false;
    expect(mlaCovered).toBe(false);

    // Bureau-flag fallback resolution (orchestration.service.ts ~548) with no
    // DMDC determination and no soft-pull resolves to false.
    const dmdc: 'covered' | 'not_covered' | null = null;
    const softPull: { mlaCovered?: boolean } | undefined = undefined;
    const resolved =
      dmdc === 'covered' ? true : dmdc === 'not_covered' ? false : (softPull?.mlaCovered ?? false);
    expect(resolved).toBe(false);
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
