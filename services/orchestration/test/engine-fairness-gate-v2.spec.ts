import { describe, it, expect } from 'vitest';
import { evaluateFairnessGate, type FairnessSample } from '../src/decision/engine/index.js';
import { ENGINE_CONFIG_V1, ENGINE_CONFIG_V2 } from '../src/decision/engine/config.js';
import { FAIRNESS_CATALOG, FAIRNESS_POPULATION } from './fixtures/fairness-population.js';

/**
 * v2 activation fairness gate (ADR-0029). v2 adds HighSale approvability to the
 * PROPENSITY score — but the score only RANKS offers, it never gates the OFFERS
 * disposition (aggregate.ts: offers come from eligibility + affordability). So
 * the structural fair-lending guarantee is stronger than "we tuned coefficients
 * to pass": the v2 factor is APPROVAL-RATE NEUTRAL and therefore CANNOT create
 * disparate impact in who receives credit.
 *
 * We prove it ADVERSARIALLY: correlate approvability with the region proxy on
 * purpose. If the score leaked into approval, this would manufacture a
 * four-fifths breach. It does not. This spec is the launch gate that must pass
 * before ENGINE_CONFIG_V2 is made the active config.
 */
const ADVERSARIAL_BY_REGION: Record<string, number> = {
  region_northeast: 90,
  region_south: 50,
  region_west: 15,
};

function withAdversarialApprovability(s: FairnessSample): FairnessSample {
  return {
    ...s,
    prequal: { ...s.prequal, approvabilityPct: ADVERSARIAL_BY_REGION[s.group] ?? 50 },
  };
}

const ratesByGroup = (r: { rates: ReadonlyArray<{ group: string; rate: number }> }) =>
  Object.fromEntries(r.rates.map((x) => [x.group, x.rate]));

describe('fairness gate — v2 activation (approval-neutral proof)', () => {
  it('v2 PASSES four-fifths even with approvability adversarially correlated to the region proxy', () => {
    const population = FAIRNESS_POPULATION.map(withAdversarialApprovability);
    const result = evaluateFairnessGate(population, FAIRNESS_CATALOG, {
      run: { config: ENGINE_CONFIG_V2 },
    });

    expect(result.passes).toBe(true);
    expect(result.flaggedGroups).toEqual([]);
    expect(result.adverseImpactRatio).toBeGreaterThanOrEqual(result.threshold);
    // Not vacuous: every region is still producing offers.
    for (const row of result.rates) expect(row.rate).toBeGreaterThan(0);
  });

  it('v2 is APPROVAL-RATE NEUTRAL — per-region offer rates are byte-identical to v1', () => {
    const v1 = evaluateFairnessGate(FAIRNESS_POPULATION, FAIRNESS_CATALOG, {
      run: { config: ENGINE_CONFIG_V1 },
    });
    const v2 = evaluateFairnessGate(
      FAIRNESS_POPULATION.map(withAdversarialApprovability),
      FAIRNESS_CATALOG,
      { run: { config: ENGINE_CONFIG_V2 } },
    );

    // The score re-ranks offers; it cannot change WHO gets an offer.
    expect(ratesByGroup(v2)).toEqual(ratesByGroup(v1));
    expect(v2.adverseImpactRatio).toBe(v1.adverseImpactRatio);
  });
});
