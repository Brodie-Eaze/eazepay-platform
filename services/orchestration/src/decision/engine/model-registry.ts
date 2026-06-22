import {
  HEURISTIC_PER_LENDER_PROPENSITY,
  HEURISTIC_PROPENSITY_VERSION,
  type PerLenderPropensity,
  type PropensityFeatures,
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
 * The `kind` discriminator for a PROPENSITY-axis activation in
 * `model_activations` (ADR-0042). The table is reusable for the config /
 * per-lender axes, keyed by this column; the latest row per kind names the
 * ACTIVE version for that axis.
 */
export const PROPENSITY_ACTIVATION_KIND = 'PROPENSITY';

/**
 * The engine-pure projection of one persisted `model_activations` row (ADR-0042).
 *
 * The engine MUST NOT import `@prisma/client` (ADR-0027), so the persistence
 * adapter maps the DB row to this plain type and the resolver below consumes it.
 * Carries NO PII — versions, actor ids, the fairness verdict, and a PII-free
 * reason string (operator contract, mirrors `decision_dlq.failure_reason`).
 */
export interface ModelActivationRecord {
  readonly kind: string;
  readonly modelVersion: string;
  readonly activatedByType: string;
  readonly activatedById: string;
  readonly fairnessGatePassed: boolean;
  /** adverse-impact ratio ×10000 (integer fixed point, no floats persisted). */
  readonly fairnessRatioBps: number;
  /** four-fifths threshold ×10000 (integer fixed point). */
  readonly fairnessThresholdBps: number;
  readonly fairnessFlaggedGroups: readonly string[];
  readonly reason: string;
  readonly activatedAt: Date;
}

/**
 * Resolve the ACTIVE propensity model version (ADR-0042), as a PURE function so
 * it is byte-deterministic and unit-testable with no IO. The persisted record
 * is the AUTHORITATIVE source of truth; the env var is retained only as a
 * break-glass override (incident-time rollback that needs no DB write).
 *
 * Resolution order (highest precedence first):
 *   1. `explicitVersion` — an explicit caller arg (tests, pinned replay).
 *   2. `envVersion`      — `PROPENSITY_MODEL_VERSION` break-glass override.
 *   3. `persistedActiveVersion` — the latest `model_activations` row (the
 *      steady-state source of truth, supplied by the service layer).
 *   4. `undefined`       — unconfigured; the caller (`resolveActive`) falls back
 *      to the heuristic, so a fresh deploy is byte-identical to today.
 *
 * Empty strings are treated as unset (an empty env var or an empty persisted
 * version is "not configured", never a version named ''), so a cleared override
 * transparently falls through to the next source.
 */
export function resolveActiveVersion(sources: {
  explicitVersion?: string;
  envVersion?: string;
  persistedActiveVersion?: string;
}): string | undefined {
  const candidates = [sources.explicitVersion, sources.envVersion, sources.persistedActiveVersion];
  for (const c of candidates) {
    if (c !== undefined && c !== '') return c;
  }
  return undefined;
}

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
   * Resolve the ACTIVE model. The version is resolved by `resolveActiveVersion`
   * (ADR-0042): the explicit `version` arg, else `PROPENSITY_MODEL_VERSION` env
   * (break-glass override), else the `persistedActiveVersion` from the latest
   * `model_activations` row (the AUTHORITATIVE source of truth, supplied by the
   * service layer), else the default heuristic — so an unconfigured deploy is
   * byte-identical to today. Read at call time (mirror HighSaleClient):
   * activation is a config change, not a restart.
   *
   * Backward-compatible: a bare string arg is the explicit version (existing
   * standalone / replay call sites are unchanged). The options form lets the
   * service feed the persisted active version without the engine touching Prisma
   * (ADR-0027 standalone-purity is preserved).
   *
   * Fails CLOSED: if the resolved version is NOT registered, this throws rather
   * than silently serving the heuristic — a misconfigured activation must be
   * loud, not a silent downgrade to a different model.
   *
   * The returned model's `scoreFor` is wrapped with a runtime clamp to
   * [0, 100] (integer). The contract says MUST return an integer 0..100, but
   * there is no compile-time enforcement on implementations; an out-of-range
   * score reaching the wire `propensityScore` field or the routing comparator
   * would corrupt the consumer-best ordering. The clamp is the call site's
   * last line of defence — it does not excuse a non-conforming implementation.
   */
  resolveActive(versionOrOpts?: string | { persistedActiveVersion?: string }): PerLenderPropensity {
    const explicitVersion = typeof versionOrOpts === 'string' ? versionOrOpts : undefined;
    const persistedActiveVersion =
      typeof versionOrOpts === 'string' ? undefined : versionOrOpts?.persistedActiveVersion;
    const selected = resolveActiveVersion({
      explicitVersion,
      envVersion: process.env[PROPENSITY_MODEL_VERSION_ENV],
      persistedActiveVersion,
    });
    const model =
      selected === undefined ? this.get(HEURISTIC_PROPENSITY_VERSION) : this.get(selected);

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

// ─────────────────────────────────────────────────────────────────────────────
// PER-LENDER TRAINED-MODEL REGISTRY (the lenderId axis)
// ─────────────────────────────────────────────────────────────────────────────
//
// `PropensityModelRegistry` above keys by `version` and answers "which ONE
// scoring impl is ACTIVE across all lenders" (the env-flip activation axis).
// This second, COMPLEMENTARY registry keys by `lenderId` and answers a
// different question: "is there a TRAINED model for THIS lender, or do we fall
// back to the linear scorer?" The two axes are independent — the version axis
// chooses the global scoring mechanism; this lender axis lets a per-lender
// trained model supplant the linear path for the lenders that have one, while
// every lender without one stays on the byte-identical linear fallback.
//
// THE BYTE-IDENTICAL INVARIANT (ADR-0028) is the whole point of this seam: an
// empty registry MUST leave every decision identical to today's linear scorer,
// so a v1 decision replays exactly. The fallback path is literally a call to
// `scorePropensity(...).propensityScore` with NO transformation — see
// `ModelBackedPropensityScorer` (propensity-scorer.ts). Registering a model for
// lender A cannot perturb lender B's score, because B never enters the model
// branch.

/**
 * The version id recorded on a decision when NO trained model was used and the
 * linear scorer produced the score. Persisted into the decision event so an
 * examiner can see at a glance that a row replays via the linear path
 * (scorer.ts), not a trained artefact. Distinct from
 * `HEURISTIC_PROPENSITY_VERSION` (which names the port's default impl) — this
 * names the FALLBACK DISPOSITION recorded per lender.
 */
export const LINEAR_FALLBACK_MODEL_VERSION = 'linear-fallback';

/**
 * A per-lender TRAINED model: a PURE function from the allow-listed feature bag
 * to a propensity score 0..100, pinned to an immutable `modelVersion`.
 *
 * `score` is the loaded artefact's scoring function. The trained weights live
 * INSIDE the closure the caller registers (loaded from the model store at
 * wire-time) — they are NEVER hardcoded in engine code. The registry only holds
 * the function; it does not know or care how the weights were produced.
 *
 * Contract (mirrors `PerLenderPropensity`, lender-propensity.port.ts):
 *   - PURE + DETERMINISTIC — no clock, network, or randomness. Identical
 *     `features` → identical score, so a decision replays byte-identically.
 *   - Reads ONLY `PropensityFeatures` (the allow-listed bag). The prohibited-
 *     basis demographic block is structurally absent from that type, so a
 *     trained model literally cannot consume a protected class (ECOA / Reg B,
 *     12 CFR 1002.6).
 *   - SHOULD return an integer 0..100; the registry clamps defensively anyway
 *     (an out-of-range artefact must never corrupt the wire score).
 */
export interface LenderModel {
  /** The lender this trained model scores for. */
  readonly lenderId: string;
  /** Immutable, content-addressed artefact id — pins the weights for replay. */
  readonly modelVersion: string;
  /** Pure scoring fn: allow-listed features → propensity 0..100. */
  score(features: PropensityFeatures): number;
}

/**
 * The per-lender trained-model registry. In-memory, mirroring the in-memory
 * persistence doubles (persistence.in-memory.ts) and the version registry
 * above: a `Map<lenderId, LenderModel>`, populated at wire-time, queried on the
 * hot path.
 *
 * It is deliberately MINIMAL and FAIL-LOUD on programmer error (duplicate
 * registration), but FAIL-SAFE on the absence path: an unregistered lender is
 * NOT an error — it is the normal byte-identical linear fallback. That
 * asymmetry is intentional. A duplicate `lenderId` registration would silently
 * shadow a pinned model and break replay, so it throws; a MISSING model is the
 * expected steady state for every lender that has not yet trained one.
 */
export class LenderModelRegistry {
  private readonly models = new Map<string, LenderModel>();

  /**
   * Register a trained model for a lender. Throws on a duplicate `lenderId`
   * (a lender has at most one active trained model; replacing it is an explicit
   * `unregister` + `register`, never a silent overwrite — overwriting would
   * change which artefact a replay resolves to).
   */
  register(model: LenderModel): void {
    if (this.models.has(model.lenderId)) {
      throw new Error(
        `lender_model_duplicate: a model is already registered for lender '${model.lenderId}'; ` +
          `unregister it before registering '${model.modelVersion}' (a lender has one pinned model)`,
      );
    }
    this.models.set(model.lenderId, model);
  }

  /** Remove a lender's model (e.g. rollback to the linear fallback). */
  unregister(lenderId: string): void {
    this.models.delete(lenderId);
  }

  /** True iff a trained model is registered for `lenderId`. */
  has(lenderId: string): boolean {
    return this.models.has(lenderId);
  }

  /**
   * The trained model for `lenderId`, or `undefined` when none is registered.
   * `undefined` is NOT an error — it is the signal to use the linear fallback.
   */
  getModel(lenderId: string): LenderModel | undefined {
    return this.models.get(lenderId);
  }

  /**
   * The model version that WILL be recorded for a decision on `lenderId`:
   * the registered model's `modelVersion`, or `LINEAR_FALLBACK_MODEL_VERSION`
   * when none is registered. The decision event records this so replay knows
   * which path produced the score (governance §5 reproducibility).
   */
  getModelVersion(lenderId: string): string {
    return this.models.get(lenderId)?.modelVersion ?? LINEAR_FALLBACK_MODEL_VERSION;
  }

  /** Lenders with a registered trained model, sorted — operator inventory. */
  registeredLenders(): string[] {
    return [...this.models.keys()].sort();
  }
}

/**
 * Process-wide per-lender trained-model registry singleton. Empty by default,
 * so an unconfigured deploy serves the byte-identical linear scorer for EVERY
 * lender. Models are added at wire-time (never hardcoded here). Module
 * singleton for the same standalone-pure reason as `propensityModelRegistry`.
 */
export const lenderModelRegistry = new LenderModelRegistry();
