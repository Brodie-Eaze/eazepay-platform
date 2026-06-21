import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import {
  BASIS_CIPHER_PORT,
  DECISION_REPOSITORY_PORT,
  DECISION_METRICS_PORT,
  type BasisCipherPort,
  type DecisionMetricsPort,
  type DecisionRepositoryPort,
  type DurableDecisionWrite,
  type RecoverableDlqRow,
} from './engine/index.js';

/**
 * DecisionDlqRecoveryWorker (ADR-0037).
 *
 * `decision_dlq` was write-only: `persistence.ts` seals an encrypted
 * `DurableDecisionWrite` into it when a durable decision write fails (ADR-0033),
 * and the table carries `attempts` / `last_attempt_at` / `resolved_at` columns
 * built for recovery — but nothing read it. A row that dead-letters during an
 * Aurora failover sat there forever and the decision was lost unless the client
 * happened to retry under the same derived key.
 *
 * This worker closes that gap. For each unresolved, in-window, under-cap row it:
 *   1. Decrypts the bundle ciphertext through {@link BasisCipherPort.open} under
 *      the row's own AAD (`entity:'decision_dlq'`). The §615(a) basis INSIDE the
 *      bundle stays sealed — recovery never widens PII exposure, never logs the
 *      decrypted bundle.
 *   2. Rehydrates the Date fields (canonicalJson serialised them to ISO strings)
 *      and re-attempts `repository.persist(write)` under the SAME derived
 *      idempotency key. We do NOT re-run the engine — the write is already fully
 *      built, so the recovered decision is byte-identical by construction.
 *   3. On success → markDlqResolved + `dlq_writes_total{outcome:"recovered"}`.
 *      On a unique/PK collision the original write already landed → also a
 *      resolve (idempotent, ADR-0033). On any other failure → bumpDlqAttempt +
 *      `dlq_writes_total{outcome:"recover_failed"}`, left for the next tick.
 *
 * It is ADDITIVE and outcome-neutral: a successful recovery writes exactly the
 * decision the engine already computed; a double-recovery is an idempotent
 * no-op, never a second decision. The worker NEVER throws to its caller — each
 * row is independently caught so one poisoned row cannot starve the batch.
 */

/** Recovery batch + attempt-cap tuning. Conservative defaults; bounded work per tick. */
export const DLQ_RECOVERY_BATCH_SIZE = 50;
export const DLQ_RECOVERY_MAX_ATTEMPTS = 8;

export interface DlqRecoveryResult {
  /** Rows examined this run. */
  examined: number;
  /** Rows whose re-attempt (or detected prior success) resolved them. */
  recovered: number;
  /** Rows whose re-attempt failed and were left for a later tick. */
  failed: number;
  /** Unresolved, in-window DLQ depth observed AFTER this run — the backlog signal. */
  backlog: number;
}

/** Failure CLASSES recorded onto the DLQ row — never a raw error string / PII. */
type RecoveryFailureClass = 'recover_persist_failed' | 'recover_decrypt_failed';

@Injectable()
export class DecisionDlqRecoveryWorker {
  private readonly logger = new Logger(DecisionDlqRecoveryWorker.name);

  constructor(
    @Inject(DECISION_REPOSITORY_PORT) private readonly repository: DecisionRepositoryPort,
    @Inject(BASIS_CIPHER_PORT) private readonly cipher: BasisCipherPort,
    @Optional()
    @Inject(DECISION_METRICS_PORT)
    private readonly metrics?: DecisionMetricsPort,
  ) {}

  /**
   * Process one recovery batch. Throw-free by contract: the caller (the
   * leader-gated scheduler) wraps it too, but each row is independently caught
   * so a single poisoned row never starves the rest of the batch.
   */
  async run(): Promise<DlqRecoveryResult> {
    // Adapters that predate recovery (shadow doubles) omit the read method —
    // nothing to recover, ship inert.
    if (!this.repository.listRecoverableDlq) {
      return { examined: 0, recovered: 0, failed: 0, backlog: 0 };
    }

    const rows = await this.repository.listRecoverableDlq({
      limit: DLQ_RECOVERY_BATCH_SIZE,
      maxAttempts: DLQ_RECOVERY_MAX_ATTEMPTS,
    });

    let recovered = 0;
    let failed = 0;
    for (const row of rows) {
      const outcome = await this.recoverOne(row);
      if (outcome === 'recovered') recovered += 1;
      else failed += 1;
    }

    const backlog = this.repository.countUnresolvedDlq
      ? await this.repository.countUnresolvedDlq().catch(() => rows.length)
      : rows.length - recovered;

    return { examined: rows.length, recovered, failed, backlog };
  }

  /**
   * Recover a single dead-letter. Returns `'recovered'` when the decision is now
   * durable (a fresh re-attempt OR a detected prior success), `'failed'`
   * otherwise. Never throws.
   */
  private async recoverOne(row: RecoverableDlqRow): Promise<'recovered' | 'failed'> {
    let write: DurableDecisionWrite;
    try {
      write = await this.decryptBundle(row);
    } catch (err) {
      // Decrypt failure is a hard, non-retryable corruption signal — bump so it
      // eventually exhausts the cap and stops being re-examined, but never log
      // the ciphertext or any decrypted material.
      await this.recordFailure(row, 'recover_decrypt_failed', err);
      return 'failed';
    }

    try {
      await this.repository.persist(write);
      await this.resolve(row);
      return 'recovered';
    } catch (err) {
      // A unique/PK collision means the original write already landed (a racing
      // client retry, or a prior recovery) — the decision IS durable, so this is
      // a SUCCESS for recovery purposes: resolve the row idempotently.
      if (isAlreadyPersisted(err)) {
        await this.resolve(row);
        return 'recovered';
      }
      await this.recordFailure(row, 'recover_persist_failed', err);
      return 'failed';
    }
  }

  /**
   * Decrypt the sealed bundle and rehydrate it into a DurableDecisionWrite. The
   * bundle was sealed as `canonicalJson(write)` (ADR-0033), which serialises
   * Date fields to ISO-8601 strings — so we revive the four Date columns the
   * repository's INSERTs bind as timestamps. The basis ciphertext inside the
   * bundle is itself an opaque envelope and is passed through untouched (never
   * re-decrypted here).
   */
  private async decryptBundle(row: RecoverableDlqRow): Promise<DurableDecisionWrite> {
    const plaintext = await this.cipher.open(row.ciphertext, {
      entity: 'decision_dlq',
      applicationId: row.applicationId ?? '',
      idempotencyKey: row.idempotencyKey,
    });
    const parsed = JSON.parse(plaintext) as DurableDecisionWrite;
    return reviveDates(parsed);
  }

  private async resolve(row: RecoverableDlqRow): Promise<void> {
    if (this.repository.markDlqResolved) {
      await this.repository.markDlqResolved(row.id);
    }
    this.safeMetric(() => this.metrics?.recordDlqWrite({ outcome: 'recovered' }));
  }

  private async recordFailure(
    row: RecoverableDlqRow,
    failureClass: RecoveryFailureClass,
    err: unknown,
  ): Promise<void> {
    if (this.repository.bumpDlqAttempt) {
      await this.repository.bumpDlqAttempt(row.id, failureClass).catch(() => {
        /* best-effort — never let a bookkeeping write mask the recovery loop */
      });
    }
    this.safeMetric(() => {
      this.metrics?.recordDlqWrite({ outcome: 'recover_failed' });
      this.metrics?.recordFailure({ stage: 'dlq' });
    });
    // Log the failure CLASS + the error, NEVER the bundle / its decrypted body.
    this.logger.error(
      { dlqId: row.id, failureClass, attempts: row.attempts, err },
      'decision DLQ recovery re-attempt failed; left for a later tick',
    );
  }

  /** A metric emit must never break the recovery loop. */
  private safeMetric(fn: () => void): void {
    try {
      fn();
    } catch {
      /* swallowed — telemetry is best-effort */
    }
  }
}

/**
 * Detect the "row already exists" signal from a Prisma/Postgres unique or
 * primary-key violation. We match the structural shape rather than import
 * Prisma's error class (this module stays free of a hard @prisma/client type
 * dependency in the worktree). P2002 is Prisma's unique-constraint code; 23505
 * is the underlying Postgres SQLSTATE. Either means the decision_records /
 * idempotency_records row already landed — recovery succeeds.
 */
function isAlreadyPersisted(err: unknown): boolean {
  if (err === null || typeof err !== 'object') return false;
  const e = err as { code?: unknown; message?: unknown };
  if (e.code === 'P2002' || e.code === '23505') return true;
  return typeof e.message === 'string' && /duplicate key|unique constraint/i.test(e.message);
}

/**
 * The Date fields on a DurableDecisionWrite that canonicalJson serialised to
 * ISO strings and must be revived to Date before the repository binds them as
 * timestamps. Kept explicit (not a deep walk) so the revive is exactly the
 * known timestamp columns — no accidental coercion of a string that merely
 * looks like a date.
 */
function reviveDates(write: DurableDecisionWrite): DurableDecisionWrite {
  return {
    ...write,
    record: {
      ...write.record,
      offersValidUntil: new Date(write.record.offersValidUntil),
      retainUntil: new Date(write.record.retainUntil),
      decidedAt: new Date(write.record.decidedAt),
    },
    basis: {
      ...write.basis,
      retainUntil: new Date(write.basis.retainUntil),
    },
  };
}
