import { describe, expect, it } from 'vitest';
import {
  buildFeatureVector,
  scorePropensity,
  ENGINE_CONFIG_V1,
  ENGINE_CONFIG_V2,
  LenderModelRegistry,
  LINEAR_FALLBACK_MODEL_VERSION,
  ModelBackedPropensityScorer,
  type CanonicalPrequal,
  type FeatureVector,
  type LenderModel,
  type PropensityFeatures,
} from '../src/decision/engine/index.js';

/**
 * Stage 2 — model-registry-backed propensity scorer. The single load-bearing
 * invariant of this seam: with NO trained model registered, the scorer's output
 * is BYTE-IDENTICAL to the linear `scorePropensity` (ADR-0028), so every v1
 * decision replays exactly. A registered per-lender model supplants the linear
 * path for THAT lender only; every other lender keeps the byte-identical
 * fallback.
 */

/** Baseline applicant — mirrors the engine-scorer fixture (tier B, FICO 720). */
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

const featureVector: FeatureVector = buildFeatureVector(prequal);

/**
 * A spread of profiles across tiers / thin files / DTI boundaries, so the
 * byte-identical assertion is exercised over a RANGE, not one happy path.
 */
const PROFILES: ReadonlyArray<{ name: string; prequal: CanonicalPrequal }> = [
  { name: 'baseline B', prequal },
  {
    name: 'top-tier A (clamps to 100)',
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
    name: 'high-DTI (floors penalties)',
    prequal: { ...prequal, tier: 'D', ficoBand: 600, dti: 1, openTradelines: 0 },
  },
  {
    name: 'fractional DTI half-up boundary',
    prequal: { ...prequal, dti: 0.325 },
  },
];

describe('ModelBackedPropensityScorer — byte-identical linear fallback (NO model)', () => {
  it('matches scorePropensity exactly for a RANGE of feature vectors', () => {
    const registry = new LenderModelRegistry(); // empty → every lender falls back
    const scorer = new ModelBackedPropensityScorer(registry);

    for (const { name, prequal: p } of PROFILES) {
      const fv = buildFeatureVector(p);
      const expected = scorePropensity(p, ENGINE_CONFIG_V1).propensityScore;
      const actual = scorer.score(p, ENGINE_CONFIG_V1, fv, 'any_lender');
      expect(actual.propensityScore, `profile=${name}`).toBe(expected);
      expect(actual.modelVersion, `profile=${name}`).toBe(LINEAR_FALLBACK_MODEL_VERSION);
    }
  });

  it('is byte-identical under v2 config too (config flows straight through)', () => {
    const registry = new LenderModelRegistry();
    const scorer = new ModelBackedPropensityScorer(registry);
    const p: CanonicalPrequal = { ...prequal, tier: 'C', ficoBand: 580, approvabilityPct: 90 };
    const fv = buildFeatureVector(p);
    expect(scorer.score(p, ENGINE_CONFIG_V2, fv, 'l_x').propensityScore).toBe(
      scorePropensity(p, ENGINE_CONFIG_V2).propensityScore,
    );
  });

  it('the fallback never touches the linear output (same object value)', () => {
    const registry = new LenderModelRegistry();
    const scorer = new ModelBackedPropensityScorer(registry);
    const direct = scorePropensity(prequal, ENGINE_CONFIG_V1).propensityScore;
    const viaScorer = scorer.score(prequal, ENGINE_CONFIG_V1, featureVector, 'l_a').propensityScore;
    // Not just equal — the scorer adds zero post-processing on the fallback path.
    expect(Object.is(viaScorer, direct)).toBe(true);
  });

  it('reports linear-fallback as the model version for an unregistered lender', () => {
    const scorer = new ModelBackedPropensityScorer(new LenderModelRegistry());
    expect(scorer.modelVersionFor('never_registered')).toBe(LINEAR_FALLBACK_MODEL_VERSION);
  });
});

/**
 * A REFERENCE linear-equivalent model, registered ONLY in tests (never in
 * production wiring). It reproduces the linear scorer's output, proving the
 * model PATH works without changing what the score would be — the cleanest way
 * to show the seam is sound. The "weights" here are the linear scorer itself,
 * accessed through the allow-listed feature bag (prequal + config), NOT
 * hardcoded coefficients.
 */
function makeLinearEquivalentModel(lenderId: string, modelVersion: string): LenderModel {
  return {
    lenderId,
    modelVersion,
    score(features: PropensityFeatures): number {
      return scorePropensity(features.prequal, features.config).propensityScore;
    },
  };
}

describe('ModelBackedPropensityScorer — per-lender model vs fallback', () => {
  it('lender A uses its model; lender B (unregistered) falls back — versions differ', () => {
    const registry = new LenderModelRegistry();
    // A FAKE that discriminates per lender (the linear path cannot do this),
    // so we can SEE the model ran for A.
    const fake: LenderModel = {
      lenderId: 'l_alpha',
      modelVersion: 'fake-alpha-v1',
      score: () => 91,
    };
    registry.register(fake);
    const scorer = new ModelBackedPropensityScorer(registry);

    const a = scorer.score(prequal, ENGINE_CONFIG_V1, featureVector, 'l_alpha');
    const b = scorer.score(prequal, ENGINE_CONFIG_V1, featureVector, 'l_bravo');

    // A took the model path.
    expect(a.propensityScore).toBe(91);
    expect(a.modelVersion).toBe('fake-alpha-v1');

    // B fell back, byte-identically, and its recorded version says so.
    expect(b.propensityScore).toBe(scorePropensity(prequal, ENGINE_CONFIG_V1).propensityScore);
    expect(b.modelVersion).toBe(LINEAR_FALLBACK_MODEL_VERSION);

    // The recorded versions differ accordingly.
    expect(a.modelVersion).not.toBe(b.modelVersion);
  });

  it('a linear-equivalent model reproduces the fallback score (path is sound)', () => {
    const registry = new LenderModelRegistry();
    registry.register(makeLinearEquivalentModel('l_equiv', 'linear-equiv-v1'));
    const scorer = new ModelBackedPropensityScorer(registry);

    for (const { name, prequal: p } of PROFILES) {
      const fv = buildFeatureVector(p);
      const viaModel = scorer.score(p, ENGINE_CONFIG_V1, fv, 'l_equiv');
      const viaFallback = scorer.score(p, ENGINE_CONFIG_V1, fv, 'l_unregistered');
      // Same number, but the model path stamps its own version (proving it ran).
      expect(viaModel.propensityScore, `profile=${name}`).toBe(viaFallback.propensityScore);
      expect(viaModel.modelVersion).toBe('linear-equiv-v1');
      expect(viaFallback.modelVersion).toBe(LINEAR_FALLBACK_MODEL_VERSION);
    }
  });

  it('registering a model for one lender does not perturb another lender', () => {
    const registry = new LenderModelRegistry();
    const scorer = new ModelBackedPropensityScorer(registry);
    const before = scorer.score(prequal, ENGINE_CONFIG_V1, featureVector, 'l_bravo');
    registry.register({ lenderId: 'l_alpha', modelVersion: 'm-v1', score: () => 7 });
    const after = scorer.score(prequal, ENGINE_CONFIG_V1, featureVector, 'l_bravo');
    expect(after).toEqual(before);
  });

  it('modelVersionFor reflects the registered model for that lender', () => {
    const registry = new LenderModelRegistry();
    registry.register({ lenderId: 'l_alpha', modelVersion: 'm-alpha-v3', score: () => 50 });
    const scorer = new ModelBackedPropensityScorer(registry);
    expect(scorer.modelVersionFor('l_alpha')).toBe('m-alpha-v3');
    expect(scorer.modelVersionFor('l_bravo')).toBe(LINEAR_FALLBACK_MODEL_VERSION);
  });
});

describe('ModelBackedPropensityScorer — determinism', () => {
  it('fallback: identical input twice → identical output', () => {
    const scorer = new ModelBackedPropensityScorer(new LenderModelRegistry());
    const first = scorer.score(prequal, ENGINE_CONFIG_V1, featureVector, 'l_x');
    const second = scorer.score(prequal, ENGINE_CONFIG_V1, featureVector, 'l_x');
    expect(second).toEqual(first);
  });

  it('model path: identical input twice → identical output', () => {
    const registry = new LenderModelRegistry();
    // A pure fn of the features only — the contract a production model meets.
    registry.register({
      lenderId: 'l_alpha',
      modelVersion: 'pure-v1',
      score: (f) => (f.prequal.ficoBand ?? 0) % 100,
    });
    const scorer = new ModelBackedPropensityScorer(registry);
    const first = scorer.score(prequal, ENGINE_CONFIG_V1, featureVector, 'l_alpha');
    const second = scorer.score(prequal, ENGINE_CONFIG_V1, featureVector, 'l_alpha');
    expect(second).toEqual(first);
    expect(first.propensityScore).toBe(720 % 100); // 20
  });
});

describe('ModelBackedPropensityScorer — defensive clamp on the model path', () => {
  it('clamps an above-100 model score to 100', () => {
    const registry = new LenderModelRegistry();
    registry.register({ lenderId: 'l_hi', modelVersion: 'oor-hi-v1', score: () => 150 });
    const scorer = new ModelBackedPropensityScorer(registry);
    expect(scorer.score(prequal, ENGINE_CONFIG_V1, featureVector, 'l_hi').propensityScore).toBe(
      100,
    );
  });

  it('clamps a negative model score to 0', () => {
    const registry = new LenderModelRegistry();
    registry.register({ lenderId: 'l_lo', modelVersion: 'oor-lo-v1', score: () => -5 });
    const scorer = new ModelBackedPropensityScorer(registry);
    expect(scorer.score(prequal, ENGINE_CONFIG_V1, featureVector, 'l_lo').propensityScore).toBe(0);
  });

  it('rounds a fractional model score to the nearest integer', () => {
    const registry = new LenderModelRegistry();
    registry.register({ lenderId: 'l_f', modelVersion: 'oor-frac-v1', score: () => 72.7 });
    const scorer = new ModelBackedPropensityScorer(registry);
    expect(scorer.score(prequal, ENGINE_CONFIG_V1, featureVector, 'l_f').propensityScore).toBe(73);
  });

  it('passes an in-range integer model score through unchanged', () => {
    const registry = new LenderModelRegistry();
    registry.register({ lenderId: 'l_ok', modelVersion: 'oor-ok-v1', score: () => 55 });
    const scorer = new ModelBackedPropensityScorer(registry);
    expect(scorer.score(prequal, ENGINE_CONFIG_V1, featureVector, 'l_ok').propensityScore).toBe(55);
  });
});

describe('LenderModelRegistry — registration invariants', () => {
  it('reports has() / getModel() / getModelVersion() for a registered lender', () => {
    const registry = new LenderModelRegistry();
    expect(registry.has('l_a')).toBe(false);
    expect(registry.getModel('l_a')).toBeUndefined();
    expect(registry.getModelVersion('l_a')).toBe(LINEAR_FALLBACK_MODEL_VERSION);

    registry.register({ lenderId: 'l_a', modelVersion: 'm-v1', score: () => 10 });
    expect(registry.has('l_a')).toBe(true);
    expect(registry.getModel('l_a')?.modelVersion).toBe('m-v1');
    expect(registry.getModelVersion('l_a')).toBe('m-v1');
  });

  it('throws on a duplicate lender registration (a lender has one pinned model)', () => {
    const registry = new LenderModelRegistry();
    registry.register({ lenderId: 'l_a', modelVersion: 'm-v1', score: () => 10 });
    expect(() =>
      registry.register({ lenderId: 'l_a', modelVersion: 'm-v2', score: () => 20 }),
    ).toThrow(/lender_model_duplicate/);
  });

  it('unregister falls a lender back to the linear path', () => {
    const registry = new LenderModelRegistry();
    registry.register({ lenderId: 'l_a', modelVersion: 'm-v1', score: () => 10 });
    registry.unregister('l_a');
    expect(registry.has('l_a')).toBe(false);
    expect(registry.getModelVersion('l_a')).toBe(LINEAR_FALLBACK_MODEL_VERSION);
  });

  it('inventories registered lenders, sorted', () => {
    const registry = new LenderModelRegistry();
    registry.register({ lenderId: 'l_charlie', modelVersion: 'c-v1', score: () => 1 });
    registry.register({ lenderId: 'l_alpha', modelVersion: 'a-v1', score: () => 1 });
    expect(registry.registeredLenders()).toEqual(['l_alpha', 'l_charlie']);
  });
});
