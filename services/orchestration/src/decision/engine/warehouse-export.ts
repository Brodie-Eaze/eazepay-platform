import { sha256Hex } from '@eazepay/shared-utils';
import type { DecisionEventRow, DecisionOutcomeLabel } from './decision-event.js';

/**
 * Warehouse-export scaffold (Wave 1, DS/ML data-capture substrate).
 *
 * Exports DecisionEvent rows to object storage so a data warehouse
 * (Snowflake / BigQuery / Redshift external table) can load the training
 * substrate. Two halves:
 *
 *   • This file — the PURE, standalone-pure (ADR-0027) export CORE: it
 *     serialises a batch of DecisionEvent rows to a deterministic, flat
 *     export shape, computes the next watermark cursor, and names the object
 *     key. No DB, no S3, no clock dependency beyond what is injected — so it
 *     is fully unit-testable.
 *   • WarehouseExportJob (warehouse-export.job.ts) — the env-gated Nest
 *     adapter that reads rows past the cursor, calls this core, writes the
 *     bytes through the ObjectStorage port, and advances the cursor.
 *
 * FORMAT — HONEST SCAFFOLD: this emits JSONL (one JSON object per line), NOT
 * Parquet. Parquet would need a heavy native dependency
 * (parquetjs / apache-arrow) that is not in-tree; adding it is unjustified for
 * a scaffold whose downstream consumer (the warehouse loader) ingests JSONL
 * natively. The object key + content-type advertise `jsonl` so nothing
 * mistakes it for Parquet. Swapping to Parquet later is a localised change to
 * `serializeBatch` + the content-type, with the cursor/keying logic unchanged.
 *
 * IDEMPOTENT + WATERMARK-BASED: the export reads rows with `createdAt > cursor`
 * (strictly greater), ordered by (createdAt, id), and the next cursor is the
 * last exported row's (createdAt, id). A re-run from the same cursor re-reads
 * the same rows and re-writes a byte-identical object under a cursor-derived
 * key, so a crashed/retried export never double-counts and never skips. The
 * object key embeds the batch content hash, so a partial-then-retried run
 * overwrites rather than appends.
 */

/** The flat, warehouse-facing export shape — one object per DecisionEvent. */
export interface DecisionEventExportRow {
  decisionId: string;
  applicationId: string;
  merchantId: string | null;
  highsaleSnapshotId: string | null;
  featureSchemaVersion: number;
  eventSchemaVersion: number;
  configVersion: string;
  /** The allow-listed feature vector, inlined (already PII/prohibited-free). */
  featureVector: DecisionEventRow['featureVector'];
  engineVersion: DecisionEventRow['engineVersion'];
  eligibilityResults: DecisionEventRow['eligibilityResults'];
  propensityScore: number;
  scoreContributions: DecisionEventRow['scoreContributions'];
  disposition: DecisionEventRow['disposition'];
  offers: DecisionEventRow['offers'];
  reasonCodes: DecisionEventRow['reasonCodes'];
  incompleteFields: DecisionEventRow['incompleteFields'];
  /** ISO-8601 capture time (the watermark dimension). */
  createdAt: string;
  /** The supervised label, or null when unlabelled at export time. */
  outcome: DecisionOutcomeLabel | null;
}

/**
 * A DecisionEvent row as the export reader hands it over: the captured row
 * plus the two watermark dimensions the DB column carries (id + createdAt)
 * that the in-engine DecisionEventRow type omits.
 */
export interface ExportableDecisionEvent extends DecisionEventRow {
  /** decision_events.id — the cursor tie-break within a createdAt instant. */
  id: string;
  /** decision_events.created_at as an ISO-8601 string — the watermark. */
  createdAt: string;
}

/** The watermark cursor: the last fully-exported row's (createdAt, id). */
export interface ExportCursor {
  /** ISO-8601 — rows with createdAt strictly greater are unexported. */
  lastCreatedAt: string;
  /** Tie-break for rows sharing lastCreatedAt — last exported id. */
  lastId: string;
}

/** The result of serialising one batch — bytes + key + the advanced cursor. */
export interface ExportBatch {
  /** JSONL body (UTF-8, trailing newline). Empty string when no rows. */
  body: string;
  /** Stable object key: prefix/<firstCreatedAt>_<batchHash>.jsonl. */
  objectKey: string;
  /** Number of rows in this batch. */
  rowCount: number;
  /** The cursor to persist AFTER the object write succeeds; null if no rows. */
  nextCursor: ExportCursor | null;
  /** Content-type for the object write — JSONL, never Parquet (see header). */
  contentType: 'application/x-ndjson';
}

/** Project a captured row to its flat warehouse export shape. */
export function toExportRow(event: ExportableDecisionEvent): DecisionEventExportRow {
  return {
    decisionId: event.decisionId,
    applicationId: event.applicationId,
    merchantId: event.merchantId,
    highsaleSnapshotId: event.highsaleSnapshotId,
    featureSchemaVersion: event.featureSchemaVersion,
    eventSchemaVersion: event.eventSchemaVersion,
    configVersion: event.configVersion,
    featureVector: event.featureVector,
    engineVersion: event.engineVersion,
    eligibilityResults: event.eligibilityResults,
    propensityScore: event.propensityScore,
    scoreContributions: event.scoreContributions,
    disposition: event.disposition,
    offers: event.offers,
    reasonCodes: event.reasonCodes,
    incompleteFields: event.incompleteFields,
    createdAt: event.createdAt,
    outcome: event.outcome,
  };
}

/**
 * Serialise a batch of (already cursor-ordered) DecisionEvent rows to JSONL,
 * derive the deterministic object key, and compute the advanced watermark.
 *
 * The caller MUST pass rows sorted ascending by (createdAt, id) — the same
 * order the cursor reader uses — so `nextCursor` is the last row and the key's
 * `firstCreatedAt` is the first row. An empty batch yields an empty body, no
 * key, and a null cursor (nothing to advance).
 *
 * `keyPrefix` namespaces the export within the bucket (e.g.
 * `decision-events/v1`). The key embeds the batch content hash so a retried
 * export of the same rows overwrites the same object (idempotent at rest).
 */
export function serializeBatch(
  rows: readonly ExportableDecisionEvent[],
  keyPrefix: string,
): ExportBatch {
  if (rows.length === 0) {
    return {
      body: '',
      objectKey: '',
      rowCount: 0,
      nextCursor: null,
      contentType: 'application/x-ndjson',
    };
  }

  const lines = rows.map((row) => JSON.stringify(toExportRow(row)));
  const body = `${lines.join('\n')}\n`;

  const first = rows[0]!;
  const last = rows[rows.length - 1]!;
  // Content hash over the body makes the key change iff the data changes, so a
  // retry writes the identical object and a different batch never collides.
  const batchHash = sha256Hex(body).slice(0, 16);
  // Colons are invalid in S3-style keys; use the compact ISO basic form.
  const stamp = first.createdAt.replace(/[:.]/g, '-');
  const objectKey = `${trimSlashes(keyPrefix)}/${stamp}_${batchHash}.jsonl`;

  return {
    body,
    objectKey,
    rowCount: rows.length,
    nextCursor: { lastCreatedAt: last.createdAt, lastId: last.id },
    contentType: 'application/x-ndjson',
  };
}

function trimSlashes(s: string): string {
  return s.replace(/^\/+|\/+$/g, '');
}

/** The genesis cursor — exports everything from the beginning of time. */
export const GENESIS_CURSOR: ExportCursor = {
  lastCreatedAt: '1970-01-01T00:00:00.000Z',
  lastId: '00000000-0000-0000-0000-000000000000',
};
