import { afterEach, describe, expect, it } from 'vitest';
import {
  buildFeatureVector,
  scorePropensity,
  ENGINE_CONFIG_V1,
  HeuristicPerLenderPropensity,
  HEURISTIC_PER_LENDER_PROPENSITY,
  HEURISTIC_PROPENSITY_VERSION,
  PropensityModelRegistry,
  PROPENSITY_MODEL_VERSION_ENV,
  type CanonicalPrequal,
  type PerLenderPropensity,
  type PropensityFeatures,
} from '../src/decision/engine/index.js';

/**
 * Stage 2 — per-lender propensity ML hook + model registry. These specs hold
 * the two load-bearing invariants of the seam DS models plug into:
 *
 *   1. The DEFAULT (heuristic) impl reproduces today's APPLICANT-LEVEL score
 *      byte-for-byte — so registering nothing changes nothing.
 *   2. A registered FAKE model is used the moment it is ACTIVE (env-selected),
 *      and the registry fails CLOSED on a misconfiguration rather than silently
 *      serving the heuristic.
 */

const prequal: CanonicalPrequal = {
  tier: 'B',
  ficoBand: 660,
  dti: 0.3,
  openTradelines: 4,
  amountCents: 500_000,
  annualIncomeCents: 6_000_000,
  state: 'TX',
  brand: 'direct',
  approvabilityPct: 80,
};

const features: PropensityFeatures = {
  prequal,
  config: ENGINE_CONFIG_V1,
  featureVector: buildFeatureVector(prequal),
};

afterEach(() => {
  delete process.env[PROPENSITY_MODEL_VERSION_ENV];
});

describe('HeuristicPerLenderPropensity — default reproduces today’s behaviour', () => {
  it('returns the applicant-level scorePropensity score, unchanged', () => {
    const expected = scorePropensity(prequal, ENGINE_CONFIG_V1).propensityScore;
    expect(HEURISTIC_PER_LENDER_PROPENSITY.scoreFor(features, 'l_alpha')).toBe(expected);
  });

  it('is APPLICANT-LEVEL — the score is constant across lenders (lenderId ignored)', () => {
    const a = HEURISTIC_PER_LENDER_PROPENSITY.scoreFor(features, 'l_alpha');
    const b = HEURISTIC_PER_LENDER_PROPENSITY.scoreFor(features, 'l_bravo');
    expect(a).toBe(b);
  });

  it('is deterministic — identical input yields an identical score', () => {
    const impl = new HeuristicPerLenderPropensity();
    expect(impl.scoreFor(features, 'l_x')).toBe(impl.scoreFor(features, 'l_x'));
  });

  it('carries the heuristic version id', () => {
    expect(HEURISTIC_PER_LENDER_PROPENSITY.version).toBe(HEURISTIC_PROPENSITY_VERSION);
  });
});

describe('PropensityModelRegistry — seeded with the heuristic', () => {
  it('resolves the heuristic when nothing is configured (byte-identical default)', () => {
    const registry = new PropensityModelRegistry();
    const active = registry.resolveActive();
    expect(active.version).toBe(HEURISTIC_PROPENSITY_VERSION);
    expect(active.scoreFor(features, 'l_alpha')).toBe(
      scorePropensity(prequal, ENGINE_CONFIG_V1).propensityScore,
    );
  });

  it('inventories its registered versions, sorted', () => {
    const registry = new PropensityModelRegistry();
    expect(registry.versions()).toEqual([HEURISTIC_PROPENSITY_VERSION]);
    expect(registry.has(HEURISTIC_PROPENSITY_VERSION)).toBe(true);
  });
});

/**
 * A per-lender FAKE: scores higher for one lender than another, deterministically,
 * to prove (a) a registered model is actually invoked when active and (b) the
 * per-lender dimension flows through (the heuristic cannot express this).
 */
const FAKE_VERSION = 'fake-per-lender-test-v1';
class FakePerLenderModel implements PerLenderPropensity {
  readonly version = FAKE_VERSION;
  scoreFor(_features: PropensityFeatures, lenderId: string): number {
    return lenderId === 'l_alpha' ? 91 : 42;
  }
}

describe('PropensityModelRegistry — registration + activation', () => {
  it('uses a registered model when it is the ACTIVE version (per-lender scores)', () => {
    const registry = new PropensityModelRegistry();
    registry.register(new FakePerLenderModel());
    process.env[PROPENSITY_MODEL_VERSION_ENV] = FAKE_VERSION;

    const active = registry.resolveActive();
    expect(active.version).toBe(FAKE_VERSION);
    // The model discriminates per lender — proof the seam carries lenderId.
    expect(active.scoreFor(features, 'l_alpha')).toBe(91);
    expect(active.scoreFor(features, 'l_bravo')).toBe(42);
  });

  it('an explicit version arg overrides the env selection', () => {
    const registry = new PropensityModelRegistry();
    registry.register(new FakePerLenderModel());
    process.env[PROPENSITY_MODEL_VERSION_ENV] = FAKE_VERSION;
    // Explicit arg pins the heuristic even though env names the fake.
    expect(registry.resolveActive(HEURISTIC_PROPENSITY_VERSION).version).toBe(
      HEURISTIC_PROPENSITY_VERSION,
    );
  });

  it('treats an empty env value as unconfigured → heuristic', () => {
    const registry = new PropensityModelRegistry();
    process.env[PROPENSITY_MODEL_VERSION_ENV] = '';
    expect(registry.resolveActive().version).toBe(HEURISTIC_PROPENSITY_VERSION);
  });
});

describe('PropensityModelRegistry — fails CLOSED (adversarial)', () => {
  it('throws on an unknown ACTIVE version rather than silently serving the heuristic', () => {
    const registry = new PropensityModelRegistry();
    process.env[PROPENSITY_MODEL_VERSION_ENV] = 'model-that-was-never-registered';
    expect(() => registry.resolveActive()).toThrow(/propensity_model_unknown_version/);
  });

  it('throws on get() of an unknown version', () => {
    const registry = new PropensityModelRegistry();
    expect(() => registry.get('nope')).toThrow(/propensity_model_unknown_version/);
  });

  it('throws on a duplicate version registration (a version pins weights)', () => {
    const registry = new PropensityModelRegistry();
    registry.register(new FakePerLenderModel());
    expect(() => registry.register(new FakePerLenderModel())).toThrow(
      /propensity_model_duplicate_version/,
    );
  });

  it('cannot shadow the seeded heuristic version', () => {
    const registry = new PropensityModelRegistry();
    const collide: PerLenderPropensity = {
      version: HEURISTIC_PROPENSITY_VERSION,
      scoreFor: () => 0,
    };
    expect(() => registry.register(collide)).toThrow(/propensity_model_duplicate_version/);
  });
});
