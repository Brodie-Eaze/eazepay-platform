import type { ConfigScoreDelta } from './config-shadow.js';

/**
 * Live champion-challenger shadow-run persistence seam (ADR-0047).
 *
 * Standalone-pure (ADR-0027): this module imports ONLY engine-internal types —
 * no `@prisma/client`, no sibling service. The Prisma binding lives in the
 * adapter (decision/shadow-run.prisma.ts), exactly as the cipher / catalog /
 * decision-repository ports bind their concrete adapters in the outer app.
 *
 * A shadow row is ANALYTICS, never the system of record: it is written
 * best-effort AFTER the served decision is durable (ADR-0033 spirit). A write
 * failure is swallowed by the runner — it must never affect the served
 * response, which already returned.
 */

/** DI token — bind to the Prisma-backed shadow-run repository when enabled. */
export const SHADOW_RUN_REPOSITORY_PORT = Symbol.for('eazepay.decision.shadowRunRepository');

/**
 * One persisted shadow run (→ decision_shadow_runs). PII-FREE by construction:
 * the join key, the champion's resolved tenant (for RLS, never request-supplied),
 * the challenger config version, the three stability booleans, the largest
 * absolute propensity move, and the per-lender integer score deltas. Carries NO
 * applicant datum — no surname/ZIP/FICO/DTI/income, no id beyond the join key.
 */
export interface ShadowRunRow {
  /** FK → decision_records.id — the champion decision this run shadowed. */
  decisionId: string;
  /** Champion's resolved tenant (RLS scope, ADR-0034). Null on the World-A path. */
  merchantId: string | null;
  /** The challenger config the candidate ran under (content digest version). */
  challengerConfigVersion: string;
  /** Same SET of included lender ids under champion + challenger. */
  includedSetStable: boolean;
  /** Identical consumer-visible ranking SEQUENCE under both. */
  orderStable: boolean;
  /** The #1 presented offer is unchanged under both. */
  topOfferStable: boolean;
  /** Largest absolute propensity move across included lenders (0 if none moved). */
  maxAbsScoreDelta: number;
  /** Per-lender propensity movement (champion → challenger), sorted by lender. */
  scoreDeltas: readonly ConfigScoreDelta[];
}

/**
 * The atomic data-access seam for shadow runs. Implemented by an in-memory
 * adapter (tests) and a Prisma adapter (apps/api when the flag is on). `record`
 * is idempotent on `decision_id` (a retried/double shadow run for one decision
 * writes at most one row) so a shadow run is safe to re-attempt.
 */
export interface ShadowRunRepositoryPort {
  /** Append one shadow run. Idempotent on decisionId. */
  record(row: ShadowRunRow): Promise<void>;
}

/**
 * In-memory ShadowRunRepositoryPort double (tests). The DB-free counterpart to
 * the Prisma adapter, mirroring `InMemoryDecisionRepository`. Idempotent on
 * decisionId (a second record for the same decision is a no-op) and supports a
 * `recordShouldThrow` failure hook so a test can prove the runner swallows a
 * persistence failure without affecting the served response.
 */
export class InMemoryShadowRunRepository implements ShadowRunRepositoryPort {
  recordShouldThrow: boolean | Error = false;
  readonly rows: ShadowRunRow[] = [];

  async record(row: ShadowRunRow): Promise<void> {
    if (this.recordShouldThrow) {
      throw this.recordShouldThrow instanceof Error
        ? this.recordShouldThrow
        : new Error('shadow_run_record_failed');
    }
    if (this.rows.some((r) => r.decisionId === row.decisionId)) return; // idempotent
    this.rows.push(row);
  }
}
