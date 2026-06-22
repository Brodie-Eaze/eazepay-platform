import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  PROPENSITY_ACTIVATION_KIND,
  propensityModelRegistry,
  type DisparateImpactResult,
  type PerLenderPropensity,
  type PropensityModelRegistry,
} from './engine/index.js';
import {
  MODEL_ACTIVATION_WRITER_PORT,
  type ModelActivationWriterPort,
} from './engine/persistence.port.js';

/**
 * Model-activation control (ADR-0042) — the auditable, fail-closed seam an
 * operator uses to promote a propensity model version to ACTIVE, and the read
 * the request path uses to resolve the AUTHORITATIVE active version.
 *
 * This is the SR 11-7 change-control record an examiner asks for first: every
 * activation is a persisted, append-only `model_activations` row carrying the
 * version, the actor (who/what/when), the fairness-gate verdict it cleared, and
 * a PII-free reason. The persisted record is authoritative; the
 * `PROPENSITY_MODEL_VERSION` env var is retained only as a break-glass override
 * (ADR-0036 incident rollback), resolved by the engine's pure
 * `resolveActiveVersion` (model-registry.ts).
 *
 * The engine stays standalone-pure (ADR-0027): this service is the only place
 * the persisted active version is read (via the port → Prisma adapter) and fed
 * to `decide()` through `RunDecisionOpts`; the engine never touches Prisma.
 */
@Injectable()
export class ModelActivationService {
  private readonly logger = new Logger(ModelActivationService.name);

  constructor(
    @Inject(MODEL_ACTIVATION_WRITER_PORT)
    private readonly writer: ModelActivationWriterPort,
    private readonly registry: PropensityModelRegistry = propensityModelRegistry,
  ) {}

  /**
   * Activate a propensity model version — append one auditable `model_activations`
   * row. FAIL-CLOSED on two invariants, mirroring `register()`
   * (model-registry.ts:80-86):
   *
   *   1. The version MUST be registered. `registry.get()` throws an
   *      `propensity_model_unknown_version` otherwise — you cannot activate a
   *      model that has not cleared registration (code review + pinned artefact).
   *   2. The fairness-gate result MUST pass. A model that failed disparate-impact
   *      testing CANNOT be activated; we refuse to write the row (a `false`
   *      verdict is never persisted, so a written row always documents a passing
   *      gate — the examiner reads the trail and sees only cleared activations).
   *
   * The fairness ratio + threshold are persisted as INTEGER ×10000 fixed point
   * (no floats, ADR-0042). Emits a structured activation log carrying the
   * version, actor, and verdict (no PII).
   */
  async activateModel(args: {
    modelVersion: string;
    actorType: string;
    actorId: string;
    fairnessGateResult: DisparateImpactResult;
    reason: string;
  }): Promise<void> {
    // (1) fail closed on an unregistered version — throws before any write.
    this.registry.get(args.modelVersion);

    // (2) fail closed on a non-passing fairness gate — refuse to persist.
    if (!args.fairnessGateResult.passes) {
      throw new Error(
        `model_activation_fairness_gate_failed: cannot activate ${args.modelVersion} — ` +
          `disparate-impact gate did not pass. Flagged groups: ` +
          `${args.fairnessGateResult.flaggedGroups.join(', ')}`,
      );
    }

    const fairnessRatioBps = ratioToBps(args.fairnessGateResult.adverseImpactRatio);
    const fairnessThresholdBps = ratioToBps(args.fairnessGateResult.threshold);

    await this.writer.activate({
      kind: PROPENSITY_ACTIVATION_KIND,
      modelVersion: args.modelVersion,
      activatedByType: args.actorType,
      activatedById: args.actorId,
      fairnessGatePassed: true,
      fairnessRatioBps,
      fairnessThresholdBps,
      fairnessFlaggedGroups: args.fairnessGateResult.flaggedGroups,
      reason: args.reason,
    });

    this.logger.log(
      {
        event: 'model_activation',
        kind: PROPENSITY_ACTIVATION_KIND,
        modelVersion: args.modelVersion,
        actorType: args.actorType,
        actorId: args.actorId,
        fairnessRatioBps,
        fairnessThresholdBps,
      },
      'propensity model activated',
    );
  }

  /**
   * The AUTHORITATIVE active propensity version from the persisted record, or
   * null when none has ever been activated (a fresh deploy → caller falls back
   * to the env override / heuristic via the engine's `resolveActiveVersion`).
   */
  async persistedActiveVersion(): Promise<string | null> {
    return this.writer.latestActiveVersion(PROPENSITY_ACTIVATION_KIND);
  }

  /**
   * Resolve the ACTIVE propensity model the request path should score with: the
   * persisted active version (authoritative), threaded into the registry's
   * `resolveActive` which applies the full resolution order (env override →
   * persisted → heuristic) and fails closed on an unregistered version. The
   * returned model carries the [0,100] integer clamp (ADR-0036).
   */
  async resolveActiveModel(): Promise<PerLenderPropensity> {
    const persistedActiveVersion = (await this.persistedActiveVersion()) ?? undefined;
    return this.registry.resolveActive({ persistedActiveVersion });
  }
}

/**
 * Convert a ratio (e.g. 0.83) to INTEGER ×10000 fixed point (8300) for durable
 * storage — no floats persisted (ADR-0042). Rounds to the nearest integer.
 */
function ratioToBps(ratio: number): number {
  return Math.round(ratio * 10_000);
}
