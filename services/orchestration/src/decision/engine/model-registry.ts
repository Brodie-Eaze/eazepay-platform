import {
  HEURISTIC_PER_LENDER_PROPENSITY,
  HEURISTIC_PROPENSITY_VERSION,
  type PerLenderPropensity,
} from './lender-propensity.port.js';
import type { DisparateImpactResult } from './disparate-impact.js';

// Re-export the port surface so a single index.ts line (this module) exposes
// both the registry AND the contract DS models implement.
export * from './lender-propensity.port.js';

/**
 * Per-lender propensity MODEL REGISTRY (Stage 2) — the controlled seam through
 * which a DS/ML model replaces the heuristic propensity.
 *
 * A propensity model is a regulated decision input (it influences which lenders
 * a consumer is routed to), so it cannot just be `new`-ed into the hot path. It
 * MUST clear a fixed promotion ladder, and this registry is what enforces the
 * ladder's invariants:
 *
 *   1. REGISTER — add the impl under an immutable `version` (the content-
 *      addressed model artefact id). Registration is code review + a pinned
 *      artefact; the impl MUST be pure + deterministic and return an integer
 *      0..100 (lender-propensity.port.ts contract). It does NOT become active.
 *
 *   2. SHADOW-COMPARE — run the candidate alongside the served propensity on
 *      real traffic and quantify the movement, REUSING `compareConfigShadow`
 *      (config-shadow.ts). The served outcome (included set, consumer-visible
 *      order, top offer) must stay STABLE; only the propensity score — i.e. the
 *      World-B PULL order — is allowed to move. An operator watches the deltas
 *      here before promoting.
 *
 *   3. FAIRNESS-GATE — the candidate's decisions must clear the four-fifths
 *      disparate-impact gate, REUSING `evaluateFairnessGate` / `disparateImpactGate`
 *      (fairness-gate.ts, disparate-impact.ts). ADR-0029 makes this a LAUNCH
 *      gate, not a backlog item: a model that fails the gate cannot be activated.
 *
 *   4. ACTIVATE — flip the ACTIVE version via env (`PROPENSITY_MODEL_VERSION`).
 *      Activation is a config change, never a code edit to the hot path, so a
 *      rollback is a single env flip back to the heuristic.
 *
 * The registry is deliberately NOT auto-wiring any of those gates — they are
 * the operator's pre-activation checklist, run via the existing pure
 * primitives. The registry's only job is to map version → impl and resolve the
 * ACTIVE one, failing CLOSED on a misconfiguration (an unknown version is a
 * deploy fault, not a per-request transient — mirror HighSaleClient).
 */

/** Env var naming the ACTIVE propensity model version (config-driven activation). */
export const PROPENSITY_MODEL_VERSION_ENV = 'PROPENSITY_MODEL_VERSION';

/**
 * The registry. Pre-seeded with ONLY the default heuristic so an unconfigured
 * deploy serves today's applicant-level behaviour. A DS model is added with
 * `register()` once it has cleared review; it is not active until the env var
 * selects it.
 */
export class PropensityModelRegistry {
  private readonly models = new Map<string, PerLenderPropensity>();

  constructor() {
    // The heuristic is pre-vetted pure mechanism (not a learned model), so it
    // bypasses the fairness gate and seeds the registry directly. The gate is
    // an invariant for DS/ML models only — requiring it here would be circular
    // (there are no outcomes to evaluate until the heuristic itself runs).
    this.models.set(HEURISTIC_PER_LENDER_PROPENSITY.version, HEURISTIC_PER_LENDER_PROPENSITY);
  }

  /**
   * Register a model under its immutable `version`. Requires a passing
   * `fairnessGateResult` — a model that failed disparate-impact testing cannot
   * be registered, let alone activated. This is a code-enforced precondition
   * (ADR-0029): the promotion ladder is not advisory.
   *
   * Throws on a duplicate version: a `version` is content-addressed (it pins
   * weights), so reusing one for a different impl would silently break replay —
   * that is a programmer error, fail closed.
   */
  register(model: PerLenderPropensity, fairnessGateResult: DisparateImpactResult): void {
    if (!fairnessGateResult.passes) {
      throw new Error(
        `model_registry_fairness_gate_failed: cannot register ${model.version} — disparate-impact gate did not pass. ` +
          `Flagged groups: ${fairnessGateResult.flaggedGroups.join(', ')}`,
      );
    }
    if (this.models.has(model.version)) {
      throw new Error(
        `propensity_model_duplicate_version: '${model.version}' is already registered; a version pins weights and must be unique`,
      );
    }
    this.models.set(model.version, model);
  }

  /** True iff a model is registered under `version`. */
  has(version: string): boolean {
    return this.models.has(version);
  }

  /** All registered versions, sorted — for an operator inventory / audit. */
  versions(): string[] {
    return [...this.models.keys()].sort();
  }

  /**
   * Resolve a specific version. Throws on an unknown version — a decision must
   * never silently fall back to a different model than the one pinned, or
   * replay and the served behaviour would diverge.
   */
  get(version: string): PerLenderPropensity {
    const model = this.models.get(version);
    if (model === undefined) {
      throw new Error(
        `propensity_model_unknown_version: '${version}' is not registered; register it (and shadow-compare + fairness-gate it) before activating`,
      );
    }
    return model;
  }

  /**
   * Resolve the ACTIVE model. The version comes from the explicit `version`
   * arg, else `PROPENSITY_MODEL_VERSION` env, else the default heuristic — so
   * an unconfigured deploy is byte-identical to today. Read at call time
   * (mirror HighSaleClient): activation is an env flip, not a restart.
   *
   * Fails CLOSED: if the env names a version that is NOT registered, this
   * throws rather than silently serving the heuristic — a misconfigured
   * activation must be loud, not a silent downgrade to a different model.
   *
   * The returned model's `scoreFor` is wrapped with a runtime clamp to
   * [0, 100] (integer). The contract says MUST return an integer 0..100, but
   * there is no compile-time enforcement on implementations; an out-of-range
   * score reaching the wire `propensityScore` field or the routing comparator
   * would corrupt the consumer-best ordering. The clamp is the call site's
   * last line of defence — it does not excuse a non-conforming implementation.
   */
  resolveActive(version?: string): PerLenderPropensity {
    const selected = version ?? process.env[PROPENSITY_MODEL_VERSION_ENV];
    const model =
      selected === undefined || selected === ''
        ? this.get(HEURISTIC_PROPENSITY_VERSION)
        : this.get(selected);

    // Wrap scoreFor with the [0,100] integer clamp at the call site so the
    // routing layer always receives a value within the wire contract range,
    // regardless of what a registered model returns.
    return {
      version: model.version,
      scoreFor(features, lenderId): number {
        const raw = model.scoreFor(features, lenderId);
        return Math.round(Math.min(100, Math.max(0, raw)));
      },
    };
  }
}

/**
 * Process-wide registry singleton. A model is added once at startup via
 * `register()`; the hot path calls `resolveActive()` per decision. Kept as a
 * module singleton (not a Nest provider) so the engine stays standalone-pure
 * and importable without the DI container (ADR-0027), exactly like the rest of
 * `engine/`.
 */
export const propensityModelRegistry = new PropensityModelRegistry();
