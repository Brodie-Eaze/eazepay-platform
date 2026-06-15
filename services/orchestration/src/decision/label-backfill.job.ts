import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { PrismaClient } from '@prisma/client';
import { PRISMA } from '../internal/tokens.js';

/**
 * LabelBackfillJob — fills the supervised-learning TARGET on `decision_events`
 * (Wave 1, DS/ML substrate).
 *
 * What it writes:
 *   The ONE later-mutable block on the otherwise append-only DecisionEvent row —
 *   the outcome label `(outcome_status, outcome_at, funded_amount_cents)`. It is
 *   keyed on `decision_id` and written ONLY by this job, NEVER by the decide
 *   path (which always writes the label NULL). The feature columns the model
 *   trains on are IMMUTABLE and this job never touches them.
 *
 * Authority boundary (matches the migration's language):
 *   The authoritative money lives in the funding ledger; the application status
 *   transitions (funded / declined / offers_presented) are the authoritative
 *   outcome. These label columns are a DENORMALISED, best-effort TRAINING copy
 *   of that outcome — they are never read back by money or compliance code. A
 *   label-write failure logs and continues; it can never mutate the ledger, the
 *   application, or the compliance DecisionRecord.
 *
 * Label source — application terminal/label-worthy state, joined back to its
 * decision_event via decision_records (decision_events.decision_id →
 * decision_records.id → application_id):
 *   • application `funded`           → outcome_status='funded',
 *                                       outcome_at=<funded decision_at>,
 *                                       funded_amount_cents=<booked offer amount>.
 *   • application `declined`         → outcome_status='declined',
 *                                       outcome_at=<decline decision_at>,
 *                                       funded_amount_cents=NULL.
 *   • application `offers_presented` whose every offer has expired and whose
 *     last decision is older than `abandonedAfterDays` (default 30)
 *                                    → outcome_status='abandoned',
 *                                       outcome_at=<latest offer expiry>.
 *     Abandonment is derived from the AUTHORITATIVE offer `expires_at` stamp
 *     plus a configurable quiet window — never invented. The detection is
 *     gated behind `abandonedEnabled` (default OFF in this iteration) so we
 *     ship funded+declined first and opt abandonment in deliberately. See the
 *     TODO on labelAbandoned() before enabling in production.
 *
 * Idempotency / watermark discipline:
 *   Every UPDATE carries `WHERE outcome_status IS NULL`, so a re-run can NEVER
 *   relabel a row that is already labelled — the first label wins and is
 *   permanent. There is no separate cursor table: the NULL guard IS the
 *   watermark. Re-running the whole job over the same data is a no-op past the
 *   first pass. Batch size is bounded so dev/CI runs stay cheap and safe.
 *
 * NO PII / fair-lending:
 *   The job reads application status + decision_id + a booked amount only, and
 *   writes status + timestamp + amount only. It writes NO consumer identifiers
 *   and NO prohibited-basis field. The label carries outcome + timestamp +
 *   amount — nothing else (12 CFR 1002.6).
 *
 * FUTURE — repayment-performance labels:
 *   `repaid` / `delinquent` / `charged_off` arrive LATER from servicing events,
 *   keyed on the SAME decision_id. `outcome_status` is a free TEXT column, so
 *   that value space is left deliberately open: a servicing-side labelling pass
 *   can overwrite a `funded` row's status when a loan reaches a terminal
 *   repayment state, or (preferably) a `_v2` label column is added. This job
 *   only fills the ORIGINATION outcome; it does not claim the repayment space.
 */

/** Rows scanned per status pass — bounds memory + keeps dev/CI runs cheap. */
const BATCH_SIZE = 1_000;

/** Default quiet window before an offers_presented app is called abandoned. */
const DEFAULT_ABANDONED_AFTER_DAYS = 30;

/**
 * Postgres advisory-lock id for the label-backfill cron. Reserved in the
 * 41xxx range (registry: apps/api/prisma/schema.prisma, above AuditOutbox, and
 * services/audit cron-leader.service.ts):
 *   41011 webhook dispatcher · 41012 audit drain · 41013 collection ·
 *   41014 decision-event label backfill (THIS job).
 */
export const LOCK_ID_LABEL_BACKFILL = 41014;

/** DI token carrying the label-backfill cron options (leader gate + tuning). */
export const LABEL_BACKFILL_OPTIONS = Symbol.for('eazepay.decision.labelBackfillOptions');

export interface LabelBackfillOptions {
  /**
   * Quiet window (days) after the last decision before an offers_presented
   * application with all offers expired is labelled `abandoned`. Default 30.
   */
  abandonedAfterDays?: number;
  /**
   * Opt-in for abandonment labelling. Default false: the job labels only
   * funded + declined until an operator enables abandonment deliberately.
   */
  abandonedEnabled?: boolean;
}

/** Structured result — counts only, no row data. */
export interface LabelBackfillResult {
  /** Total rows newly labelled this run. */
  labelled: number;
  /** New labels broken down by outcome_status. */
  byStatus: Record<string, number>;
}

@Injectable()
export class LabelBackfillJob {
  private readonly logger = new Logger(LabelBackfillJob.name);
  private readonly abandonedAfterDays: number;
  private readonly abandonedEnabled: boolean;

  constructor(
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    @Optional()
    @Inject(LABEL_BACKFILL_OPTIONS)
    options: LabelBackfillOptions | null = null,
  ) {
    this.abandonedAfterDays = options?.abandonedAfterDays ?? DEFAULT_ABANDONED_AFTER_DAYS;
    this.abandonedEnabled = options?.abandonedEnabled ?? false;
  }

  /**
   * Run all label passes. Best-effort + idempotent: each pass is independent,
   * a thrown pass is logged and the rest still run, and every write is guarded
   * by `outcome_status IS NULL` so a re-run relabels nothing.
   */
  async run(): Promise<LabelBackfillResult> {
    const byStatus: Record<string, number> = {};

    byStatus.funded = await this.safePass('funded', () => this.labelFunded());
    byStatus.declined = await this.safePass('declined', () => this.labelDeclined());
    if (this.abandonedEnabled) {
      byStatus.abandoned = await this.safePass('abandoned', () => this.labelAbandoned());
    }

    const labelled = Object.values(byStatus).reduce((a, b) => a + b, 0);
    this.logger.log({ labelled, byStatus }, 'label backfill complete');
    return { labelled, byStatus };
  }

  /**
   * Run one pass, swallowing its error so a single bad pass never wedges the
   * others (and never escalates to the caller — the cron tick stays green).
   * Returns the pass's labelled count, or 0 on failure.
   */
  private async safePass(label: string, pass: () => Promise<number>): Promise<number> {
    try {
      return await pass();
    } catch (err) {
      this.logger.error(
        { err, label },
        'label backfill pass failed — continuing (labels are best-effort training data)',
      );
      return 0;
    }
  }

  /**
   * Label decision_events for FUNDED applications.
   *
   * funded_amount_cents = the BOOKED offer's amount. The funded offer is the
   * one marked `accepted` (completeAsFunded sets offer.status='accepted' in the
   * same booking transaction); we read its amount as the denormalised training
   * label. If no accepted offer is resolvable (defensive — shouldn't happen for
   * a funded app), funded_amount_cents stays NULL rather than guessing.
   *
   * The UPDATE is keyed on (decision_id of the event) and guarded by
   * `outcome_status IS NULL` so it is idempotent and touches ONLY the 3 label
   * columns. Feature columns are never referenced.
   *
   * Fix P3: collapses up to BATCH_SIZE individual UPDATEs into a single
   * VALUES-based bulk UPDATE, eliminating N DB round-trips per pass.
   */
  private async labelFunded(): Promise<number> {
    const rows = await this.prisma.$queryRaw<
      Array<{ event_id: string; outcome_at: Date; funded_amount_cents: bigint | null }>
    >(Prisma.sql`
      SELECT
        de.id                                AS event_id,
        a.decision_at                        AS outcome_at,
        booked.amount_cents                  AS funded_amount_cents
      FROM decision_events de
      JOIN decision_records dr ON dr.id = de.decision_id
      JOIN applications a      ON a.id  = dr.application_id
      LEFT JOIN LATERAL (
        SELECT o.amount_cents
          FROM offers o
         WHERE o.application_id = a.id
           AND o.status = 'accepted'
         ORDER BY o.rank ASC
         LIMIT 1
      ) booked ON TRUE
      WHERE de.outcome_status IS NULL
        AND a.status = 'funded'
        AND a.decision_at IS NOT NULL
      LIMIT ${BATCH_SIZE}
    `);

    if (rows.length === 0) return 0;

    // Build a single VALUES-based bulk UPDATE: 3 parameters per row
    // (id::uuid, outcome_at::timestamptz, funded_amount_cents::bigint).
    // Prisma.join + Prisma.sql compose parameterised fragments safely — no
    // string interpolation of user/DB data touches the query text.
    const valueFragments = rows.map(
      (r) =>
        Prisma.sql`(${r.event_id}::uuid, ${r.outcome_at}::timestamptz, ${r.funded_amount_cents}::bigint)`,
    );

    const updated = await this.prisma.$executeRaw(Prisma.sql`
      UPDATE decision_events AS de
         SET outcome_status      = 'funded',
             outcome_at          = v.outcome_at,
             funded_amount_cents = v.funded_amount_cents
        FROM (VALUES ${Prisma.join(valueFragments)})
               AS v(id, outcome_at, funded_amount_cents)
       WHERE de.id = v.id
         AND de.outcome_status IS NULL
    `);

    return Number(updated);
  }

  /**
   * Label decision_events for DECLINED applications.
   * funded_amount_cents is always NULL for a decline.
   *
   * Fix P3: collapses up to BATCH_SIZE individual UPDATEs into a single
   * VALUES-based bulk UPDATE.
   */
  private async labelDeclined(): Promise<number> {
    const rows = await this.prisma.$queryRaw<
      Array<{ event_id: string; outcome_at: Date }>
    >(Prisma.sql`
      SELECT
        de.id           AS event_id,
        a.decision_at   AS outcome_at
      FROM decision_events de
      JOIN decision_records dr ON dr.id = de.decision_id
      JOIN applications a      ON a.id  = dr.application_id
      WHERE de.outcome_status IS NULL
        AND a.status = 'declined'
        AND a.decision_at IS NOT NULL
      LIMIT ${BATCH_SIZE}
    `);

    if (rows.length === 0) return 0;

    // 2-column VALUES join: (id::uuid, outcome_at::timestamptz).
    const valueFragments = rows.map(
      (r) => Prisma.sql`(${r.event_id}::uuid, ${r.outcome_at}::timestamptz)`,
    );

    const updated = await this.prisma.$executeRaw(Prisma.sql`
      UPDATE decision_events AS de
         SET outcome_status      = 'declined',
             outcome_at          = v.outcome_at,
             funded_amount_cents = NULL
        FROM (VALUES ${Prisma.join(valueFragments)})
               AS v(id, outcome_at)
       WHERE de.id = v.id
         AND de.outcome_status IS NULL
    `);

    return Number(updated);
  }

  /**
   * Label decision_events for ABANDONED applications — offers_presented apps
   * the consumer never acted on.
   *
   * SAFETY: abandonment is the only label NOT backed by a status transition, so
   * it is derived ONLY from authoritative facts:
   *   1. application is still `offers_presented` (never moved to booking/funded),
   *   2. EVERY offer for the application has `expires_at` in the past (the offer
   *      window — an authoritative, system-set stamp — has fully lapsed),
   *   3. the last decision is older than `abandonedAfterDays` (a quiet window so
   *      we never race a consumer who is mid-selection).
   * outcome_at = the LATEST offer expiry (the moment the last live offer died).
   *
   * TODO(servicing): when a withdrawn/expired application status is introduced
   * (currently the orchestrator leaves abandoned apps in `offers_presented`),
   * prefer that explicit status over this derived heuristic. Until then this
   * pass is gated OFF by default (abandonedEnabled) so we never invent
   * abandonment in an environment that hasn't opted in.
   */
  private async labelAbandoned(): Promise<number> {
    const cutoff = new Date(Date.now() - this.abandonedAfterDays * 24 * 60 * 60 * 1000);
    const rows = await this.prisma.$queryRaw<
      Array<{ event_id: string; outcome_at: Date }>
    >(Prisma.sql`
      SELECT
        de.id                  AS event_id,
        MAX(o.expires_at)      AS outcome_at
      FROM decision_events de
      JOIN decision_records dr ON dr.id = de.decision_id
      JOIN applications a      ON a.id  = dr.application_id
      JOIN offers o            ON o.application_id = a.id
      WHERE de.outcome_status IS NULL
        AND a.status = 'offers_presented'
        AND a.decision_at IS NOT NULL
        AND a.decision_at < ${cutoff}
      GROUP BY de.id
      HAVING MAX(o.expires_at) < now()
      LIMIT ${BATCH_SIZE}
    `);

    if (rows.length === 0) return 0;

    const valueFragments = rows.map(
      (r) => Prisma.sql`(${r.event_id}::uuid, ${r.outcome_at}::timestamptz)`,
    );

    const updated = await this.prisma.$executeRaw(Prisma.sql`
      UPDATE decision_events AS de
         SET outcome_status      = 'abandoned',
             outcome_at          = v.outcome_at,
             funded_amount_cents = NULL
        FROM (VALUES ${Prisma.join(valueFragments)})
               AS v(id, outcome_at)
       WHERE de.id = v.id
         AND de.outcome_status IS NULL
    `);

    return Number(updated);
  }
}
