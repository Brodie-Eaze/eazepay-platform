import type {
  CanonicalPrequal,
  CatalogProductFingerprint,
  FairnessSample,
} from '../../src/decision/engine/index.js';

/**
 * Representative pre-launch fairness fixture (ADR-0029 §5).
 *
 * A synthetic-but-representative applicant population bucketed by a geography
 * REGION proxy — the ECOA prohibited-basis concern the disparate-impact gate
 * exists to catch (geography proxying a protected class). The engine never
 * sees the region; each applicant is decided on its canonical prequal alone.
 * The gate then checks that favourable-outcome (OFFERS) rates do not diverge
 * across regions beyond the four-fifths band.
 *
 * Construction rule for a HONEST gate: the credit-quality mix (tier / amount
 * fit) is held roughly constant across regions, so any rate divergence the
 * gate finds would come from the engine's predicates (e.g. a state knockout)
 * — not from the fixture baking in a different credit population per region.
 * If the catalog's state licensing were lopsided, the gate SHOULD fail; this
 * fixture's catalog is licensed in every represented state precisely so the
 * gate measures the engine, not a fixture artefact.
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

/**
 * Catalog covering tiers A–D, licensed in every state any sample uses, so
 * geography is not the binding constraint. Amount bands are wide enough that
 * the held-constant amount mix fits. This is the catalog the launch gate runs
 * against — a fixture, replaced by the real `lender_products` set pre-launch
 * (the gate re-runs against whatever catalog is actually loaded).
 */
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

export const FAIRNESS_CATALOG: readonly CatalogProductFingerprint[] = [
  tierProduct('A', 1),
  tierProduct('B', 1),
  tierProduct('C', 1),
  tierProduct('D', 1),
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
 * The representative population: three geography regions, each with an
 * identical 40-applicant credit-quality mix. With a tier-complete,
 * fully-licensed catalog every region should clear the four-fifths band.
 */
export const FAIRNESS_POPULATION: readonly FairnessSample[] = [
  ...regionCohort('region_south', ['TX', 'FL', 'GA', 'NC'], 40),
  ...regionCohort('region_west', ['CA', 'WA', 'AZ'], 40),
  ...regionCohort('region_northeast', ['NY', 'IL', 'OH'], 40),
];
