import type { CanonicalPrequal } from './financials.js';
import type { EngineConfig } from './config.js';
import type { FeatureVector } from './feature-vector.js';
import type { PropensityFeatures } from './lender-propensity.port.js';
import { LINEAR_FALLBACK_MODEL_VERSION, type LenderModelRegistry } from './model-registry.js';
import { scorePropensity } from './scorer.js';

/**
 * Model-registry-backed propensity scorer (Stage 2) — the seam that lets a
 * PER-LENDER TRAINED MODEL produce the propensity, with the linear coefficient
 * scorer (scorer.ts) as the deterministic FALLBACK.
 *
 * THE LOAD-BEARING INVARIANT (ADR-0028). When no trained model is registered
 * for a lender, the output MUST be BYTE-IDENTICAL to the current linear scorer,
 * so every v1 decision replays exactly. This class GUARANTEES that
 * structurally, not by coincidence:
 *
 *   - The fallback path is a single, unconditional call to
 *     `scorePropensity(prequal, config).propensityScore` — the EXACT call the
 *     engine makes today (see HeuristicPerLenderPropensity, lender-propensity.
 *     port.ts:95) — with NO post-processing of any kind. Same `(prequal,
 *     config)` in, same integer out, always.
 *   - The model branch is STRICTLY ADDITIVE: it is reached ONLY when
 *     `registry.getModel(lenderId)` returns a model. An empty registry means
 *     EVERY lender takes the fallback, so an unconfigured deploy is identical
 *     to today. Registering a model for lender A cannot perturb lender B's
 *     score, because B never enters the branch.
 *
 * DETERMINISM (ADR-0027/0028). No clock, no randomness, no IO on either path.
 * The linear scorer is pure integer math; a registered model's `score` is
 * contractually pure (model-registry.ts LenderModel). Same features + same
 * model version → same score, every replay.
 *
 * FAIR-LENDING (ECOA / Reg B, 12 CFR 1002.6). A model scores over
 * `PropensityFeatures` only — the allow-listed bag whose type has NO member
 * able to hold a prohibited-basis field. `lenderId` is the routing dimension,
 * never a basis for the consumer's creditworthiness. The boundary is inherited
 * from the port; this scorer adds no new input surface.
 */

/** The propensity score plus the model version that produced it (for replay). */
export interface ScoredPropensity {
  /** The wire propensity, integer 0..100. */
  propensityScore: number;
  /**
   * The model version recorded on the decision event: a trained model's
   * `modelVersion`, or `LINEAR_FALLBACK_MODEL_VERSION` ('linear-fallback')
   * when the linear scorer produced it. Lets an examiner see which path ran.
   */
  modelVersion: string;
}

/**
 * Clamp + integer-round a raw model score into the wire range [0,100]. The
 * LenderModel contract says a model SHOULD return an integer 0..100, but there
 * is no compile-time enforcement; an out-of-range artefact reaching the wire
 * `propensityScore` field or the routing comparator would corrupt the ordering.
 * This is the call site's last line of defence (mirrors
 * PropensityModelRegistry.resolveActive's clamp). It is applied ONLY to the
 * model path — the linear fallback is already integer-clamped to [0,100] inside
 * `scorePropensity`, so the fallback output is never touched here (preserving
 * byte-identical replay).
 */
function clampToWireRange(raw: number): number {
  return Math.round(Math.min(100, Math.max(0, raw)));
}

/**
 * Scores propensity for a (prequal, lender) pair, preferring a registered
 * trained model and falling back to the linear scorer byte-identically.
 *
 * Construction takes the per-lender model registry (wired in at startup,
 * empty by default). The registry holds the loaded trained models; this class
 * holds the FALLBACK + DISPATCH MECHANISM. Keeping them separate means the
 * scorer carries no model weights — exactly the standalone-pure shape the rest
 * of `engine/` follows (ADR-0027).
 */
export class ModelBackedPropensityScorer {
  constructor(private readonly registry: LenderModelRegistry) {}

  /**
   * Score the applicant's propensity at `lenderId`.
   *
   * If a trained model is registered for `lenderId`: run it over the
   * allow-listed feature bag, clamp the result to [0,100], and record its
   * `modelVersion`.
   *
   * If NOT: return `scorePropensity(prequal, config).propensityScore`
   * unchanged, recorded as `LINEAR_FALLBACK_MODEL_VERSION`. This path is
   * byte-identical to the engine's current behaviour.
   */
  score(
    prequal: CanonicalPrequal,
    config: EngineConfig,
    featureVector: FeatureVector,
    lenderId: string,
  ): ScoredPropensity {
    const model = this.registry.getModel(lenderId);

    if (model === undefined) {
      // ── FALLBACK: byte-identical to today's linear scorer. No transform. ──
      return {
        propensityScore: scorePropensity(prequal, config).propensityScore,
        modelVersion: LINEAR_FALLBACK_MODEL_VERSION,
      };
    }

    // ── MODEL PATH (strictly additive; only reached when a model exists). ──
    const features: PropensityFeatures = { prequal, config, featureVector };
    return {
      propensityScore: clampToWireRange(model.score(features)),
      modelVersion: model.modelVersion,
    };
  }

  /**
   * The model version that WILL be recorded for a decision on `lenderId`,
   * WITHOUT scoring — for callers that need to stamp the decision event up
   * front. Delegates to the registry so the two never diverge.
   */
  modelVersionFor(lenderId: string): string {
    return this.registry.getModelVersion(lenderId);
  }
}
