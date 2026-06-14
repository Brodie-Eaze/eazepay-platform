import type { CanonicalPrequal } from './financials.js';
import type { EngineConfig } from './config.js';
import type { FeatureVector } from './feature-vector.js';
import { scorePropensity } from './scorer.js';

/**
 * Per-lender propensity PORT (Stage 2, World B) — the seam a DS/ML model plugs
 * into to progressively replace the heuristic propensity.
 *
 * Today the served propensity is APPLICANT-LEVEL: `scorePropensity()` produces
 * one 0..100 score from the consumer's profile, constant across lenders, and
 * `RoutingCandidate.propensity` carries it to the routing descent. That is the
 * right v1 behaviour but it cannot express "this consumer is likelier to be
 * approved at lender X than lender Y" — the discrimination World-B routing
 * wants. This port is where a per-lender model lands WITHOUT a call-site change:
 * the routing plan already keys on a per-lender propensity (routing-plan.ts),
 * so swapping the implementation behind this interface re-orders pulls with no
 * edit to the caller.
 *
 * THE FAIR-LENDING BOUNDARY (ECOA / Reg B, 12 CFR 1002.6) is inherited and
 * NON-NEGOTIABLE. A registered model may read ONLY `PropensityFeatures` —
 * which is assembled exclusively from the already-allow-listed `FeatureVector`
 * + `CanonicalPrequal` + pinned `EngineConfig`. The prohibited-basis
 * demographic block is structurally unreachable here (it is on none of those
 * inputs), so a model literally cannot consume a protected class. `lenderId`
 * is the routing dimension, never a basis for the consumer's creditworthiness.
 *
 * Determinism (ADR-0027/0028): an implementation registered for production MUST
 * be PURE — identical (features, lenderId) yields an identical score, no clock,
 * network, or randomness — so a decision replays byte-identically. The default
 * heuristic satisfies this; a learned model satisfies it by pinning its weights
 * to its `version` (the model artefact is content-addressed, like a config).
 */

/**
 * The allow-listed feature bag a per-lender model scores over. Carries three
 * already-audited shapes and NOTHING else:
 *   - `featureVector` — the flat, JSON-safe ML projection a DS model trains on
 *     (feature-vector.ts), with its own fair-lending guard.
 *   - `prequal` — the validated engine input, so the default heuristic can
 *     reproduce `scorePropensity()` byte-for-byte.
 *   - `config` — the pinned EngineConfig the decision is running under, so a
 *     model's score and the served decision share one version anchor.
 *
 * A model MUST NOT reach outside this bag for features; doing so would bypass
 * the allow-list boundary the whole engine is built around.
 */
export interface PropensityFeatures {
  prequal: CanonicalPrequal;
  config: EngineConfig;
  featureVector: FeatureVector;
}

/**
 * The contract a DS/ML model must satisfy to be registered (model-registry.ts).
 *
 *   scoreFor(features, lenderId) → integer 0..100, the P(approve) at `lenderId`
 *   version                      → the immutable model artefact id (pins weights)
 *
 * `scoreFor` MUST return an integer in [0,100] (the wire `propensityScore`
 * range) and MUST be pure + deterministic for a production registration.
 */
export interface PerLenderPropensity {
  /** P(approve at `lenderId`) for this applicant, integer 0..100. */
  scoreFor(features: PropensityFeatures, lenderId: string): number;
  /** Immutable model/version id — pins the scoring behaviour for replay. */
  readonly version: string;
}

/**
 * Version id of the default heuristic. Mirrors ENGINE_SCORER_VERSION's
 * naming so an operator can see at a glance which propensity produced a
 * decision. Bumping the scorer config does NOT bump this — the heuristic is
 * pure MECHANISM over the config (same separation as scorer.ts).
 */
export const HEURISTIC_PROPENSITY_VERSION = 'heuristic-applicant-level-v1';

/**
 * Default per-lender propensity: the UNCHANGED applicant-level heuristic.
 *
 * It IGNORES `lenderId` and returns `scorePropensity(prequal, config)
 * .propensityScore` — exactly the score the engine serves today — so
 * registering nothing leaves behaviour byte-identical. This is the safe floor:
 * until a model is registered, shadow-compared, fairness-gated, and activated,
 * every lender shares the applicant-level score and the routing descent falls
 * back to catalog priority then cost (routing-plan.ts), as it does now.
 */
export class HeuristicPerLenderPropensity implements PerLenderPropensity {
  readonly version = HEURISTIC_PROPENSITY_VERSION;

  scoreFor(features: PropensityFeatures, _lenderId: string): number {
    // Applicant-level by design: lenderId is unused. The day a per-lender model
    // is activated, the routing order changes; until then it stays constant
    // across lenders, preserving today's behaviour.
    return scorePropensity(features.prequal, features.config).propensityScore;
  }
}

/** Singleton default — registered as the ACTIVE impl until a model supplants it. */
export const HEURISTIC_PER_LENDER_PROPENSITY: PerLenderPropensity =
  new HeuristicPerLenderPropensity();
