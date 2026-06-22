import type {
  AadContext,
  AuditOutboxRow,
  BasisCipherPort,
  DecisionBasisRow,
  DecisionDlqWrite,
  DecisionRecordRow,
  DecisionRepositoryPort,
  DurableDecisionWrite,
  FairLendingDecisionRow,
  IdempotencyRow,
  RecoverableDlqRow,
  StoredDecision,
} from './persistence.port.js';
import type { DecisionEventRow } from './decision-event.js';

/**
 * In-memory test + shadow doubles for the persistence ports (P6, ADR-0033).
 *
 * These are the DB-free counterparts to the Prisma adapter + PiiVaultService
 * cipher that bind in P7. They let the pure core (persistence.ts) be tested
 * end-to-end with no database and no `@prisma/client`, keeping the engine
 * standalone (ADR-0027). They mirror the `InMemoryCatalogSource` pattern.
 */

/**
 * An atomic in-memory DecisionRepositoryPort. `persist` is all-or-nothing:
 * the failure hooks throw BEFORE any map is touched, so a throw leaves the
 * store untouched — exactly the contract the Prisma adapter must honour, and
 * what makes "dead-letter then retry never double-writes" safe to test.
 *
 * Failure hooks (`persistShouldThrow` / `dlqShouldThrow`) accept a boolean or
 * a specific Error, so a test can assert the rethrown DecisionPersistenceError
 * carries the original cause.
 */
export class InMemoryDecisionRepository implements DecisionRepositoryPort {
  persistShouldThrow: boolean | Error = false;
  dlqShouldThrow: boolean | Error = false;
  /** Capture-failure hook for the best-effort DS/ML event write. */
  captureShouldThrow: boolean | Error = false;

  private readonly records = new Map<string, DecisionRecordRow>();
  private readonly bases = new Map<string, DecisionBasisRow>();
  private readonly idempotency = new Map<string, StoredDecision>();
  private readonly auditRows: AuditOutboxRow[] = [];
  private readonly dlqRows: DecisionDlqWrite[] = [];
  private readonly events = new Map<string, DecisionEventRow>();

  /**
   * DLQ recovery store (ADR-0037). The port-facing `dlqRows` keeps the simple
   * write-side shape the existing tests assert against; this parallel store adds
   * the id / attempts / resolved bookkeeping the recovery worker drives, keyed by
   * a synthetic monotonic id so a test can drive listRecoverableDlq → markResolved
   * / bumpAttempt deterministically without a database.
   */
  private readonly dlqRecord = new Map<
    string,
    RecoverableDlqRow & { resolved: boolean; lastFailureReason: string | null }
  >();
  private dlqSeq = 0;

  findByIdempotencyKey(idempotencyKey: string): Promise<StoredDecision | null> {
    return Promise.resolve(this.idempotency.get(idempotencyKey) ?? null);
  }

  persist(write: DurableDecisionWrite): Promise<void> {
    if (this.persistShouldThrow) {
      return Promise.reject(asError(this.persistShouldThrow, 'in_memory_persist_failed'));
    }
    // Commit only after the guard, so a throw writes nothing (atomic).
    this.records.set(write.record.id, { ...write.record });
    this.bases.set(write.basis.decisionId, { ...write.basis });
    this.auditRows.push({ ...write.audit });
    this.idempotency.set(write.idempotency.key, storedFrom(write.record, write.idempotency));
    return Promise.resolve();
  }

  deadLetter(entry: DecisionDlqWrite): Promise<void> {
    if (this.dlqShouldThrow) {
      return Promise.reject(asError(this.dlqShouldThrow, 'in_memory_dlq_failed'));
    }
    this.dlqRows.push({ ...entry });
    const id = `dlq_${++this.dlqSeq}`;
    this.dlqRecord.set(id, {
      id,
      idempotencyKey: entry.idempotencyKey,
      applicationId: entry.applicationId,
      ciphertext: entry.ciphertext,
      fingerprint: entry.fingerprint,
      attempts: 1,
      resolved: false,
      lastFailureReason: null,
    });
    return Promise.resolve();
  }

  // ---- DLQ recovery (ADR-0037) -------------------------------------------

  listRecoverableDlq(opts: { limit: number; maxAttempts: number }): Promise<RecoverableDlqRow[]> {
    const rows = [...this.dlqRecord.values()]
      .filter((r) => !r.resolved && r.attempts < opts.maxAttempts)
      .slice(0, opts.limit)
      .map((r) => ({
        id: r.id,
        idempotencyKey: r.idempotencyKey,
        applicationId: r.applicationId,
        ciphertext: r.ciphertext,
        fingerprint: r.fingerprint,
        attempts: r.attempts,
      }));
    return Promise.resolve(rows);
  }

  markDlqResolved(id: string): Promise<void> {
    const row = this.dlqRecord.get(id);
    if (row) row.resolved = true;
    return Promise.resolve();
  }

  bumpDlqAttempt(id: string, failureReason: string): Promise<void> {
    const row = this.dlqRecord.get(id);
    if (row) {
      row.attempts += 1;
      row.lastFailureReason = failureReason;
    }
    return Promise.resolve();
  }

  countUnresolvedDlq(): Promise<number> {
    let count = 0;
    for (const row of this.dlqRecord.values()) if (!row.resolved) count += 1;
    return Promise.resolve(count);
  }

  /** Test-only: inspect the resolved/attempt state of a recovery row. */
  getDlqRecord(
    id: string,
  ): (RecoverableDlqRow & { resolved: boolean; lastFailureReason: string | null }) | undefined {
    return this.dlqRecord.get(id);
  }

  /**
   * Fair-lending monitor window read (ADR-0039). Join the durably-committed
   * records (disposition + decidedAt) to their captured events (state/tier/brand
   * on the allow-listed feature vector) and project the PII-FREE monitor shape
   * for rows decided at-or-after `since`. A record with no captured event is
   * excluded — the monitor needs the group inputs, which live on the event.
   * Read-only: never mutates either store.
   */
  listDecisionsForFairLending(opts: { since: Date }): Promise<FairLendingDecisionRow[]> {
    const out: FairLendingDecisionRow[] = [];
    for (const record of this.records.values()) {
      if (record.decidedAt < opts.since) continue;
      const event = this.events.get(record.id);
      if (!event) continue;
      out.push({
        favorable: record.disposition === 'OFFERS',
        state: event.featureVector.state,
        tier: event.featureVector.tier,
        brand: event.featureVector.brand,
        // PII-FREE join key the sealed resolver owns (ADR-0043).
        highsaleSnapshotId: event.highsaleSnapshotId,
      });
    }
    return Promise.resolve(out);
  }

  /**
   * Decision-capture coverage counts over the fair-lending window (ADR-0043).
   * `decisions` = all records decided at-or-after `since`; `captured` = those
   * that also have a captured event. Unlike `listDecisionsForFairLending` (which
   * inner-joins and drops uncaptured rows), this counts the AUTHORITATIVE record
   * total so the monitor can detect capture loss. Read-only.
   */
  countCaptureCoverageForFairLending(opts: {
    since: Date;
  }): Promise<{ decisions: number; captured: number }> {
    let decisions = 0;
    let captured = 0;
    for (const record of this.records.values()) {
      if (record.decidedAt < opts.since) continue;
      decisions += 1;
      if (this.events.has(record.id)) captured += 1;
    }
    return Promise.resolve({ decisions, captured });
  }

  /** Best-effort DS/ML capture double — keyed by decisionId, append-only. */
  captureEvent(event: DecisionEventRow): Promise<void> {
    if (this.captureShouldThrow) {
      return Promise.reject(asError(this.captureShouldThrow, 'in_memory_capture_failed'));
    }
    this.events.set(event.decisionId, { ...event });
    return Promise.resolve();
  }

  // ---- Inspection helpers (tests only; not part of the port) -------------

  getRecord(decisionId: string): DecisionRecordRow | undefined {
    return this.records.get(decisionId);
  }

  getBasis(decisionId: string): DecisionBasisRow | undefined {
    return this.bases.get(decisionId);
  }

  getEvent(decisionId: string): DecisionEventRow | undefined {
    return this.events.get(decisionId);
  }

  get eventCount(): number {
    return this.events.size;
  }

  get audit(): readonly AuditOutboxRow[] {
    return this.auditRows;
  }

  get deadLetters(): readonly DecisionDlqWrite[] {
    return this.dlqRows;
  }

  /** Number of durably-committed decisions (idempotency rows). */
  get size(): number {
    return this.idempotency.size;
  }
}

function storedFrom(record: DecisionRecordRow, idempotency: IdempotencyRow): StoredDecision {
  return {
    decisionId: record.id,
    idempotencyKey: record.idempotencyKey,
    disposition: record.disposition,
    response: idempotency.responseBody,
  };
}

function asError(hook: boolean | Error, fallbackMessage: string): Error {
  return hook instanceof Error ? hook : new Error(fallbackMessage);
}

/**
 * Identity cipher for tests — base64 of an AAD-bound envelope. It is NOT
 * encryption; it stands in for PiiVaultService.sealOpaque so the core can be
 * exercised without KMS. The envelope binds the AAD so `open` rejects a
 * ciphertext presented under a different context, mirroring the real seal's
 * additional-authenticated-data guarantee. Ciphertext is never equal to the
 * plaintext, so a test can prove the record/audit hold no plaintext PII.
 */
export class IdentityBasisCipher implements BasisCipherPort {
  seal(plaintext: string, aad: AadContext): Promise<string> {
    const envelope = JSON.stringify({ aad: canonicalAad(aad), data: plaintext });
    return Promise.resolve(Buffer.from(envelope, 'utf8').toString('base64'));
  }

  open(ciphertext: string, aad: AadContext): Promise<string> {
    const decoded = Buffer.from(ciphertext, 'base64').toString('utf8');
    const envelope = JSON.parse(decoded) as { aad: string; data: string };
    if (envelope.aad !== canonicalAad(aad)) {
      throw new Error('basis_cipher_aad_mismatch');
    }
    return Promise.resolve(envelope.data);
  }
}

/** Order-independent AAD serialisation, so seal/open agree regardless of key order. */
function canonicalAad(aad: AadContext): string {
  return JSON.stringify(
    Object.keys(aad)
      .sort()
      .map((key) => [key, aad[key]]),
  );
}
