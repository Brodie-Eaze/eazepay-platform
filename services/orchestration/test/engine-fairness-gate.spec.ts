import { describe, expect, it } from 'vitest';
import {
  evaluateFairnessGate,
  type CanonicalPrequal,
  type CatalogProductFingerprint,
  type FairnessSample,
} from '../src/decision/engine/index.js';
import {
  FAIRNESS_CATALOG,
  FAIRNESS_POPULATION,
  SCORECARD_DISPARITY_CATALOG,
  SCORECARD_DISPARITY_POPULATION,
} from './fixtures/fairness-population.js';

/**
 * P7a — the ENFORCED disparate-impact gate (ADR-0029 §5). This is the
 * pre-launch fitness function: representative applicants are decided by the
 * REAL engine (runDecision → aggregateDecision), their favourable outcomes
 * are derived from the live OFFERS disposition, and the four-fifths rule is
 * applied to the per-region rates. If this spec fails, the engine MUST NOT
 * launch — the fair-lending claim is no longer evidenced.
 *
 * This is the test the gap audit (P0 #5 / ADR-0029) required: disparate-impact
 * is now wired into a runnable path, not a dangling re-export.
 */
describe('fairness gate (pre-launch disparate-impact enforcement)', () => {
  it('PASSES the four-fifths rule across the representative population', () => {
    const result = evaluateFairnessGate(FAIRNESS_POPULATION, FAIRNESS_CATALOG);

    // The launch verdict. Fails CI if any region's offer rate drops below
    // 80% of the top region's — exactly the four-fifths prima-facie signal.
    expect(result.passes).toBe(true);
    expect(result.flaggedGroups).toEqual([]);
    expect(result.adverseImpactRatio).toBeGreaterThanOrEqual(result.threshold);
    expect(result.threshold).toBe(0.8);

    // Sanity: the gate is not vacuously passing on an all-decline population.
    // Every region must actually be producing offers for the test to mean
    // anything (a 0%-everywhere population also "passes" trivially).
    for (const row of result.rates) {
      expect(row.total).toBeGreaterThan(0);
      expect(row.rate).toBeGreaterThan(0);
    }
    expect(result.rates.map((r) => r.group)).toEqual([
      'region_northeast',
      'region_south',
      'region_west',
    ]);
  });

  it('FAILS when a region is geographically redlined by the catalog', () => {
    // Adversarial fixture: a catalog NOT licensed in the west region's states.
    // The state knockout (the one honest GEOGRAPHY predicate) then suppresses
    // every offer for that region — a disparate impact the gate must catch.
    const southAndEastOnly: CatalogProductFingerprint[] = FAIRNESS_CATALOG.map((p) => ({
      ...p,
      permittedStates: ['TX', 'FL', 'GA', 'NC', 'NY', 'IL', 'OH'], // west states dropped
    }));

    const result = evaluateFairnessGate(FAIRNESS_POPULATION, southAndEastOnly);

    expect(result.passes).toBe(false);
    expect(result.flaggedGroups).toContain('region_west');
    expect(result.rates.find((r) => r.group === 'region_west')?.rate).toBe(0);
  });

  it('counts only OFFERS as favourable — a missing-income cohort is non-favourable', () => {
    // Two regions, identical credit quality, but one cohort omits income so the
    // engine fails CLOSED to INCOMPLETE (not OFFERS). The gate must NOT treat
    // INCOMPLETE as favourable, so the income-less region drops to rate 0.
    const withIncome: CanonicalPrequal = {
      tier: 'B',
      ficoBand: 700,
      dti: 0.3,
      openTradelines: 5,
      amountCents: 800_000,
      annualIncomeCents: 8_400_000,
      state: 'TX',
      brand: 'direct',
    };
    const noIncome: CanonicalPrequal = { ...withIncome, annualIncomeCents: 0 };

    const samples: FairnessSample[] = [
      ...Array.from({ length: 10 }, () => ({ group: 'has_income', prequal: withIncome })),
      ...Array.from({ length: 10 }, () => ({ group: 'no_income', prequal: noIncome })),
    ];

    // minGroupSize: 0 so the 10-person synthetic groups participate in the
    // ratio — this test is about INCOMPLETE vs OFFERS semantics, not cell-size.
    const result = evaluateFairnessGate(samples, FAIRNESS_CATALOG, { minGroupSize: 0 });
    expect(result.rates.find((r) => r.group === 'has_income')?.rate).toBe(1);
    expect(result.rates.find((r) => r.group === 'no_income')?.rate).toBe(0);
    expect(result.passes).toBe(false);
  });

  it('honours a stricter threshold override', () => {
    // The default fixture passes at 0.8; assert the override plumbs through to
    // the underlying disparateImpactGate so a tighter policy can be enforced.
    const result = evaluateFairnessGate(FAIRNESS_POPULATION, FAIRNESS_CATALOG, {
      threshold: 0.95,
    });
    expect(result.threshold).toBe(0.95);
  });
});

// ADR-0039: the gate must catch a SCORECARD-driven disparate impact, not just a
// binding knockout (e.g. a state redline). This population VARIES credit quality
// across groups (one region carries a heavier tier-D share) while holding
// GEOGRAPHY neutral — the catalog is licensed in every state. Against the
// tier-incomplete catalog the engine's `tier_mismatch` knockout suppresses the
// low-quality region's offers at a higher rate, a divergence sourced purely from
// the credit-quality (scorecard) mix. The OLD age-proxy block this replaces was
// a no-op: term is not a CanonicalPrequal field, so both cohorts decided
// byte-identically and the gate could never fail (a vacuous, misleading test).
describe('four-fifths rule — detects scorecard-driven disparate impact (ADR-0039)', () => {
  it('FAILS when one group carries a heavier worst-tier share against a tier-incomplete catalog', () => {
    const result = evaluateFairnessGate(
      SCORECARD_DISPARITY_POPULATION,
      SCORECARD_DISPARITY_CATALOG,
    );

    // The divergence is scorecard-driven (tier mix), not a geographic redline —
    // both regions share the same states. The gate must still catch it.
    expect(result.passes).toBe(false);
    expect(result.flaggedGroups).toContain('region_low_quality');

    const high = result.rates.find((r) => r.group === 'region_high_quality');
    const low = result.rates.find((r) => r.group === 'region_low_quality');
    // High-quality region: every applicant is a covered tier → full offer rate.
    expect(high?.rate).toBe(1);
    // Low-quality region: ~half are tier-D → knocked out → ~half offer rate.
    expect(low?.rate).toBeLessThan(0.8);
    expect(low?.rate).toBeGreaterThan(0); // not vacuously all-decline

    // The ratio is the low/high gap, below four-fifths.
    expect(result.adverseImpactRatio).toBeLessThan(0.8);
  });

  it('PASSES the same skewed population against a tier-COMPLETE catalog (knockout was the cause)', () => {
    // Same applicants, but now tier D has a lender too — the tier_mismatch
    // suppression disappears and both regions clear four-fifths. Proves the
    // failure above is the catalog/scorecard interaction, not a fixture artefact.
    const result = evaluateFairnessGate(SCORECARD_DISPARITY_POPULATION, FAIRNESS_CATALOG);
    expect(result.passes).toBe(true);
    expect(result.flaggedGroups).toEqual([]);
    for (const row of result.rates) expect(row.rate).toBeGreaterThan(0);
  });
});
