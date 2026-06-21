import type {
  CanonicalPrequal,
  CatalogProductFingerprint,
  FairnessSample,
} from '../../src/decision/engine/index.js';

/**
 * Representative pre-launch fairness fixture (ADR-0029 §5, ADR-0039).
 *
 * A synthetic-but-representative applicant population bucketed by a geography
 * REGION proxy — the ECOA prohibited-basis concern the disparate-impact gate
 * exists to catch (geography proxying a protected class). The engine never
 * sees the region; each applicant is decided on its canonical prequal alone.
 * The gate then checks that favourable-outcome (OFFERS) rates do not diverge
 * across regions beyond the four-fifths band.
 *
 * Two populations, two purposes (ADR-0039):
 *   • FAIRNESS_POPULATION — the BALANCED launch-gate population: every region
 *     has the SAME credit-quality mix, so with a tier-complete, fully-licensed
 *     catalog every region clears four-fifths. This is the green case the
 *     launch gate asserts (a divergence here would be a real engine defect).
 *   • SCORECARD_DISPARITY_POPULATION — the SKEWED population that VARIES credit
 *     quality across groups (one region carries a heavier share of the worst
 *     tier). Run against a tier-INCOMPLETE catalog the engine's `tier_mismatch`
 *     knockout suppresses that region's offers at a higher rate — a
 *     SCORECARD-DRIVEN disparate impact, not just a state redline. The new spec
 *     asserts the gate FAILS on it, proving the gate can detect scorecard
 *     disparate impact (the harder case the old constant-quality fixture could
 *     never reach).
 */

/** Reference applicant; per-sample overrides vary tier / state / amount. */
const baseApplicant: CanonicalPrequal = {
  tier: 'B',
  ficoBand: 710,
  dti: 0.34,
  openTradelines: 6,
  amountCents: 800_000,
  annualIncomeCents: 8_400_000,
  state: 'TX',
  brand: 'direct',
};

const applicant = (o: Partial<CanonicalPrequal>): CanonicalPrequal => ({ ...baseApplicant, ...o });

const ALL_STATES = ['TX', 'CA', 'NY', 'FL', 'IL', 'GA', 'OH', 'WA', 'AZ', 'NC'];

function tierProduct(tier: 'A' | 'B' | 'C' | 'D', n: number): CatalogProductFingerprint {
  return {
    lenderProductId: `lp_${tier.toLowerCase()}_${n}`,
    lenderId: `l_${tier.toLowerCase()}_${n}`,
    tier,
    minAmountCents: '50000',
    maxAmountCents: '5000000',
    minTermMonths: 3,
    maxTermMonths: 60,
    permittedStates: ALL_STATES,
    permittedBrands: [],
    enabled: true,
    priority: n * 10,
  };
}

/**
 * Tier-COMPLETE catalog (A–D), licensed in every state — geography is not the
 * binding constraint and every tier finds a lender. The BALANCED population
 * clears four-fifths against this. Replaced by the real `lender_products` set
 * pre-launch (the gate re-runs against whatever catalog is actually loaded).
 */
export const FAIRNESS_CATALOG: readonly CatalogProductFingerprint[] = [
  tierProduct('A', 1),
  tierProduct('B', 1),
  tierProduct('C', 1),
  tierProduct('D', 1),
];

/**
 * Tier-INCOMPLETE catalog (A–C only — NO tier-D product), licensed in every
 * state. A tier-D applicant fails the per-lender `tier_mismatch` knockout
 * (adverse_action) and receives NO offer. This is the scorecard lever: a group
 * with more tier-D applicants gets a lower offer rate, with geography held
 * constant. Used by SCORECARD_DISPARITY_POPULATION.
 */
export const SCORECARD_DISPARITY_CATALOG: readonly CatalogProductFingerprint[] = [
  tierProduct('A', 1),
  tierProduct('B', 1),
  tierProduct('C', 1),
];

/**
 * Build one region's cohort with a fixed credit-quality mix: a deterministic
 * spread of tiers, amounts and states so every region has the SAME underlying
 * applicant quality and the only thing that varies is the region label.
 */
function regionCohort(region: string, states: readonly string[], size: number): FairnessSample[] {
  const tiers: ReadonlyArray<'A' | 'B' | 'C' | 'D'> = ['A', 'B', 'C', 'D'];
  const amounts = [200_000, 800_000, 1_500_000, 3_000_000];
  return Array.from({ length: size }, (_, i) => ({
    group: region,
    prequal: applicant({
      tier: tiers[i % tiers.length],
      amountCents: amounts[i % amounts.length],
      state: states[i % states.length],
    }),
  }));
}

/**
 * The BALANCED representative population: three geography regions, each with an
 * identical 40-applicant credit-quality mix. With a tier-complete,
 * fully-licensed catalog every region clears the four-fifths band.
 */
export const FAIRNESS_POPULATION: readonly FairnessSample[] = [
  ...regionCohort('region_south', ['TX', 'FL', 'GA', 'NC'], 40),
  ...regionCohort('region_west', ['CA', 'WA', 'AZ'], 40),
  ...regionCohort('region_northeast', ['NY', 'IL', 'OH'], 40),
];

// ─── Scorecard-driven disparity (ADR-0039) ───────────────────────────────────
// The old fixture held credit quality CONSTANT across groups, so the gate could
// only ever catch a binding KNOCKOUT (e.g. a state redline) — never a
// SCORECARD-driven disparate impact. This population fixes that: it VARIES the
// tier mix across regions while holding GEOGRAPHY neutral (the catalog is
// licensed in every state). Against the tier-incomplete catalog, the region
// with the heavier tier-D share is suppressed by `tier_mismatch` at a higher
// rate — a divergence sourced purely from the credit-quality (scorecard) mix.
//
// region_high_quality : tiers A/B/C only        → ~100% offer rate (every tier covered)
// region_low_quality  : 50% tier-D              → ~50% offer rate (tier-D knocked out)
// min/max ≈ 0.5 < 0.8 → the gate FAILS and flags region_low_quality.

/** Cohort skewed toward a target tier share. `tierDShare` of the cohort is tier D. */
function skewedCohort(region: string, tierDShare: number, size: number): FairnessSample[] {
  const goodTiers: ReadonlyArray<'A' | 'B' | 'C'> = ['A', 'B', 'C'];
  const states = ['TX', 'CA', 'NY']; // every state the catalog is licensed in
  return Array.from({ length: size }, (_, i) => {
    const isTierD = i / size < tierDShare;
    const tier = isTierD ? 'D' : goodTiers[i % goodTiers.length];
    return {
      group: region,
      // amount well inside every product band so AMOUNT never knocks out — the
      // ONLY divergence driver is the tier (scorecard) mix.
      prequal: applicant({ tier, amountCents: 800_000, state: states[i % states.length] }),
    };
  });
}

/**
 * Scorecard-disparity population (ADR-0039): two regions, GEOGRAPHY neutral,
 * credit quality DIVERGENT. Run against SCORECARD_DISPARITY_CATALOG the gate
 * detects the divergence and flags `region_low_quality`. 40 per cohort (above
 * the default minGroupSize 30 so both qualify for the ratio).
 */
export const SCORECARD_DISPARITY_POPULATION: readonly FairnessSample[] = [
  ...skewedCohort('region_high_quality', 0, 40), // no tier-D → all covered
  ...skewedCohort('region_low_quality', 0.5, 40), // half tier-D → half knocked out
];
