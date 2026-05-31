/**
 * Outbox drain queue — BullMQ wiring for `lib/workers/outbox-drain.ts`.
 *
 * Unlike the webhook-inbox / provisioning / migrations queues (one job
 * per unit of work, enqueued by a producer at the moment work appears),
 * the outbox drain is a periodic SWEEP. A single repeatable job fires
 * every {@link OUTBOX_DRAIN_INTERVAL_MS} and calls
 * `processOutboxBatch()`, which claims and dispatches up to one batch of
 * `pending` `outbox_events` rows (oldest-first by `next_attempt_at`).
 *
 * Why a repeatable sweep rather than job-per-row
 * ----------------------------------------------
 * Rows are written by the transactional-outbox INSERT inside the SAME
 * Postgres txn as the business write (`lib/outbox.ts`). That write path
 * is deliberately Redis-free so a Redis outage can never block a
 * payment/business commit — which means there is no enqueue site that
 * already holds a Redis connection at write time. A repeatable job that
 * polls the durable table is the correct decoupling: Postgres is the
 * source of truth, Redis is only the scheduler.
 *
 * Concurrency is safe across multiple worker processes: the drain's
 * claim step is an atomic `UPDATE … WHERE status='pending'`, so a row
 * claimed by one tick is invisible to the next (see the claim logic in
 * `lib/workers/outbox-drain.ts`). Running the same repeatable job on N
 * worker containers therefore drains disjoint rows rather than
 * double-dispatching.
 *
 * This is the PRODUCTION half of the contract documented at the top of
 * `lib/workers/outbox-drain.ts`:
 *
 *   "BullMQ repeatable job (production): start-workers.ts schedules a
 *    repeat that calls processOutboxBatch() every N seconds."
 *
 * Until this wiring existed, `start-workers.ts` booted the provisioning,
 * migrations, and webhook workers but never scheduled the outbox drain —
 * so in any environment that wasn't manually hitting the admin tick,
 * `outbox_events` rows accumulated `pending` forever and downstream
 * effects (notifications, audit-log fan-out, payment side-effects) never
 * fired. The handler registry already exists; this file is the missing
 * scheduler + worker that turns it on.
 *
 * Mirrors the structure of `lib/queue/webhooks.ts` so the two background
 * sweeps read the same way to an operator.
 */

import { Queue, Worker, type Job } from 'bullmq';
import { getConnection } from './index';
import {
  processOutboxBatch,
  OUTBOX_CONCURRENCY,
  type ProcessOutboxResult,
} from '../workers/outbox-drain';
import { safeLog } from '../safe-log';

export const OUTBOX_QUEUE_NAME = 'outbox-drain';

/**
 * Sweep cadence. 5s is a deliberate trade: low enough that
 * disbursement / notification side-effects feel near-real-time, high
 * enough that an empty queue costs one cheap indexed scan per tick (the
 * partial index on `(status, next_attempt_at) WHERE status='pending'`
 * makes the no-work path effectively free). Overridable via
 * `OUTBOX_DRAIN_INTERVAL_MS` for load testing / tuning without a deploy.
 */
export const OUTBOX_DRAIN_INTERVAL_MS = (() => {
  const raw = process.env.OUTBOX_DRAIN_INTERVAL_MS;
  const parsed = raw ? Number.parseInt(raw, 10) : NaN;
  // Floor at 1s so a fat-fingered `0`/`50` can't pin a CPU spinning.
  return Number.isFinite(parsed) && parsed >= 1_000 ? parsed : 5_000;
})();

/**
 * Stable name for the single repeatable job. BullMQ dedupes repeatable
 * jobs by (name, repeat-options), so re-scheduling on every deploy is
 * idempotent — we never accumulate duplicate timers.
 */
const REPEAT_JOB_NAME = 'outbox-drain-tick';

let cachedQueue: Queue | null = null;

export function getOutboxQueue(): Queue {
  if (!cachedQueue) {
    cachedQueue = new Queue(OUTBOX_QUEUE_NAME, {
      connection: getConnection(),
      defaultJobOptions: {
        // The tick is self-rescheduling via `repeat`; individual tick
        // records are noise. Keep a short tail for post-mortem only.
        removeOnComplete: { count: 100 },
        removeOnFail: { count: 1_000, age: 7 * 24 * 3600 },
      },
    });
  }
  return cachedQueue;
}

/**
 * Register (idempotently) the repeatable drain tick. Call once at worker
 * boot, after {@link startOutboxDrainWorker}. Adding the same repeatable
 * (same name + `every`) is a no-op on subsequent boots, so this is safe
 * to call on every container start / redeploy.
 */
export async function scheduleOutboxDrain(): Promise<void> {
  const queue = getOutboxQueue();
  await queue.add(REPEAT_JOB_NAME, {}, { repeat: { every: OUTBOX_DRAIN_INTERVAL_MS } });
  safeLog.info({
    event: 'queue.outbox.scheduled',
    intervalMs: OUTBOX_DRAIN_INTERVAL_MS,
  });
}

/**
 * Boot the worker that runs each drain tick. The processor simply
 * delegates to `processOutboxBatch()`; all claim/dispatch/retry/dead
 * logic lives in `lib/workers/outbox-drain.ts`. Returns the Worker so
 * `start-workers.ts` can await its graceful `close()` on shutdown.
 */
export function startOutboxDrainWorker(): Worker {
  const worker = new Worker(
    OUTBOX_QUEUE_NAME,
    async (job: Job): Promise<ProcessOutboxResult> => {
      const result = await processOutboxBatch();
      // Only emit a log line when the tick actually did something, so an
      // idle queue doesn't flood logs every 5s. A non-empty batch is
      // worth a structured record (sent / retried / dead counts feed the
      // ops DLQ tile and any backlog alerting).
      if (result.scanned > 0) {
        safeLog.info({
          event: 'queue.outbox.drained',
          jobId: job.id,
          ...result,
        });
      }
      return result;
    },
    {
      connection: getConnection(),
      concurrency: OUTBOX_CONCURRENCY,
    },
  );

  worker.on('failed', (job, err) => {
    safeLog.error({
      event: 'queue.outbox.tick_failed',
      jobId: job?.id ?? 'unknown',
      attemptsMade: job?.attemptsMade ?? 0,
      error: err.message,
    });
  });

  worker.on('error', (err) => {
    safeLog.error({ event: 'queue.outbox.worker_error', error: err.message });
  });

  return worker;
}
