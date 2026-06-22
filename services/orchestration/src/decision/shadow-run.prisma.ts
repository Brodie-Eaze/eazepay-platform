import { Inject, Injectable } from '@nestjs/common';
import type { PrismaClient } from '@prisma/client';
import { PRISMA } from '../internal/tokens.js';
import {
  SHADOW_RUN_REPOSITORY_PORT,
  type ShadowRunRepositoryPort,
  type ShadowRunRow,
} from './engine/shadow-run.port.js';

/**
 * Prisma-backed ShadowRunRepositoryPort (ADR-0047).
 *
 * Like DecisionPrismaRepository / ModelActivationPrismaRepository, the write
 * uses raw SQL (`$executeRaw`) so this adapter compiles against the shared
 * `@prisma/client` without needing the regenerated `ShadowRun` model type —
 * `prisma generate` against the feature-branch schema is incompatible with the
 * pnpm virtual-store constraint in CI until the branch merges.
 *
 * Best-effort + idempotent: written AFTER the served decision is durable, the
 * INSERT uses `ON CONFLICT (decision_id) DO NOTHING` so a retried/double shadow
 * run writes at most one row per decision. F-002 / ADR-0034 — the INSERT runs
 * inside a transaction that first sets the per-request RLS GUC `app.current_merchant`
 * to the champion's resolved tenant (never request-supplied), so the
 * decision_shadow_runs WITH CHECK policy passes for this tenant's row.
 *
 * Exported token re-export so the module wiring has a single import site.
 */
export { SHADOW_RUN_REPOSITORY_PORT };

@Injectable()
export class ShadowRunPrismaRepository implements ShadowRunRepositoryPort {
  constructor(@Inject(PRISMA) private readonly prisma: PrismaClient) {}

  async record(row: ShadowRunRow): Promise<void> {
    const scoreDeltasJson = JSON.stringify(row.scoreDeltas);
    await this.prisma.$transaction(async (tx) => {
      // Transaction-local GUC (set_config(…, true)) — correct on a pooled
      // connection; never bleeds onto the next request on this socket. A null
      // tenant sets the empty string, the no-merchant (World A) rows.
      await (tx as PrismaClient)
        .$executeRaw`SELECT set_config('app.current_merchant', ${row.merchantId ?? ''}, true)`;
      await (tx as PrismaClient).$executeRaw`
        INSERT INTO decision_shadow_runs (
          decision_id,
          merchant_id,
          challenger_config_version,
          included_set_stable,
          order_stable,
          top_offer_stable,
          max_abs_score_delta,
          score_deltas_json
        ) VALUES (
          ${row.decisionId}::uuid,
          ${row.merchantId ?? null}::uuid,
          ${row.challengerConfigVersion},
          ${row.includedSetStable},
          ${row.orderStable},
          ${row.topOfferStable},
          ${row.maxAbsScoreDelta},
          ${scoreDeltasJson}::jsonb
        )
        ON CONFLICT (decision_id) DO NOTHING
      `;
    });
  }
}
