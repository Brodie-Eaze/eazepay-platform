import { describe, expect, it } from 'vitest';
import {
  runModelChangeReleaseGate,
  ENGINE_CONFIG_V1,
  type CatalogProductFingerprint,
  type ModelChangeGateFixture,
} from '../src/decision/engine/index.js';
import {
  FAIRNESS_CATALOG,
  FAIRNESS_POPULATION,
  SCORECARD_DISPARITY_CATALOG,
  SCORECARD_DISPARITY_POPULATION,
} from './fixtures/fairness-population.js';

/**
 * ADR-0042 Part B — the model-change CI release gate. This spec IS the gate the
 * `.github/workflows/model-change-gate.yml` job runs: a model/scorecard change
 * that regresses fairness, perturbs the served outcome, or breaks replay
 * determinism FAILS this spec, which FAILS the build.
 *
 * The first test is the load-bearing launch verdict (the one CI gates on); the
 * rest prove the gate actually CATCHES each class of regression (a vacuously
 * passing gate is worse than none).
 */

/** The representative fixture the gate runs against (reuses the fairness corpus). */
const FIXTURE: ModelChangeGateFixture = {
  samples: FAIRNESS_POPULATION,
  catalog: FAIRNESS_CATALOG,
};

describe('runModelChangeReleaseGate — the enforced release verdict', () => {
  it('PASSES the current model + catalog on all three checks', () => {
    const result = runModelChangeReleaseGate(FIXTURE);

    // The build gate. If this fails, a model/scorecard change regressed one of
    // fairness / served-outcome stability / replay determinism — DO NOT SHIP.
    expect(result.passes).toBe(true);
    expect(result.failures).toEqual([]);

    expect(result.fairness.passes).toBe(true);
    expect(result.fairness.adverseImpactRatio).toBeGreaterThanOrEqual(0.8);
    expect(result.shadow.servedOutcomeStable).toBe(true);
    expect(result.replay.allReproduced).toBe(true);
    expect(result.replay.mismatchCount).toBe(0);
  });
});

describe('runModelChangeReleaseGate — catches regressions (adversarial)', () => {
  it('FAILS when the fairness four-fifths rule regresses (scorecard disparity)', () => {
    const result = runModelChangeReleaseGate({
      samples: SCORECARD_DISPARITY_POPULATION,
      catalog: SCORECARD_DISPARITY_CATALOG,
    });
    expect(result.passes).toBe(false);
    expect(result.fairness.passes).toBe(false);
    expect(result.failures.some((f) => f.startsWith('fairness_gate_failed'))).toBe(true);
    expect(result.fairness.flaggedGroups).toContain('region_low_quality');
  });

  it('FAILS when a geographic redline suppresses a region (fairness)', () => {
    const westRedlined: CatalogProductFingerprint[] = FAIRNESS_CATALOG.map((p) => ({
      ...p,
      permittedStates: ['TX', 'FL', 'GA', 'NC', 'NY', 'IL', 'OH'], // west states dropped
    }));
    const result = runModelChangeReleaseGate({
      samples: FAIRNESS_POPULATION,
      catalog: westRedlined,
    });
    expect(result.passes).toBe(false);
    expect(result.fairness.flaggedGroups).toContain('region_west');
  });

  it('FAILS the shadow check when a candidate config moves the SERVED outcome', () => {
    // A candidate config that collapses the program amount envelope knocks out
    // every product (each applicant's requested amount now exceeds the cap), so
    // the included SET diverges from the baseline — the served outcome moved.
    const candidate = {
      ...ENGINE_CONFIG_V1,
      envelope: { ...ENGINE_CONFIG_V1.envelope, maxAmountCents: '1' },
    };
    const result = runModelChangeReleaseGate(FIXTURE, { candidateConfig: candidate });
    expect(result.passes).toBe(false);
    expect(result.failures.some((f) => f.startsWith('shadow_served_outcome_moved'))).toBe(true);
  });

  it('reports a stable served outcome when candidate == baseline (self-consistent)', () => {
    const result = runModelChangeReleaseGate(FIXTURE, {
      candidateConfig: ENGINE_CONFIG_V1,
      baselineConfig: ENGINE_CONFIG_V1,
    });
    expect(result.shadow.servedOutcomeStable).toBe(true);
    expect(result.shadow.maxAbsScoreDelta).toBe(0);
  });
});
