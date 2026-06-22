import { runDecision } from './decide.js';
import { aggregateDecision } from './aggregate.js';
import { evaluateFairnessGate, type FairnessSample } from './fairness-gate.js';
import { compareConfigShadow } from './config-shadow.js';
import { replayDecision } from './replay.js';
import { buildDurableBasis, projectAggregated } from './persistence.js';
import { ENGINE_CONFIG_V1, type EngineConfig } from './config.js';
import type { CatalogProductFingerprint } from './snapshot.js';
import type { CanonicalPrequal } from './financials.js';
import type { DecideRequest } from './wire.js';

/**
 * Model-change CI release gate (ADR-0042 Part B).
 *
 * The promotion ladder's `shadow → fairness` rungs and ADR-0028's replay
 * invariant were enforced in code (`register()` throws on a failed gate,
 * model-registry.ts:80-86) and asserted by specs, but nothing FAILED THE BUILD
 * when a model/scorecard change regressed them. This module composes the three
 * existing pure primitives into ONE verdict the CI job runs and fails on:
 *
 *   1. FAIRNESS — `evaluateFairnessGate` over a representative fixture must pass
 *      the four-fifths disparate-impact rule (ADR-0029 §5). Surfaces the in-code
 *      throw as an enforced build gate.
 *   2. SHADOW — `compareConfigShadow` must keep the SERVED outcome stable across
 *      the candidate config: same included set, same consumer-visible order,
 *      same top offer. Only the propensity score (World-B PULL order) may move.
 *   3. REPLAY — `replayDecision` must reproduce each fixture decision
 *      byte-identically (fingerprint match, no field mismatches).
 *
 * Standalone-pure (ADR-0027): deterministic engine runs + counting, no IO. The
 * same fixture + config always yields the same verdict, so the gate is itself
 * replayable — green locally == green in CI. It reuses the existing
 * fairness/shadow/replay primitives; it introduces NO new fairness math.
 */

/** A representative fixture: tagged samples + the catalog to decide against. */
export interface ModelChangeGateFixture {
  /** Representative applicants, each tagged with a monitoring group (proxy bucket). */
  samples: readonly FairnessSample[];
  /** The catalog snapshot the fixture decides against. */
  catalog: readonly CatalogProductFingerprint[];
}

export interface ModelChangeGateOptions {
  /**
   * The candidate config to shadow-compare against `baselineConfig`. When equal
   * (the default — both ENGINE_CONFIG_V1) the shadow check proves the gate is
   * self-consistent; a model-change PR passes the candidate config here.
   */
  candidateConfig?: EngineConfig;
  /** The currently-served config (defaults to ENGINE_CONFIG_V1). */
  baselineConfig?: EngineConfig;
  /** Four-fifths threshold; lower only with a documented rationale (ADR-0029). */
  fairnessThreshold?: number;
  /** Minimum group size for the disparate-impact ratio (default 30). */
  fairnessMinGroupSize?: number;
}

export interface ModelChangeGateResult {
  /** True iff all three checks pass — the CI build proceeds. */
  passes: boolean;
  /** PII-free failure descriptions (one per failed check); empty on pass. */
  failures: string[];
  /** The four-fifths verdict (adverse-impact ratio + flagged groups). */
  fairness: { passes: boolean; adverseImpactRatio: number; flaggedGroups: string[] };
  /** The served-outcome stability verdict across the candidate config. */
  shadow: { servedOutcomeStable: boolean; maxAbsScoreDelta: number };
  /** The replay-determinism verdict over the fixture. */
  replay: { allReproduced: boolean; mismatchCount: number };
}

/** Fixed decision time so a clock difference never shows as a replay mismatch. */
const FIXED_DECIDED_AT_ISO = '2026-01-01T00:00:00.000Z';

/**
 * Run the composed model-change release gate over a fixture. Returns a
 * structured verdict; the CI entry exits non-zero when `passes` is false. Never
 * throws on a regression — a regression is the SIGNAL, reported in `failures`
 * (a thrown engine error would mask which check failed).
 */
export function runModelChangeReleaseGate(
  fixture: ModelChangeGateFixture,
  opts: ModelChangeGateOptions = {},
): ModelChangeGateResult {
  const baselineConfig = opts.baselineConfig ?? ENGINE_CONFIG_V1;
  const candidateConfig = opts.candidateConfig ?? ENGINE_CONFIG_V1;
  const failures: string[] = [];

  // 1 ── FAIRNESS: four-fifths over the representative fixture (ADR-0029 §5).
  const fairnessResult = evaluateFairnessGate(fixture.samples, fixture.catalog, {
    threshold: opts.fairnessThreshold,
    minGroupSize: opts.fairnessMinGroupSize,
    run: { config: candidateConfig },
  });
  if (!fairnessResult.passes) {
    failures.push(
      `fairness_gate_failed: adverse-impact ratio ${fairnessResult.adverseImpactRatio.toFixed(3)} ` +
        `< threshold ${fairnessResult.threshold}; flagged groups: ` +
        `${fairnessResult.flaggedGroups.join(', ')}`,
    );
  }

  // 2 ── SHADOW: the SERVED outcome must stay stable across the candidate config.
  let shadowStable = true;
  let maxAbsScoreDelta = 0;
  for (const sample of fixture.samples) {
    const shadow = compareConfigShadow({
      prequal: sample.prequal,
      products: fixture.catalog,
      primaryConfig: baselineConfig,
      shadowConfig: candidateConfig,
    });
    maxAbsScoreDelta = Math.max(maxAbsScoreDelta, shadow.maxAbsScoreDelta);
    if (!shadow.includedSetStable || !shadow.orderStable || !shadow.topOfferStable) {
      shadowStable = false;
      failures.push(
        `shadow_served_outcome_moved: a candidate-config decision changed the served ` +
          `result (includedSetStable=${shadow.includedSetStable}, ` +
          `orderStable=${shadow.orderStable}, topOfferStable=${shadow.topOfferStable})`,
      );
      break; // one moved decision is enough to fail; don't spam per-sample lines.
    }
  }

  // 3 ── REPLAY: every fixture decision must reproduce byte-identically (ADR-0028).
  let allReproduced = true;
  let mismatchCount = 0;
  for (const sample of fixture.samples) {
    const basis = buildFixtureBasis(sample.prequal, fixture.catalog, candidateConfig);
    const replay = replayDecision({ basis, products: fixture.catalog, config: candidateConfig });
    if (!replay.matches) {
      allReproduced = false;
      mismatchCount += 1;
    }
  }
  if (!allReproduced) {
    failures.push(
      `replay_determinism_regressed: ${mismatchCount} of ${fixture.samples.length} ` +
        `fixture decisions did not reproduce byte-identically`,
    );
  }

  return {
    passes: failures.length === 0,
    failures,
    fairness: {
      passes: fairnessResult.passes,
      adverseImpactRatio: fairnessResult.adverseImpactRatio,
      flaggedGroups: fairnessResult.flaggedGroups,
    },
    shadow: { servedOutcomeStable: shadowStable, maxAbsScoreDelta },
    replay: { allReproduced, mismatchCount },
  };
}

/**
 * Build a DurableBasis the same way the persistence core does, so the replay
 * check exercises the real decision pipeline. A synthetic applicationId is used
 * — the basis carries no real PII (the fixture prequals are synthetic).
 */
function buildFixtureBasis(
  prequal: CanonicalPrequal,
  catalog: readonly CatalogProductFingerprint[],
  config: EngineConfig,
) {
  const request: DecideRequest = { applicationId: 'app_model_change_gate', ...prequal };
  const runResult = runDecision(prequal, catalog, { config, mlaCovered: false });
  const projected = projectAggregated(aggregateDecision(prequal, runResult));
  return buildDurableBasis({
    request,
    runResult,
    projected,
    mlaCovered: false,
    decidedAtIso: FIXED_DECIDED_AT_ISO,
  }).basis;
}
