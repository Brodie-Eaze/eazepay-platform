import { Inject, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { PrismaClient } from '@prisma/client';
import { PRISMA } from '../internal/tokens.js';
import {
  DECISION_REPOSITORY_PORT,
  type DecisionBasisRow,
  type DecisionDlqWrite,
  type DecisionRecordRow,
  type DurableDecisionWrite,
  type FairLendingDecisionRow,
  type RecoverableDlqRow,
  type StoredDecision,
} from './engine/persistence.port.js';
import type { DecisionEventRow } from './engine/decision-event.js';
import type { DecideResponse } from './engine/wire.js';

/**
 * Prisma-backed DecisionRepositoryPort (P7b, ADR-0033).
 *
 * All writes use raw SQL (`Prisma.sql` tagged templates / `$executeRaw`) so
 * this adapter compiles against the shared `@prisma/client` without needing
 * generated `DecisionRecord` / `DecisionBasis` / `DecisionDlq` model types —
 * those require `prisma generate` to be re-run with the feature-branch schema,
 * which is incompatible with the pnpm virtual-store constraint in CI until the
 * branch merges and generate runs from main.
 *
 * The four writes in `persist()` are wrapped in a single interactive
 * transaction so they are ALL-OR-NOTHING: decision_records, decision_bases,
 * audit_outbox, idempotency_records. If the transaction rolls back the caller
 * receives the thrown error, dead-letters the already-encrypted basis, and
 * retries under the same derived idempotency key (fail-closed, retry-safe).
 *
 * Exported token re-export: callers importing the port symbol use
 * DECISION_REPOSITORY_PORT from persistence.port.ts; this module re-exports
 * it so the module wiring file has a single import site.
 */
export { DECISION_REPOSITORY_PORT };

@Injectable()
export class DecisionPrismaRepository {
  constructor(@Inject(PRISMA) private readonly prisma: PrismaClient) {}

  /**
   * Return the stored decision for a prior run under this key, or null when
   * the key is new. The response body is read from idempotency_records (where
   * it was persisted as JSONB) so replay is wire-identical.
   *
   * F-002 / ADR-0034 — the SELECT runs inside a transaction that first sets the
   * per-request RLS GUC `app.current_merchant`, so `decision_records` RLS scopes
   * the read to this tenant: a cross-tenant idempotency probe sees nothing even
   * if it could forge a colliding key. The tenant is recovered from the
   * F-003 tenant-bound idempotency key (`merchant:<mid>:…`); an unscoped
   * (World A) key sets the GUC empty, which RLS treats as the no-merchant rows.
   * `set_config(…, true)` is transaction-local — correct for a pooled
   * connection (it never leaks the scope onto the next request on this socket).
   */
  async findByIdempotencyKey(idempotencyKey: string): Promise<StoredDecision | null> {
    const merchantId = merchantIdFromKey(idempotencyKey);
    const rows = await this.prisma.$transaction(async (tx) => {
      await setMerchantGuc(tx as PrismaClient, merchantId);
      return tx.$queryRaw<
        Array<{
          id: string;
          idempotency_key: string;
          disposition: string;
          response_body: unknown;
        }>
      >(Prisma.sql`
        SELECT dr.id,
               dr.idempotency_key,
               dr.disposition,
               ir.response_body
          FROM decision_records    dr
          JOIN idempotency_records ir ON ir.key = dr.idempotency_key
         WHERE dr.idempotency_key = ${idempotencyKey}
         LIMIT 1
      `);
    });

    if (rows.length === 0) return null;

    // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
    const row = rows[0]!; // length > 0 guaranteed by guard above
    return {
      decisionId: row.id,
      idempotencyKey: row.idempotency_key,
      disposition: row.disposition as StoredDecision['disposition'],
      response: row.response_body as DecideResponse,
    };
  }

  /**
   * Atomically write all four rows that constitute one durable decision:
   *   1. decision_records   — queryable spine, no PII
   *   2. decision_bases     — encrypted §615(a) basis
   *   3. audit_outbox       — PII-free event for the audit chain (ADR-0011)
   *   4. idempotency_records — stores the wire response for replay
   *
   * The four inserts are a single $transaction so either all succeed or all
   * roll back. The caller is responsible for catching the error and dead-
   * lettering before rethrowing DecisionPersistenceError.
   */
  async persist(write: DurableDecisionWrite): Promise<void> {
    const { record, basis, audit, idempotency } = write;

    await this.prisma.$transaction(async (tx) => {
      // F-002 / ADR-0034 — set the per-request RLS GUC FIRST, transaction-
      // locally, so every INSERT below is checked by the decision_* WITH CHECK
      // policies: a row whose merchant_id disagrees with `app.current_merchant`
      // is rejected by Postgres, not merely by application code. The tenant is
      // the record's own merchant_id (resolved from the owning Application in
      // the controller, F-001) — never a request-supplied value.
      await setMerchantGuc(tx as PrismaClient, record.merchantId ?? null);
      await insertRecord(tx as PrismaClient, record);
      await insertBasis(tx as PrismaClient, basis, record.id);
      await insertAuditOutbox(tx as PrismaClient, audit);
      await insertIdempotency(tx as PrismaClient, idempotency, record.offersValidUntil);
    });
  }

  /**
   * Best-effort dead-letter insert (ADR-0033). Called by `safeDeadLetter` in
   * persistence.ts AFTER the main transaction has already failed — this runs
   * outside any transaction so a hard-down DB simply swallows the error.
   */
  async deadLetter(entry: DecisionDlqWrite): Promise<void> {
    await this.prisma.$executeRaw`
      INSERT INTO decision_dlq (
        idempotency_key,
        application_id,
        ciphertext,
        fingerprint,
        failure_reason,
        retain_until
      ) VALUES (
        ${entry.idempotencyKey},
        ${entry.applicationId ?? null}::uuid,
        ${entry.ciphertext},
        ${entry.fingerprint},
        ${entry.failureReason},
        ${entry.retainUntil}
      )
    `;
  }

  /**
   * DLQ recovery read (ADR-0037). Return unresolved dead-letters eligible for a
   * re-attempt — `resolved_at IS NULL`, `attempts < maxAttempts`, and still
   * inside the 25-month retention window — oldest first, capped at `limit`. The
   * projection is PII-free: it carries the row id, the derived idempotency key,
   * the (still-sealed) bundle ciphertext + fingerprint, and the attempt count.
   * The basis inside the ciphertext stays encrypted; recovery decrypts only to
   * re-attempt the persist, never to log. No RLS GUC is set here: the recovery
   * worker runs as the system actor (leader-gated cron), the bundle re-attempt
   * sets the GUC from the record's own merchant_id at persist time.
   */
  async listRecoverableDlq(opts: {
    limit: number;
    maxAttempts: number;
  }): Promise<RecoverableDlqRow[]> {
    const rows = await this.prisma.$queryRaw<
      Array<{
        id: string;
        idempotency_key: string;
        application_id: string | null;
        ciphertext: string;
        fingerprint: string;
        attempts: number;
      }>
    >(Prisma.sql`
      SELECT id,
             idempotency_key,
             application_id,
             ciphertext,
             fingerprint,
             attempts
        FROM decision_dlq
       WHERE resolved_at IS NULL
         AND attempts < ${opts.maxAttempts}
         AND retain_until > now()
       ORDER BY created_at ASC
       LIMIT ${opts.limit}
    `);
    return rows.map((r) => ({
      id: r.id,
      idempotencyKey: r.idempotency_key,
      applicationId: r.application_id,
      ciphertext: r.ciphertext,
      fingerprint: r.fingerprint,
      // pg returns INTEGER as a JS number; coerce defensively against bigint.
      attempts: Number(r.attempts),
    }));
  }

  /** Mark a dead-letter resolved after a successful recovery re-attempt (ADR-0037). */
  async markDlqResolved(id: string): Promise<void> {
    await this.prisma.$executeRaw`
      UPDATE decision_dlq
         SET resolved_at = now(),
             last_attempt_at = now()
       WHERE id = ${id}::uuid
    `;
  }

  /**
   * Bump a dead-letter's attempt count + stamp `last_attempt_at` after a FAILED
   * recovery re-attempt. `failureReason` is a failure CLASS (never a raw error
   * string / stack / PII) — the column documents that contract.
   */
  async bumpDlqAttempt(id: string, failureReason: string): Promise<void> {
    await this.prisma.$executeRaw`
      UPDATE decision_dlq
         SET attempts = attempts + 1,
             last_attempt_at = now(),
             failure_reason = ${failureReason}
       WHERE id = ${id}::uuid
    `;
  }

  /**
   * Count unresolved, in-window dead-letters — the DLQ-backlog alert signal
   * (ADR-0037). A sustained non-zero count pages (the recovery worker emits the
   * alert; see DecisionDlqRecoveryWorker).
   */
  async countUnresolvedDlq(): Promise<number> {
    const rows = await this.prisma.$queryRaw<Array<{ count: bigint }>>(Prisma.sql`
      SELECT COUNT(*)::bigint AS count
        FROM decision_dlq
       WHERE resolved_at IS NULL
         AND retain_until > now()
    `);
    return Number(rows[0]?.count ?? 0);
  }

  /**
   * Fair-lending monitor window read (ADR-0039). Project every decision decided
   * at-or-after `since` to the PII-FREE shape the disparate-impact analysis
   * needs: a `favorable` flag derived from the disposition, plus the group
   * inputs that already live on the spine. `state` / `tier` / `brand` come from
   * the allow-listed, fair-lending-asserted `feature_vector_json` on
   * `decision_events` — which is PII-key-free + prohibited-basis-free by
   * construction (assertFeatureVectorFairLending at the writer). We read NOTHING
   * else: no FICO/DTI/income (also in the vector but never selected here), no
   * surname/ZIP (those never reach the spine), no ids.
   *
   * Decisions with no captured event (best-effort capture skipped) are excluded
   * — the monitor can only analyse rows whose group inputs exist. No RLS GUC is
   * set: the monitor runs as the system actor (leader-gated cron) and analyses
   * the whole population across tenants, which is the correct fair-lending scope
   * (a per-tenant view would hide cross-tenant disparate impact). Read-only.
   */
  async listDecisionsForFairLending(opts: { since: Date }): Promise<FairLendingDecisionRow[]> {
    const rows = await this.prisma.$queryRaw<
      Array<{
        disposition: string;
        state: string | null;
        tier: string | null;
        brand: string | null;
        highsale_snapshot_id: string | null;
      }>
    >(Prisma.sql`
      SELECT dr.disposition,
             de.feature_vector_json ->> 'state' AS state,
             de.feature_vector_json ->> 'tier'  AS tier,
             de.feature_vector_json ->> 'brand' AS brand,
             de.highsale_snapshot_id            AS highsale_snapshot_id
        FROM decision_records dr
        JOIN decision_events  de ON de.decision_id = dr.id
       WHERE dr.decided_at >= ${opts.since}
    `);
    return rows.map((r) => ({
      favorable: r.disposition === 'OFFERS',
      state: r.state ?? '',
      tier: r.tier ?? '',
      brand: r.brand ?? '',
      // PII-FREE join key the sealed resolver owns (ADR-0043) — never deref'd here.
      highsaleSnapshotId: r.highsale_snapshot_id,
    }));
  }

  /**
   * Decision-capture coverage counts over the fair-lending window (ADR-0043).
   * `decisions` = authoritative rows in `decision_records`; `captured` = those
   * with a matching `decision_events` row — both decided at-or-after `since`.
   * The fair-lending window read inner-joins to `decision_events`, so a dropped
   * best-effort capture silently shrinks the AIR population; this measures the
   * loss against the authoritative count so the monitor can alert on it.
   *
   * A single grouped scan: LEFT JOIN keeps every record, and we count the rows
   * whose event side is present. No RLS GUC (system actor, population scope,
   * matches `listDecisionsForFairLending`). PII-FREE: two integers. Read-only.
   */
  async countCaptureCoverageForFairLending(opts: {
    since: Date;
  }): Promise<{ decisions: number; captured: number }> {
    const rows = await this.prisma.$queryRaw<Array<{ decisions: bigint; captured: bigint }>>(
      Prisma.sql`
        SELECT count(*)            AS decisions,
               count(de.decision_id) AS captured
          FROM decision_records dr
          LEFT JOIN decision_events de ON de.decision_id = dr.id
         WHERE dr.decided_at >= ${opts.since}
      `,
    );
    return {
      decisions: Number(rows[0]?.decisions ?? 0),
      captured: Number(rows[0]?.captured ?? 0),
    };
  }

  /**
   * Append the immutable DS/ML DecisionEvent (Wave 1). Called by the
   * persistence core AFTER the authoritative decision write commits, so this
   * is its own statement, not part of the decision transaction — capture is
   * best-effort and must never roll back a committed decision.
   *
   * `ON CONFLICT (decision_id) DO NOTHING` makes it idempotent: a retried
   * capture (or a replay that re-entered this path) writes at most one event
   * per decision. The JSONB blobs are serialised once and cast via ::jsonb;
   * the feature vector was already fair-lending-asserted at the writer.
   */
  async captureEvent(event: DecisionEventRow): Promise<void> {
    const featureVectorJson = JSON.stringify(event.featureVector);
    const engineVersionJson = JSON.stringify(event.engineVersion);
    const eligibilityResultsJson = JSON.stringify(event.eligibilityResults);
    const scoreContributionsJson = JSON.stringify(event.scoreContributions);
    const offersJson = JSON.stringify(event.offers);
    const reasonCodesJson = JSON.stringify(event.reasonCodes);
    const incompleteFieldsJson = JSON.stringify(event.incompleteFields);

    // F-002 / ADR-0034 — decision_events also carries RLS. Wrap the append in a
    // transaction so the GUC is set transaction-locally before the INSERT and
    // the WITH CHECK policy passes for this tenant's row. Best-effort capture
    // semantics are unchanged: the caller still swallows any throw here.
    await this.prisma.$transaction(async (tx) => {
      await setMerchantGuc(tx as PrismaClient, event.merchantId ?? null);
      await tx.$executeRaw`
      INSERT INTO decision_events (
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
        event_schema_version
      ) VALUES (
        ${event.decisionId}::uuid,
        ${event.applicationId}::uuid,
        ${event.merchantId ?? null}::uuid,
        ${event.highsaleSnapshotId ?? null}::uuid,
        ${featureVectorJson}::jsonb,
        ${event.featureSchemaVersion},
        ${event.configVersion},
        ${engineVersionJson}::jsonb,
        ${eligibilityResultsJson}::jsonb,
        ${event.propensityScore},
        ${scoreContributionsJson}::jsonb,
        ${event.disposition}::"DecisionDisposition",
        ${offersJson}::jsonb,
        ${reasonCodesJson}::jsonb,
        ${incompleteFieldsJson}::jsonb,
        ${event.eventSchemaVersion}
      )
      ON CONFLICT (decision_id) DO NOTHING
    `;
    });
  }
}

// ─── private helpers ──────────────────────────────────────────────────────────

/**
 * F-002 / ADR-0034 — set the per-request RLS tenant GUC `app.current_merchant`
 * TRANSACTION-LOCALLY (`set_config(…, true)`). Transaction-local is the only
 * correct scope on a pooled connection: the setting is reset when the
 * transaction ends, so it can never bleed onto the next request that reuses the
 * same physical socket. `merchantId` is bound as a parameter (never
 * interpolated). A null tenant sets the GUC to the empty string, which the
 * decision_* policies treat as "the no-merchant (World A system) rows".
 */
async function setMerchantGuc(tx: PrismaClient, merchantId: string | null): Promise<void> {
  await tx.$executeRaw`SELECT set_config('app.current_merchant', ${merchantId ?? ''}, true)`;
}

/**
 * Recover the owning tenant from a tenant-bound idempotency key. F-003 mints
 * `merchant:<mid>:<applicationId>:<inputsHash>` when a merchant scope applies;
 * everything else (the legacy/unscoped `<applicationId>:<inputsHash>` shape) has
 * no merchant. The mid segment is a UUID, so splitting on ':' is unambiguous —
 * the inputsHash is hex and applicationId is a UUID, neither of which starts
 * the key with the `merchant` sentinel.
 */
function merchantIdFromKey(idempotencyKey: string): string | null {
  if (!idempotencyKey.startsWith('merchant:')) return null;
  const parts = idempotencyKey.split(':');
  // ['merchant', '<mid>', '<applicationId>', '<inputsHash>']
  return parts.length >= 4 && parts[1] ? parts[1] : null;
}

async function insertRecord(tx: PrismaClient, r: DecisionRecordRow): Promise<void> {
  // reason_codes is TEXT[]. Passing the array directly via the Prisma.sql
  // tagged template hands it to the pg wire protocol as a bound parameter,
  // avoiding any string-interpolation injection risk. The ::TEXT[] cast is
  // inlined as Prisma.raw because it is a type keyword, not a value — safe
  // to inline, consistent with the other ::uuid / ::jsonb casts above.
  await tx.$executeRaw`
    INSERT INTO decision_records (
      id,
      application_id,
      merchant_id,
      idempotency_key,
      disposition,
      reason_codes,
      offer_count,
      policy_version,
      rule_version,
      scorer_version,
      effective_catalog_snapshot_id,
      basis_fingerprint,
      offers_valid_until,
      retain_until,
      decided_at
    ) VALUES (
      ${r.id}::uuid,
      ${r.applicationId}::uuid,
      ${r.merchantId ?? null}::uuid,
      ${r.idempotencyKey},
      ${r.disposition}::"DecisionDisposition",
      ${r.reasonCodes}::TEXT[],
      ${r.offerCount},
      ${r.policyVersion},
      ${r.ruleVersion},
      ${r.scorerVersion},
      ${r.effectiveCatalogSnapshotId},
      ${r.basisFingerprint},
      ${r.offersValidUntil},
      ${r.retainUntil},
      ${r.decidedAt}
    )
  `;
}

async function insertBasis(
  tx: PrismaClient,
  b: DecisionBasisRow,
  decisionId: string,
): Promise<void> {
  await tx.$executeRaw`
    INSERT INTO decision_bases (
      decision_id,
      ciphertext,
      fingerprint,
      inputs_hash,
      schema_version,
      retain_until
    ) VALUES (
      ${decisionId}::uuid,
      ${b.ciphertext},
      ${b.fingerprint},
      ${b.inputsHash},
      ${b.schemaVersion},
      ${b.retainUntil}
    )
  `;
}

async function insertAuditOutbox(
  tx: PrismaClient,
  audit: DurableDecisionWrite['audit'],
): Promise<void> {
  // after is serialised to JSONB. Prisma raw handles the cast via ::jsonb.
  const afterJson = JSON.stringify(audit.after);

  await tx.$executeRaw`
    INSERT INTO audit_outbox (
      actor_type,
      actor_id,
      action,
      target_type,
      target_id,
      after
    ) VALUES (
      ${audit.actorType},
      ${audit.actorId ?? null},
      ${audit.action},
      ${audit.targetType},
      ${audit.targetId},
      ${afterJson}::jsonb
    )
  `;
}

async function insertIdempotency(
  tx: PrismaClient,
  ir: DurableDecisionWrite['idempotency'],
  offersValidUntil: Date,
): Promise<void> {
  // The IdempotencyRow port does not carry userId or expiresAt — the adapter
  // adds them: userId is null for system-issued decisions (no user context in
  // World A prequal), expiresAt mirrors offersValidUntil (14 days, ADR-0030).
  const responseBodyJson = JSON.stringify(ir.responseBody);

  await tx.$executeRaw`
    INSERT INTO idempotency_records (
      key,
      user_id,
      method,
      path,
      request_hash,
      response_code,
      response_body,
      expires_at
    ) VALUES (
      ${ir.key},
      ${null}::uuid,
      ${ir.method},
      ${ir.path},
      ${ir.requestHash},
      ${ir.responseCode},
      ${responseBodyJson}::jsonb,
      ${offersValidUntil}
    )
  `;
}
