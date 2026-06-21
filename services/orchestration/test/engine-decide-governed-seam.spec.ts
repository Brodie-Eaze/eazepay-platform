import { afterEach, describe, expect, it } from 'vitest';
import {
  ENGINE_CONFIG_V1,
  PropensityModelRegistry,
  PROPENSITY_MODEL_VERSION_ENV,
  HEURISTIC_PROPENSITY_VERSION,
  isIncludedLender,
  runDecision,
  scorePropensity,
  type CanonicalPrequal,
  type CatalogProductFingerprint,
  type EngineConfig,
  type ExcludedLender,
  type IncludedLender,
  type PerLenderPropensity,
  type PropensityFeatures,
} from '../src/decision/engine/index.js';
import type { DisparateImpactResult } from '../src/decision/engine/disparate-impact.js';

/**
 * ADR-0036 regression — the governed propensity-model seam now GOVERNS the live
 * `decide()` scoring path (M-1). The single load-bearing claim of that change:
 * routing the score through `propensityModelRegistry.resolveActive()` instead of
 * the direct `scorePropensity(...)` call leaves the decision BYTE-IDENTICAL when
 * no model is activated — same disposition, same ranked lenders, same scores,
 * deep-equal response + snapshot. These specs are the pre/post proof that no
 * decision outcome moved while the env-flip activation ladder became real.
 */

/** Baseline applicant — mirrors the engine-decide fixture (tier B, FICO 720). */
const prequal: CanonicalPrequal = {
  tier: 'B',
  ficoBand: 720,
  dti: 0.32,
  openTradelines: 6,
  amountCents: 1_000_000,
  annualIncomeCents: 9_600_000,
  state: 'TX',
  brand: 'direct',
};

const baseProduct: CatalogProductFingerprint = {
  lenderProductId: 'lp_base',
  lenderId: 'l_base',
  tier: 'B',
  minAmountCents: '50000',
  maxAmountCents: '2000000',
  minTermMonths: 3,
  maxTermMonths: 60,
  permittedStates: ['TX', 'CA'],
  permittedBrands: [],
  enabled: true,
  priority: 10,
};
const mk = (o: Partial<CatalogProductFingerprint>): CatalogProductFingerprint => ({
  ...baseProduct,
  ...o,
});

// A catalog spanning every outcome class: two includes, brand suppression,
// state knockout, tier knockout, amount-too-large, amount-too-small, disabled.
const catalog: readonly CatalogProductFingerprint[] = [
  mk({ lenderProductId: 'lp_b1', lenderId: 'l_b1', priority: 10 }),
  mk({ lenderProductId: 'lp_b2', lenderId: 'l_b2', priority: 5 }),
  mk({ lenderProductId: 'lp_brand', lenderId: 'l_brand', permittedBrands: ['medpay'] }),
  mk({ lenderProductId: 'lp_state', lenderId: 'l_state', permittedStates: ['CA', 'NY'] }),
  mk({ lenderProductId: 'lp_tier', lenderId: 'l_tier', tier: 'A' }),
  mk({ lenderProductId: 'lp_small', lenderId: 'l_small', maxAmountCents: '500000' }),
  mk({ lenderProductId: 'lp_bigmin', lenderId: 'l_bigmin', minAmountCents: '2000000' }),
  mk({ lenderProductId: 'lp_off', lenderId: 'l_off', enabled: false }),
];

/**
 * A spread of profiles + scenarios across the full decision surface — approve,
 * thin file, every knockout, the program-cap gate, and the MLA no_offer gate —
 * so byte-identity is proven over a RANGE, not one happy path.
 */
const overCapConfig: EngineConfig = {
  ...ENGINE_CONFIG_V1,
  tiers: {
    ...ENGINE_CONFIG_V1.tiers,
    B: { ...ENGINE_CONFIG_V1.tiers.B, aprBandBps: { minBps: 3000, maxBps: 3700 } },
  },
};

type Scenario = {
  name: string;
  prequal: CanonicalPrequal;
  opts?: { mlaCovered?: boolean; config?: EngineConfig };
};

const SCENARIOS: readonly Scenario[] = [
  { name: 'baseline B (clamps to 100)', prequal },
  {
    name: 'top-tier A',
    prequal: { ...prequal, tier: 'A', ficoBand: 800, dti: 0.1, openTradelines: 12 },
  },
  {
    name: 'low-tier D',
    prequal: { ...prequal, tier: 'D', ficoBand: 580, dti: 0.55, openTradelines: 2 },
  },
  {
    name: 'thin file (null factors)',
    prequal: { ...prequal, tier: 'C', ficoBand: null, dti: null, openTradelines: null },
  },
  {
    name: 'fractional DTI half-up boundary',
    prequal: { ...prequal, dti: 0.325 },
  },
  {
    name: 'above program cap (uniform adverse action)',
    prequal: { ...prequal, amountCents: 10_000_001 },
  },
  {
    name: 'MLA-covered over the 36% cap (no_offer suppression)',
    prequal,
    opts: { mlaCovered: true, config: overCapConfig },
  },
];

const onlyIncluded = (rs: readonly (IncludedLender | ExcludedLender)[]): IncludedLender[] =>
  rs.filter(isIncludedLender);

afterEach(() => {
  delete process.env[PROPENSITY_MODEL_VERSION_ENV];
});

describe('ADR-0036 — governed seam is byte-identical to the direct scorer (no model activated)', () => {
  it('every included lender carries exactly scorePropensity(...).propensityScore', () => {
    for (const { name, prequal: p, opts } of SCENARIOS) {
      const cfg = opts?.config ?? ENGINE_CONFIG_V1;
      const expectedScore = scorePropensity(p, cfg).propensityScore;
      const included = onlyIncluded(runDecision(p, catalog, opts).response.rankedLenders);
      for (const l of included) {
        expect(l.propensityScore, `scenario=${name}/${l.lenderId}`).toBe(expectedScore);
      }
    }
  });

  it('the FULL decision (response + snapshot) is deep-equal whether the registry is default or injected', () => {
    // An injected fresh registry (also pre-seeded with only the heuristic) must
    // produce a result deep-equal to the process-default — the seam is the only
    // thing that changed, and it changes nothing.
    for (const { name, prequal: p, opts } of SCENARIOS) {
      const viaDefault = runDecision(p, catalog, opts);
      const viaInjected = runDecision(p, catalog, {
        ...opts,
        propensityRegistry: new PropensityModelRegistry(),
      });
      expect(viaInjected, `scenario=${name}`).toEqual(viaDefault);
    }
  });

  it('is deterministic — identical inputs through the governed seam yield a deeply-equal result', () => {
    for (const { name, prequal: p, opts } of SCENARIOS) {
      expect(runDecision(p, catalog, opts), `scenario=${name}`).toEqual(
        runDecision(p, catalog, opts),
      );
    }
  });

  it('the default ACTIVE model on the hot path is the seeded heuristic', () => {
    expect(new PropensityModelRegistry().resolveActive().version).toBe(
      HEURISTIC_PROPENSITY_VERSION,
    );
  });
});

/**
 * A registered FAKE applicant-level model that scores a fixed value, used ONLY
 * to PROVE the env flip governs the live decision. It is fairness-gate-passing
 * (a test fixture, never production wiring).
 */
const FAKE_VERSION = 'fake-governed-decide-v1';
const FAKE_SCORE = 37;
const GATE_PASS: DisparateImpactResult = {
  passes: true,
  adverseImpactRatio: 1,
  threshold: 0.8,
  rates: [],
  flaggedGroups: [],
};
class FakeApplicantModel implements PerLenderPropensity {
  readonly version = FAKE_VERSION;
  scoreFor(_features: PropensityFeatures, _lenderId: string): number {
    return FAKE_SCORE;
  }
}

describe('ADR-0036 — PROPENSITY_MODEL_VERSION now GOVERNS the live decision', () => {
  it('activating a registered model via env changes the propensity the runtime serves', () => {
    const registry = new PropensityModelRegistry();
    registry.register(new FakeApplicantModel(), GATE_PASS);

    // Before activation: the heuristic score (byte-identical to today).
    const heuristicScore = scorePropensity(prequal, ENGINE_CONFIG_V1).propensityScore;
    const before = onlyIncluded(
      runDecision(prequal, catalog, { propensityRegistry: registry }).response.rankedLenders,
    );
    for (const l of before) expect(l.propensityScore).toBe(heuristicScore);

    // Activate via the documented env flip — the live decision now uses it.
    process.env[PROPENSITY_MODEL_VERSION_ENV] = FAKE_VERSION;
    const after = onlyIncluded(
      runDecision(prequal, catalog, { propensityRegistry: registry }).response.rankedLenders,
    );
    expect(after.length).toBeGreaterThan(0);
    for (const l of after) expect(l.propensityScore).toBe(FAKE_SCORE);
    // The proof the seam is load-bearing: the served score actually moved.
    expect(FAKE_SCORE).not.toBe(heuristicScore);
  });

  it('fails CLOSED on the hot path when the env names an unregistered version', () => {
    process.env[PROPENSITY_MODEL_VERSION_ENV] = 'never-registered-model';
    expect(() =>
      runDecision(prequal, catalog, { propensityRegistry: new PropensityModelRegistry() }),
    ).toThrow(/propensity_model_unknown_version/);
  });
});
