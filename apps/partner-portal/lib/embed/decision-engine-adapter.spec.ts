import { describe, expect, it } from 'vitest';
import { runEmbedDecision } from './decision-engine-adapter';
import { SAMPLE_LENDERS, type Brand } from '../api-v1/shared';
import type { IncludedLender, ExcludedLender } from '../decision-engine';

/**
 * Embed → AUDITED engine adapter — contract tests (ADR-0038).
 *
 * The adapter is the cutover from the legacy `scoreLender` to the audited
 * brand+amount projection. These tests pin the audit-relevant behaviours:
 *   • brand mismatch is a NO_OFFER SUPPRESSION (lender dropped, NOT GEOGRAPHY)
 *   • amount knockouts are honest adverse_action rows with Reg B codes
 *   • the program envelope rejects out-of-range amounts (empty list)
 *   • no fabricated tier/state leaks into the output
 *   • output is deterministic + matches the wire `RankedLender` shape
 */

const included = (rows: ReturnType<typeof runEmbedDecision>['rankedLenders']) =>
  rows.filter((r): r is IncludedLender => r.included);
const excluded = (rows: ReturnType<typeof runEmbedDecision>['rankedLenders']) =>
  rows.filter((r): r is ExcludedLender => !r.included);

/** A mid-range amount every active lender's envelope admits. */
const MID_AMOUNT_CENTS = 5_000_00;

describe('runEmbedDecision — audited brand+amount projection', () => {
  it('includes only lenders that serve the requested brand (others suppressed, not GEOGRAPHY)', () => {
    // coachpay is served by lp_buzzpay_prime + lp_atlas_career_cap only.
    const { rankedLenders } = runEmbedDecision({
      amountCents: MID_AMOUNT_CENTS,
      brand: 'coachpay',
    });
    const includedIds = included(rankedLenders).map((r) => r.lenderId);
    expect(includedIds).toContain('lp_buzzpay_prime');
    expect(includedIds).toContain('lp_atlas_career_cap');

    // medpay-only / tradepay-only lenders are SUPPRESSED — they appear NOWHERE
    // (not as an excluded GEOGRAPHY row, the legacy defect ADR-0029 corrects).
    const allIds = rankedLenders.map((r) => r.lenderId);
    expect(allIds).not.toContain('lp_helia_medical'); // medpay-only
    expect(allIds).not.toContain('lp_kestrel'); // tradepay-only
    // No excluded rows carry a GEOGRAPHY brand-suppression artefact.
    expect(excluded(rankedLenders).every((r) => r.regBReasonCode !== 'GEOGRAPHY')).toBe(true);
  });

  it('emits an honest LOAN_AMOUNT_TOO_SMALL adverse_action when below a lender min', () => {
    // lp_summit_premier min is $2,000.00; a $1,000.00 medpay request is below it
    // but above other lenders' mins, so summit is excluded (not suppressed).
    const { rankedLenders } = runEmbedDecision({ amountCents: 1_000_00, brand: 'medpay' });
    const summit = excluded(rankedLenders).find((r) => r.lenderId === 'lp_summit_premier');
    expect(summit).toBeDefined();
    expect(summit?.regBReasonCode).toBe('LOAN_AMOUNT_TOO_SMALL');
    expect(summit?.reasonCode).toBe('amount_below_min');
  });

  it('emits an honest LOAN_AMOUNT_TOO_LARGE adverse_action when above a lender max', () => {
    // lp_atlas_career_cap max is $25,000.00; a $40,000.00 coachpay request
    // exceeds it but is within buzzpay's $80k max.
    const { rankedLenders } = runEmbedDecision({ amountCents: 40_000_00, brand: 'coachpay' });
    const atlas = excluded(rankedLenders).find((r) => r.lenderId === 'lp_atlas_career_cap');
    expect(atlas?.regBReasonCode).toBe('LOAN_AMOUNT_TOO_LARGE');
    expect(atlas?.reasonCode).toBe('amount_above_max');
  });

  it('returns an empty list when the amount is outside the program envelope', () => {
    // Program cap is $100,000 ($10,000,000 cents). $200,000 exceeds it.
    const { rankedLenders } = runEmbedDecision({ amountCents: 20_000_000, brand: 'medpay' });
    expect(rankedLenders).toEqual([]);
  });

  it('included rows carry the consumer-facing wire shape (no propensity discrimination)', () => {
    const { rankedLenders } = runEmbedDecision({ amountCents: MID_AMOUNT_CENTS, brand: 'medpay' });
    const inc = included(rankedLenders);
    expect(inc.length).toBeGreaterThan(0);
    for (const row of inc) {
      // estimatedAprBps is the lender's own band floor — the honest best-case.
      const lender = SAMPLE_LENDERS.find((l) => l.id === row.lenderId)!;
      expect(row.estimatedAprBps).toBe(lender.apr_band_bps.min);
      expect(row.estimatedMaxCents).toBe(Math.min(MID_AMOUNT_CENTS, lender.max_amount_cents));
      // No tier ⇒ neutral propensity; never surfaced, never the sort key.
      expect(row.propensityScore).toBe(0);
      expect(row.rank).toBeGreaterThanOrEqual(1);
    }
  });

  it('included rows are ordered lowest-APR-first, deterministically', () => {
    const { rankedLenders } = runEmbedDecision({ amountCents: MID_AMOUNT_CENTS, brand: 'medpay' });
    const aprs = included(rankedLenders).map((r) => r.estimatedAprBps);
    expect(aprs).toEqual([...aprs].sort((a, b) => a - b));
    // Deterministic: a second run is deeply equal.
    const again = runEmbedDecision({ amountCents: MID_AMOUNT_CENTS, brand: 'medpay' });
    expect(again.rankedLenders).toEqual(rankedLenders);
  });

  it('serialises without leaking a fabricated tier or state', () => {
    const json = JSON.stringify(
      runEmbedDecision({ amountCents: MID_AMOUNT_CENTS, brand: 'medpay' }),
    );
    expect(json).not.toContain('tier_mismatch');
    expect(json).not.toContain('"state"');
    expect(json).not.toContain('"tier"');
  });

  it('handles every brand without throwing (adversarial brand sweep)', () => {
    const brands: Brand[] = ['medpay', 'tradepay', 'coachpay', 'direct'];
    for (const brand of brands) {
      expect(() => runEmbedDecision({ amountCents: MID_AMOUNT_CENTS, brand })).not.toThrow();
    }
  });
});
