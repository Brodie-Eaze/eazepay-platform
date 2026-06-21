import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import type { CronLeaderService } from '@eazepay/service-audit';
import { LOCK_ID_LABEL_BACKFILL } from './label-backfill.job.js';

/**
 * Separate advisory-lock ID for the warehouse export cron (Fix P4).
 *
 * Previously both the label-backfill (every 15 min) and the warehouse export
 * (hourly) shared LOCK_ID_LABEL_BACKFILL (41014). That meant the hourly export
 * could block a 15-min backfill tick — or vice versa — for the full duration
 * of whichever job ran first that minute.
 *
 * Using a distinct ID (41015) lets both jobs acquire their own leader-lock
 * independently so they can overlap safely. The warehouse export already runs
 * a label pass internally before exporting, so there is no ordering dependency
 * that requires the shared lock.
 *
 * Registry: 41011 webhook dispatcher · 41012 audit drain · 41013 collection ·
 *           41014 decision-event label backfill · 41015 warehouse export ·
 *           41016 decision DLQ recovery (NEW, ADR-0037).
 */
const LOCK_ID_WAREHOUSE_EXPORT = 41015;
/**
 * Distinct advisory-lock ID for the decision DLQ recovery cron (ADR-0037). A
 * separate ID from the label-backfill / export locks so the 5-minute recovery
 * tick can acquire leadership independently and overlap safely with the other
 * DS/ML jobs (it touches `decision_dlq` only — no ordering dependency).
 */
const LOCK_ID_DLQ_RECOVERY = 41016;
import type { LabelBackfillJob } from './label-backfill.job.js';
import type { WarehouseExportJob } from './warehouse-export.job.js';
import type { DecisionDlqRecoveryWorker } from './dlq-recovery.worker.js';

/** DLQ recovery cadence — every 5 minutes. A dead-lettered decision should not
 *  wait long for a re-attempt once the database recovers. Raw cron string
 *  because @nestjs/schedule's CronExpression enum has no EVERY_5_MINUTES member
 *  between EVERY_MINUTE and EVERY_10_MINUTES. */
const DLQ_RECOVERY_CRON = '0 */5 * * * *';

// Label-backfill cadence — every 15 minutes. A raw cron string is used because
// @nestjs/schedule's CronExpression enum has no EVERY_15_MINUTES member (it
// stops at EVERY_10_MINUTES / EVERY_30_MINUTES).
const LABEL_BACKFILL_CRON = '0 */15 * * * *';

/**
 * DsPipelineScheduler — the timed trigger for the DS/ML warehouse pipeline.
 *
 * Neither {@link LabelBackfillJob} nor {@link WarehouseExportJob} ships a
 * scheduler of its own — `run()` on each is called by "whatever trigger the
 * operator chooses later" (see the warehouse-export.job.ts header). THIS is
 * that trigger. It mirrors the platform's other timed crons exactly
 * (CollectionScheduler, AuditDrainService): `@Cron` from @nestjs/schedule,
 * gated by the Postgres advisory-lock {@link CronLeaderService} so exactly one
 * replica runs the work per tick.
 *
 * Two cadences:
 *   • LABEL BACKFILL — every 15 minutes. Writes only the DB label columns (no
 *     external dependency), idempotent (`outcome_status IS NULL` guard) and
 *     bounded (batch size), so it is always safe to run.
 *   • WAREHOUSE EXPORT — hourly. Already env-gated: a no-op that logs + returns
 *     `skipped: 'not_configured'` until WAREHOUSE_EXPORT_BUCKET is set, so it
 *     ships inert in dev/CI.
 *
 * ── Ordering / label-lag (option (b), deliberate) ──────────────────────────
 * The label pass runs more often than the export so freshly-funded/declined
 * rows pick up their label promptly. But the export watermark is on
 * `created_at` (capture time), NOT label time: a decision_event is exported the
 * first hour after it is captured, which is typically BEFORE its terminal
 * outcome exists — so it exports with `outcome_status = NULL`, gets labelled
 * minutes-to-days later, and that label is NOT re-exported (no re-export cursor
 * exists; the warehouse never sees the second version).
 *
 * We accept this lag deliberately rather than add a heavier `labelled_at`
 * re-export dimension. The contract is: **the warehouse does the label-join on
 * its side** — it loads the (mutable) label off `decision_events` /
 * `decision_features_v1` directly, keyed on decision_id, NOT off the immutable
 * exported snapshot. The warehouse DDL/query-pack owns that label-join. So the
 * exported JSONL is the immutable FEATURE substrate; the label is a slowly
 * changing dimension the warehouse re-reads. The `decision_features_v1` view
 * already exposes the live label columns + a `label_funded` convenience target
 * for exactly this join.
 *
 * ── Multi-replica safety ───────────────────────────────────────────────────
 * Each tick acquires LOCK_ID_LABEL_BACKFILL (41014) via pg_try_advisory_lock;
 * a non-leader replica gets held=false and returns immediately. The whole
 * scheduler class is only REGISTERED when the env opts in (see
 * OrchestrationModule.forRoot's `dsPipelineCron` gate), so it never fires in
 * unit tests or on a non-leader replica.
 */
@Injectable()
export class DsPipelineScheduler {
  private readonly logger = new Logger(DsPipelineScheduler.name);

  constructor(
    private readonly labelBackfill: LabelBackfillJob,
    private readonly warehouseExport: WarehouseExportJob,
    private readonly cronLeader: CronLeaderService,
    private readonly dlqRecovery: DecisionDlqRecoveryWorker,
  ) {}

  /**
   * Label backfill — every 15 minutes (see LABEL_BACKFILL_CRON).
   * Advisory-lock guarded; best-effort (LabelBackfillJob.run() never throws —
   * each pass is internally caught).
   */
  @Cron(LABEL_BACKFILL_CRON)
  async runLabelBackfill(): Promise<void> {
    const lock = await this.cronLeader.tryAcquireLock(LOCK_ID_LABEL_BACKFILL);
    if (!lock.held) return;
    try {
      const result = await this.labelBackfill.run();
      if (result.labelled > 0) {
        this.logger.log({ ...result }, 'scheduled label backfill labelled rows');
      }
    } catch (err) {
      // Defensive: run() is throw-free by contract, but never let an
      // unexpected throw leak the advisory lock or crash the cron thread.
      this.logger.error({ err }, 'scheduled label backfill threw unexpectedly');
    } finally {
      await lock.releaseFn();
    }
  }

  /**
   * Warehouse export — hourly. Shares the same advisory lock so it never runs
   * concurrently with the label pass on the same replica (the label pass
   * should land before the export, though the warehouse-side label-join makes
   * strict ordering non-load-bearing — see the class header). A non-configured
   * bucket makes WarehouseExportJob.run() an inert no-op.
   */
  @Cron(CronExpression.EVERY_HOUR)
  async runWarehouseExport(): Promise<void> {
    const lock = await this.cronLeader.tryAcquireLock(LOCK_ID_WAREHOUSE_EXPORT);
    if (!lock.held) return;
    try {
      // Label first so any rows that became terminal since the last pass carry
      // their label into THIS hour's capture-time export when timing allows.
      await this.labelBackfill.run();
      const result = await this.warehouseExport.run();
      if (result.exported > 0) {
        this.logger.log(
          { exported: result.exported, objects: result.objectKeys.length },
          'scheduled warehouse export wrote rows',
        );
      }
    } catch (err) {
      this.logger.error({ err }, 'scheduled warehouse export threw unexpectedly');
    } finally {
      await lock.releaseFn();
    }
  }

  /**
   * Decision DLQ recovery — every 5 minutes (ADR-0037). Re-attempts dead-lettered
   * durable writes under their original idempotency key (idempotent: a
   * double-recovery is a no-op replay, never a second decision). Leader-gated by
   * its own advisory lock so exactly one replica drains the queue per tick.
   *
   * Emits a structured `{ alert: true, sev: 'warning', signal: 'dlq_backlog' }`
   * line when an unresolved backlog remains AFTER a recovery pass — the
   * documented Datadog metric monitor (ADR-0037) keys off that signal so a
   * sustained backlog pages rather than rotting silently. The worker itself is
   * throw-free; this handler still wraps it so an unexpected throw never leaks
   * the advisory lock.
   */
  @Cron(DLQ_RECOVERY_CRON)
  async runDlqRecovery(): Promise<void> {
    const lock = await this.cronLeader.tryAcquireLock(LOCK_ID_DLQ_RECOVERY);
    if (!lock.held) return;
    try {
      const result = await this.dlqRecovery.run();
      if (result.recovered > 0 || result.failed > 0) {
        this.logger.log(
          { examined: result.examined, recovered: result.recovered, failed: result.failed },
          'decision DLQ recovery pass complete',
        );
      }
      // Backlog alert (ADR-0037): a non-zero unresolved depth after a pass is the
      // page signal. Bounded structured context only — a COUNT, never any row PII.
      if (result.backlog > 0) {
        this.logger.error(
          {
            alert: true,
            sev: 'warning',
            signal: 'dlq_backlog',
            control: 'REL-DLQ',
            backlog: result.backlog,
            recovered: result.recovered,
            failed: result.failed,
          },
          'decision DLQ backlog non-empty after recovery pass — manual review may be required',
        );
      }
    } catch (err) {
      this.logger.error({ err }, 'scheduled decision DLQ recovery threw unexpectedly');
    } finally {
      await lock.releaseFn();
    }
  }
}
