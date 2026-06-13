import { describe, it, expect } from 'vitest';
import { scorePropensity } from '../src/decision/engine/scorer.js';
import { ENGINE_CONFIG_V1, ENGINE_CONFIG_V2 } from '../src/decision/engine/config.js';
import type { CanonicalPrequal } from '../src/decision/engine/financials.js';

/**
 * A mid-tier profile chosen so base + FICO + DTI + tradelines stays well
 * below the 100*scoreScale clamp, leaving headroom for the approvability
 * factor to be observable (a top-tier profile would clamp and hide it).
 */
function prequal(approvabilityPct: number | null): CanonicalPrequal {
  return {
    tier: 'C',
    ficoBand: 580,
    dti: 0.3,
    openTradelines: 2,
    amountCents: 500_000,
    annualIncomeCents: 4_000_000,
    state: 'NY',
    brand: 'medpay',
    approvabilityPct,
  };
}

describe('scorer — HighSale approvability factor', () => {
  it('v2 discriminates WITHIN a tier on HighSale approvability', () => {
    const high = scorePropensity(prequal(90), ENGINE_CONFIG_V2);
    const low = scorePropensity(prequal(30), ENGINE_CONFIG_V2);
    expect(high.internalScoreScaled).toBeGreaterThan(low.internalScoreScaled);
    expect(high.contributions.some((c) => c.factor === 'highsale_approvability')).toBe(true);
  });

  it('v1 is byte-identical — same-tier profiles do NOT discriminate on approvability', () => {
    const a = scorePropensity(prequal(90), ENGINE_CONFIG_V1);
    const b = scorePropensity(prequal(30), ENGINE_CONFIG_V1);
    expect(a.internalScoreScaled).toBe(b.internalScoreScaled);
    expect(a.contributions.some((c) => c.factor === 'highsale_approvability')).toBe(false);
  });

  it('null approvability (thin file) contributes nothing under v2', () => {
    const s = scorePropensity(prequal(null), ENGINE_CONFIG_V2);
    expect(s.contributions.some((c) => c.factor === 'highsale_approvability')).toBe(false);
  });

  it('stays fixed-point — every contribution and the internal score are integers', () => {
    const s = scorePropensity(prequal(90), ENGINE_CONFIG_V2);
    for (const c of s.contributions) expect(Number.isInteger(c.deltaScaled)).toBe(true);
    expect(Number.isInteger(s.internalScoreScaled)).toBe(true);
  });
});
