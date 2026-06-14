import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { PrismaClient } from '@prisma/client';
import { OBJECT_STORAGE, type ObjectStorage } from '@eazepay/shared-utils';
import { PRISMA } from '../internal/tokens.js';
import {
  GENESIS_CURSOR,
  serializeBatch,
  type ExportableDecisionEvent,
  type ExportCursor,
} from './engine/warehouse-export.js';
import type { DecisionEventRow } from './engine/decision-event.js';

/**
 * WarehouseExportJob — env-gated DS/ML warehouse export (Wave 1).
 *
 * Exports `decision_events` rows to object storage as JSONL so a data
 * warehouse can load the training substrate. Three guards keep it inert until
 * deliberately enabled and safe to retry:
 *
 *   1. ENV-GATED: `WAREHOUSE_EXPORT_BUCKET` unset → `run()` is a no-op that
 *      logs and returns `{ exported: 0, skipped: 'not_configured' }`. The job
 *      is registered unconditionally but does nothing in environments that
 *      have not opted in (dev, CI).
 *   2. WATERMARK-BASED: reads rows with `created_at > cursor` (strictly),
 *      ordered by (created_at, id), in pages of `BATCH_SIZE`. The cursor is
 *      persisted in `export_cursors` AFTER the object write succeeds, so a
 *      crash before the write re-reads the same rows next run (no skips).
 *   3. IDEMPOTENT AT REST: the object key embeds the batch content hash
 *      (serializeBatch), so a retried export of the same rows overwrites the
 *      identical object — never appends, never double-counts.
 *
 * This is a SCAFFOLD: it has no scheduler (@Cron / BullMQ) wired — `run()` is
 * called by whatever trigger the operator chooses later. The format is JSONL,
 * not Parquet (see warehouse-export.ts header); the content-type advertises
 * `application/x-ndjson`.
 */

/** The single cursor row id — one watermark per export stream. */
const CURSOR_NAME = 'decision_events_warehouse_v1';

/** Object-key namespace within the export bucket. */
const KEY_PREFIX = 'decision-events/v1';

/** Rows per export page — bounds memory + object size. */
const BATCH_SIZE = 5_000;

export interface WarehouseExportResult {
  exported: number;
  skipped?: 'not_configured';
  /** Object keys written this run (one per page). */
  objectKeys: string[];
}

/**
 * The env the job reads. Injected as a plain token so the job stays testable
 * without importing apps/api's env module (preserves the service boundary,
 * ADR-0027).
 */
export const WAREHOUSE_EXPORT_BUCKET = Symbol.for('eazepay.decision.warehouseExportBucket');

@Injectable()
export class WarehouseExportJob {
  private readonly logger = new Logger(WarehouseExportJob.name);

  constructor(
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    @Inject(OBJECT_STORAGE) private readonly storage: ObjectStorage,
    @Optional()
    @Inject(WAREHOUSE_EXPORT_BUCKET)
    private readonly bucket: string | null = null,
  ) {}

  /**
   * Export all unexported decision_events past the watermark, in pages. Returns
   * the count + the object keys written. A no-op (skipped) when the bucket is
   * not configured.
   */
  async run(): Promise<WarehouseExportResult> {
    const bucket = this.bucket ?? process.env.WAREHOUSE_EXPORT_BUCKET ?? null;
    if (bucket === null || bucket.trim() === '') {
      this.logger.log('warehouse export skipped — WAREHOUSE_EXPORT_BUCKET not configured');
      return { exported: 0, skipped: 'not_configured', objectKeys: [] };
    }

    let cursor = await this.readCursor();
    let exported = 0;
    const objectKeys: string[] = [];

    // Page until a short read signals the tail. Each page advances the cursor
    // only after its object lands, so a mid-run crash resumes from the last
    // durably-written page.
    for (;;) {
      const rows = await this.readPastCursor(cursor, BATCH_SIZE);
      if (rows.length === 0) break;

      const batch = serializeBatch(rows, KEY_PREFIX);
      // batch.nextCursor is non-null here (rows.length > 0).
      await this.storage.put({
        bucket,
        key: batch.objectKey,
        body: Buffer.from(batch.body, 'utf8'),
        contentType: batch.contentType,
        metadata: { rowCount: String(batch.rowCount), schema: 'decision_events_v1' },
      });
      await this.writeCursor(batch.nextCursor!);

      exported += batch.rowCount;
      objectKeys.push(batch.objectKey);
      cursor = batch.nextCursor!;

      this.logger.log(
        { objectKey: batch.objectKey, rowCount: batch.rowCount, exported },
        'warehouse export page written',
      );

      if (rows.length < BATCH_SIZE) break; // tail reached
    }

    return { exported, objectKeys };
  }

  /** Read the persisted watermark, or genesis on first run. */
  private async readCursor(): Promise<ExportCursor> {
    const rows = await this.prisma.$queryRaw<
      Array<{ last_created_at: Date; last_id: string }>
    >(Prisma.sql`
      SELECT last_created_at, last_id
        FROM export_cursors
       WHERE name = ${CURSOR_NAME}
       LIMIT 1
    `);
    const row = rows[0];
    if (row === undefined) return GENESIS_CURSOR;
    return { lastCreatedAt: row.last_created_at.toISOString(), lastId: row.last_id };
  }

  /** Upsert the watermark after a page lands. */
  private async writeCursor(cursor: ExportCursor): Promise<void> {
    await this.prisma.$executeRaw`
      INSERT INTO export_cursors (name, last_created_at, last_id, updated_at)
      VALUES (${CURSOR_NAME}, ${new Date(cursor.lastCreatedAt)}, ${cursor.lastId}::uuid, now())
      ON CONFLICT (name) DO UPDATE
        SET last_created_at = EXCLUDED.last_created_at,
            last_id         = EXCLUDED.last_id,
            updated_at      = now()
    `;
  }

  /**
   * Read up to `limit` rows strictly past the (createdAt, id) watermark,
   * ordered by (created_at, id). The lexicographic (createdAt, id) compare is
   * expressed as a row-value comparison so the index on (created_at) plus the
   * id tie-break gives a stable, gap-free scan.
   */
  private async readPastCursor(
    cursor: ExportCursor,
    limit: number,
  ): Promise<ExportableDecisionEvent[]> {
    const rows = await this.prisma.$queryRaw<Array<DecisionEventDbRow>>(Prisma.sql`
      SELECT
        id,
        decision_id,
        application_id,
        merchant_id,
        highsale_snapshot_id,
        feature_vector_json,
        feature_schema_version,
        config_version,
        engine_version,
        eligibility_results_json,
        propensity_score,
        score_contributions_json,
        disposition,
        offers_json,
        reason_codes_json,
        incomplete_fields_json,
        outcome_status,
        outcome_at,
        funded_amount_cents,
        event_schema_version,
        created_at
      FROM decision_events
      WHERE (created_at, id) > (${new Date(cursor.lastCreatedAt)}, ${cursor.lastId}::uuid)
      ORDER BY created_at ASC, id ASC
      LIMIT ${limit}
    `);
    return rows.map(mapDbRow);
  }
}

/** Raw column shape from the decision_events read. */
interface DecisionEventDbRow {
  id: string;
  decision_id: string;
  application_id: string;
  merchant_id: string | null;
  highsale_snapshot_id: string | null;
  feature_vector_json: DecisionEventRow['featureVector'];
  feature_schema_version: number;
  config_version: string;
  engine_version: DecisionEventRow['engineVersion'];
  eligibility_results_json: DecisionEventRow['eligibilityResults'];
  propensity_score: number;
  score_contributions_json: DecisionEventRow['scoreContributions'];
  disposition: DecisionEventRow['disposition'];
  offers_json: DecisionEventRow['offers'];
  reason_codes_json: DecisionEventRow['reasonCodes'];
  incomplete_fields_json: DecisionEventRow['incompleteFields'];
  outcome_status: string | null;
  outcome_at: Date | null;
  funded_amount_cents: bigint | null;
  event_schema_version: number;
  created_at: Date;
}

/** Map a raw decision_events row to the export-ready in-engine shape. */
function mapDbRow(r: DecisionEventDbRow): ExportableDecisionEvent {
  return {
    id: r.id,
    decisionId: r.decision_id,
    applicationId: r.application_id,
    merchantId: r.merchant_id,
    highsaleSnapshotId: r.highsale_snapshot_id,
    featureVector: r.feature_vector_json,
    featureSchemaVersion: r.feature_schema_version,
    configVersion: r.config_version,
    engineVersion: r.engine_version,
    eligibilityResults: r.eligibility_results_json,
    propensityScore: r.propensity_score,
    scoreContributions: r.score_contributions_json,
    disposition: r.disposition,
    offers: r.offers_json,
    reasonCodes: r.reason_codes_json,
    incompleteFields: r.incomplete_fields_json,
    outcome:
      r.outcome_status === null
        ? null
        : {
            outcomeStatus: r.outcome_status,
            outcomeAt: (r.outcome_at ?? new Date(0)).toISOString(),
            fundedAmountCents:
              r.funded_amount_cents === null ? null : Number(r.funded_amount_cents),
          },
    eventSchemaVersion: r.event_schema_version,
    createdAt: r.created_at.toISOString(),
  };
}
