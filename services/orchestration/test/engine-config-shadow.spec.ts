import { describe, it, expect } from 'vitest';
import {
  compareConfigShadow,
  type CanonicalPrequal,
  type CatalogProductFingerprint,
} from '../src/decision/engine/index.js';
import { ENGINE_CONFIG_V1, ENGINE_CONFIG_V2 } from '../src/decision/engine/config.js';

/**
 * Increment 3 — shadow-activate v2. The config-shadow comparator runs the same
 * applicant under v1 (served) and v2 (candidate) and proves the served outcome
 * is unchanged (included set, order, top offer) while quantifying the propensity
 * score movement v2 introduces. This is how an operator watches v2 on real
 * traffic BEFORE flipping it active — no served-behaviour change.
 */
// FICO kept low so base + factors stay well below the 100 ceiling — otherwise
// both configs clamp to 100 and the approvability delta is invisible.
const prequal: CanonicalPrequal = {
  tier: 'B',
  ficoBand: 440,
  dti: 0.3,
  openTradelines: 2,
  amountCents: 500_000,
  annualIncomeCents: 6_000_000,
  state: 'TX',
  brand: 'direct',
  approvabilityPct: 90,
};

const product = (id: string, priority: number): CatalogProductFingerprint => ({
  lenderProductId: `lp_${id}`,
  lenderId: id,
  tier: 'B',
  minAmountCents: '50000',
  maxAmountCents: '2000000',
  minTermMonths: 3,
  maxTermMonths: 60,
  permittedStates: ['TX', 'CA'],
  permittedBrands: [],
  enabled: true,
  priority,
});
const products = [product('l_alpha', 10), product('l_bravo', 20)];

describe('config-shadow comparator — v2 shadow activation', () => {
  it('leaves the served outcome STABLE while moving the propensity score', () => {
    const r = compareConfigShadow({
      prequal,
      products,
      primaryConfig: ENGINE_CONFIG_V1,
      shadowConfig: ENGINE_CONFIG_V2,
    });

    // Served outcome unchanged — v2 cannot alter who is offered or the order.
    expect(r.includedSetStable).toBe(true);
    expect(r.orderStable).toBe(true);
    expect(r.topOfferStable).toBe(true);

    // But v2 DID move the propensity score (90% approvability × 10 pts).
    expect(r.maxAbsScoreDelta).toBeGreaterThan(0);
    for (const d of r.scoreDeltas) expect(d.delta).toBeGreaterThan(0);
  });

  it('reports ZERO movement when shadow === primary (v1 vs v1)', () => {
    const r = compareConfigShadow({
      prequal,
      products,
      primaryConfig: ENGINE_CONFIG_V1,
      shadowConfig: ENGINE_CONFIG_V1,
    });
    expect(r.maxAbsScoreDelta).toBe(0);
    expect(r.includedSetStable).toBe(true);
    expect(r.orderStable).toBe(true);
  });

  it('a thin file (no approvability) shows zero movement even under v2', () => {
    const r = compareConfigShadow({
      prequal: { ...prequal, approvabilityPct: null },
      products,
      primaryConfig: ENGINE_CONFIG_V1,
      shadowConfig: ENGINE_CONFIG_V2,
    });
    expect(r.maxAbsScoreDelta).toBe(0);
  });
});
