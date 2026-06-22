import { Inject, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { PrismaClient } from '@prisma/client';
import { PRISMA } from '../internal/tokens.js';
import {
  MODEL_ACTIVATION_WRITER_PORT,
  type ModelActivationWrite,
  type ModelActivationWriterPort,
} from './engine/persistence.port.js';

/**
 * Prisma-backed ModelActivationWriterPort (ADR-0042) — the persisted, AUTHORITATIVE
 * model-activation trail.
 *
 * Like DecisionPrismaRepository, writes use raw SQL (`Prisma.sql` /
 * `$executeRaw`) so this adapter compiles against the shared `@prisma/client`
 * without needing the regenerated `ModelActivation` model type — `prisma
 * generate` against the feature-branch schema is incompatible with the pnpm
 * virtual-store constraint in CI until the branch merges.
 *
 * Append-only: `activate` INSERTs a new row per activation event (a rollback is
 * a new row, never an UPDATE — the history IS the change-control trail).
 * `latestActiveVersion` reads the latest row's version for a kind, which the
 * service feeds to the engine's `resolveActiveVersion` as the source of truth.
 *
 * No RLS GUC: model activation is a PLATFORM-LEVEL operator control, not
 * tenant-scoped data (a propensity model is activated globally, ADR-0036). The
 * table carries no merchant_id and no PII.
 *
 * Exported token re-export so the module wiring has a single import site.
 */
export { MODEL_ACTIVATION_WRITER_PORT };

@Injectable()
export class ModelActivationPrismaRepository implements ModelActivationWriterPort {
  constructor(@Inject(PRISMA) private readonly prisma: PrismaClient) {}

  /**
   * Append one activation event. The fairness-gate verdict is persisted as the
   * SR 11-7 evidence the activation cleared; `activateModel()` (service) refuses
   * to call this with `fairnessGatePassed === false`, so a written row always
   * documents a passing gate. `fairnessFlaggedGroups` is a TEXT[] bound directly
   * via the tagged template (no string interpolation). Ratios are integers
   * (×10000 fixed point) — no floats persisted (ADR-0042).
   */
  async activate(write: ModelActivationWrite): Promise<void> {
    await this.prisma.$executeRaw`
      INSERT INTO model_activations (
        kind,
        model_version,
        activated_by_type,
        activated_by_id,
        fairness_gate_passed,
        fairness_ratio_bps,
        fairness_threshold_bps,
        fairness_flagged_groups,
        reason
      ) VALUES (
        ${write.kind},
        ${write.modelVersion},
        ${write.activatedByType},
        ${write.activatedById},
        ${write.fairnessGatePassed},
        ${write.fairnessRatioBps},
        ${write.fairnessThresholdBps},
        ${[...write.fairnessFlaggedGroups]}::TEXT[],
        ${write.reason}
      )
    `;
  }

  /**
   * The latest-activated model version for `kind` (the AUTHORITATIVE active
   * version), or null when none has ever been activated. `ORDER BY activated_at
   * DESC LIMIT 1` is served by the `(kind, activated_at DESC)` index.
   */
  async latestActiveVersion(kind: string): Promise<string | null> {
    const rows = await this.prisma.$queryRaw<Array<{ model_version: string }>>(Prisma.sql`
      SELECT model_version
        FROM model_activations
       WHERE kind = ${kind}
       ORDER BY activated_at DESC
       LIMIT 1
    `);
    return rows[0]?.model_version ?? null;
  }
}
