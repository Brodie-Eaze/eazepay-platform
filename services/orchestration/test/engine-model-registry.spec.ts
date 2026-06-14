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
import type { DisparateImpactResult } from '../src/decision/engine/disparate-impact.js';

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

/** Passing fairness gate result — the default for test registrations. */
const GATE_PASS: DisparateImpactResult = {
  passes: true,
  adverseImpactRatio: 1,
  threshold: 0.8,
  rates: [],
  flaggedGroups: [],
};

/** Failing fairness gate result — used to test the gate enforcement. */
const GATE_FAIL: DisparateImpactResult = {
  passes: false,
  adverseImpactRatio: 0.5,
  threshold: 0.8,
  rates: [],
  flaggedGroups: ['group_x'],
};

describe('PropensityModelRegistry — registration + activation', () => {
  it('uses a registered model when it is the ACTIVE version (per-lender scores)', () => {
    const registry = new PropensityModelRegistry();
    registry.register(new FakePerLenderModel(), GATE_PASS);
    process.env[PROPENSITY_MODEL_VERSION_ENV] = FAKE_VERSION;

    const active = registry.resolveActive();
    expect(active.version).toBe(FAKE_VERSION);
    // The model discriminates per lender — proof the seam carries lenderId.
    expect(active.scoreFor(features, 'l_alpha')).toBe(91);
    expect(active.scoreFor(features, 'l_bravo')).toBe(42);
  });

  it('an explicit version arg overrides the env selection', () => {
    const registry = new PropensityModelRegistry();
    registry.register(new FakePerLenderModel(), GATE_PASS);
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
    registry.register(new FakePerLenderModel(), GATE_PASS);
    expect(() => registry.register(new FakePerLenderModel(), GATE_PASS)).toThrow(
      /propensity_model_duplicate_version/,
    );
  });

  it('cannot shadow the seeded heuristic version', () => {
    const registry = new PropensityModelRegistry();
    const collide: PerLenderPropensity = {
      version: HEURISTIC_PROPENSITY_VERSION,
      scoreFor: () => 0,
    };
    expect(() => registry.register(collide, GATE_PASS)).toThrow(
      /propensity_model_duplicate_version/,
    );
  });

  it('throws when the fairness gate did not pass — blocks registration', () => {
    const registry = new PropensityModelRegistry();
    expect(() => registry.register(new FakePerLenderModel(), GATE_FAIL)).toThrow(
      /model_registry_fairness_gate_failed/,
    );
    // Model must not be reachable after a gate failure.
    expect(registry.has(FAKE_VERSION)).toBe(false);
  });

  it('gate failure message names the flagged groups', () => {
    const registry = new PropensityModelRegistry();
    let msg = '';
    try {
      registry.register(new FakePerLenderModel(), GATE_FAIL);
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).toContain('group_x');
    expect(msg).toContain(FAKE_VERSION);
  });
});

describe('PropensityModelRegistry — resolveActive() scoreFor clamp', () => {
  /** A model that deliberately returns out-of-range values to exercise the clamp. */
  const CLAMP_VERSION = 'fake-out-of-range-v1';
  class OutOfRangeModel implements PerLenderPropensity {
    readonly version = CLAMP_VERSION;
    constructor(private readonly raw: number) {}
    scoreFor(_features: PropensityFeatures, _lenderId: string): number {
      return this.raw;
    }
  }

  it('clamps a score above 100 to 100', () => {
    const registry = new PropensityModelRegistry();
    registry.register(new OutOfRangeModel(150), GATE_PASS);
    process.env[PROPENSITY_MODEL_VERSION_ENV] = CLAMP_VERSION;
    expect(registry.resolveActive().scoreFor(features, 'l_x')).toBe(100);
    delete process.env[PROPENSITY_MODEL_VERSION_ENV];
  });

  it('clamps a negative score to 0', () => {
    const registry = new PropensityModelRegistry();
    registry.register(new OutOfRangeModel(-5), GATE_PASS);
    process.env[PROPENSITY_MODEL_VERSION_ENV] = CLAMP_VERSION;
    expect(registry.resolveActive().scoreFor(features, 'l_x')).toBe(0);
    delete process.env[PROPENSITY_MODEL_VERSION_ENV];
  });

  it('rounds a fractional score to the nearest integer', () => {
    const registry = new PropensityModelRegistry();
    registry.register(new OutOfRangeModel(72.7), GATE_PASS);
    process.env[PROPENSITY_MODEL_VERSION_ENV] = CLAMP_VERSION;
    expect(registry.resolveActive().scoreFor(features, 'l_x')).toBe(73);
    delete process.env[PROPENSITY_MODEL_VERSION_ENV];
  });

  it('passes an in-range integer through unchanged', () => {
    const registry = new PropensityModelRegistry();
    registry.register(new OutOfRangeModel(55), GATE_PASS);
    process.env[PROPENSITY_MODEL_VERSION_ENV] = CLAMP_VERSION;
    expect(registry.resolveActive().scoreFor(features, 'l_x')).toBe(55);
    delete process.env[PROPENSITY_MODEL_VERSION_ENV];
  });
});
