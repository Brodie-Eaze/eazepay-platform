import type { RegBReasonCode } from './reason-codes.js';
import type { EngineVersionPins } from './decision-engine.port.js';
import type { DecideResponse } from './wire.js';
import type { DecisionDisposition } from './aggregate.js';
import type { DecisionEventRow } from './decision-event.js';

/**
 * Decision persistence ports + payload types (P6, ADR-0033).
 *
 * The pure persistence core (persistence.ts) orchestrates an idempotent,
 * same-transaction durable write through two seams so the engine stays
 * standalone (ADR-0027): it imports NO `@prisma/client` and NO sibling
 * service. The Prisma binding + migration land in P7 with the handler.
 *
 *   • DecisionRepositoryPort — the atomic data-access seam. `persist` writes
 *     DecisionRecord + DecisionBasis + AuditOutbox + IdempotencyRecord as
 *     ALL-OR-NOTHING; `findByIdempotencyKey` is the ADR-0015 replay reader;
 *     `deadLetter` is the best-effort encrypted dead-letter on write failure.
 *   • BasisCipherPort — envelope encryption for the §615(a) basis (and the
 *     DLQ bundle). Prod binds to PiiVaultService.sealOpaque; tests use an
 *     identity cipher. Plaintext NEVER hits the repository.
 */

/** DI token — bind to the Prisma-backed repository in P7. */
export const DECISION_REPOSITORY_PORT = Symbol.for('eazepay.decision.repository');

/** DI token — bind to a PiiVaultService-backed cipher in P7. */
export const BASIS_CIPHER_PORT = Symbol.for('eazepay.decision.basisCipher');

/** DI token — bind to the Prisma-backed model-activation repository (ADR-0042). */
export const MODEL_ACTIVATION_WRITER_PORT = Symbol.for('eazepay.decision.modelActivationWriter');

/**
 * One auditable model-activation write (ADR-0042). The payload the service hands
 * the repository to append a `model_activations` row: the activated version, the
 * actor (who/what), the fairness-gate verdict it cleared, and a PII-free reason.
 * Carries NO PII — versions, codes, ratios (integer fixed point), group labels,
 * actor ids, and a reason the operator must keep PII-free.
 */
export interface ModelActivationWrite {
  kind: string;
  modelVersion: string;
  activatedByType: string;
  activatedById: string;
  fairnessGatePassed: boolean;
  /** adverse-impact ratio ×10000 (integer fixed point, no floats persisted). */
  fairnessRatioBps: number;
  /** four-fifths threshold ×10000 (integer fixed point). */
  fairnessThresholdBps: number;
  fairnessFlaggedGroups: readonly string[];
  reason: string;
}

/**
 * The model-activation persistence seam (ADR-0042). Keeps the engine standalone
 * (ADR-0027): the Prisma binding lives in the adapter, the service speaks this
 * port. Append-only — `activate` writes a new row; `latestActiveVersion` reads
 * the latest row's version for a kind (the AUTHORITATIVE active version).
 */
export interface ModelActivationWriterPort {
  /** Append one activation event. Append-only: never updates a prior row. */
  activate(write: ModelActivationWrite): Promise<void>;
  /**
   * The latest-activated model version for `kind`, or null when none has ever
   * been activated (a fresh deploy → null → caller falls back to env/heuristic).
   */
  latestActiveVersion(kind: string): Promise<string | null>;
}

/** Additional-authenticated-data context, mirroring PiiVaultService.sealOpaque. */
export type AadContext = Record<string, string>;

/**
 * Envelope encryption for the durable basis. `seal` is the only method the
 * write path needs; `open` exists for the reconcile tool + round-trip tests.
 * AAD binds ciphertext to the decision so it cannot be replayed under another.
 */
export interface BasisCipherPort {
  seal(plaintext: string, aad: AadContext): Promise<string>;
  open(ciphertext: string, aad: AadContext): Promise<string>;
}

/**
 * The PII-free queryable spine row (→ DecisionRecord). `id` is the decisionId,
 * minted by the pure core via an injected id factory so the audit row can
 * reference it deterministically within the same write.
 */
export interface DecisionRecordRow {
  id: string;
  applicationId: string;
  merchantId: string | null;
  idempotencyKey: string;
  disposition: DecisionDisposition;
  reasonCodes: RegBReasonCode[];
  offerCount: number;
  policyVersion: string;
  ruleVersion: string;
  scorerVersion: string;
  effectiveCatalogSnapshotId: string;
  basisFingerprint: string;
  offersValidUntil: Date;
  retainUntil: Date;
  decidedAt: Date;
}

/** The encrypted §615(a) basis row (→ DecisionBasis). Ciphertext only. */
export interface DecisionBasisRow {
  decisionId: string;
  ciphertext: string;
  fingerprint: string;
  inputsHash: string;
  schemaVersion: number;
  retainUntil: Date;
}

/**
 * PII-free `after` payload for the audit row. Every key here is deliberately
 * safe under the SEC-040 banned-key regex; `assertAuditSafe` re-checks at
 * construction (ADR-0033 defense-in-depth).
 */
export interface AuditDecisionAfter {
  decisionId: string;
  idempotencyKey: string;
  disposition: DecisionDisposition;
  reasonCodes: RegBReasonCode[];
  offerCount: number;
  versions: EngineVersionPins;
  basisFingerprint: string;
}

/** The same-txn audit outbox row (→ AuditOutbox, ADR-0011). No raw PII. */
export interface AuditOutboxRow {
  actorType: string;
  actorId: string | null;
  action: string;
  targetType: string;
  targetId: string;
  after: AuditDecisionAfter;
}

/** The idempotency backstop row (→ IdempotencyRecord, ADR-0015). */
export interface IdempotencyRow {
  key: string;
  method: string;
  path: string;
  requestHash: string;
  responseCode: number;
  /** The wire response — lender-side data + scores, never consumer PII. */
  responseBody: DecideResponse;
}

/** The four rows written atomically for one decision. */
export interface DurableDecisionWrite {
  record: DecisionRecordRow;
  basis: DecisionBasisRow;
  audit: AuditOutboxRow;
  idempotency: IdempotencyRow;
}

/** The encrypted dead-letter row (→ DecisionDlq). Ciphertext only. */
export interface DecisionDlqWrite {
  idempotencyKey: string;
  applicationId: string | null;
  ciphertext: string;
  fingerprint: string;
  failureReason: string;
  retainUntil: Date;
}

/**
 * A recoverable dead-letter row, projected for the recovery worker (ADR-0037).
 * Carries ONLY the columns the worker needs: the row id (to resolve / bump), the
 * idempotency key (the ADR-0033 derived key the original write would have
 * claimed — recovery re-attempts under it), the still-sealed bundle ciphertext +
 * its AAD context (`applicationId` / `idempotencyKey`), and the attempt count.
 * NO PII — the basis inside the bundle stays encrypted; the worker decrypts only
 * to re-attempt the persist, never to log.
 */
export interface RecoverableDlqRow {
  id: string;
  idempotencyKey: string;
  applicationId: string | null;
  ciphertext: string;
  fingerprint: string;
  attempts: number;
}

/**
 * One decision row projected for the fair-lending monitor (ADR-0039). PII-FREE
 * by construction: the disposition, the group-bucket inputs that already live
 * on the queryable spine (`state` / `tier` / `brand`), and when the decision
 * was made. NO surname, NO ZIP, NO FICO/DTI/income, NO id beyond the join key.
 *
 * The BISG surname + tract inputs are NOT here — they are PII and are resolved
 * separately through a sealed-path port (ADR-0039); this projection carries
 * only what the spine may safely expose. `state` is the coarse geocode used by
 * the monitor's `state_only` degraded mode.
 */
export interface FairLendingDecisionRow {
  /** True iff the consumer got a favourable outcome (disposition === 'OFFERS'). */
  favorable: boolean;
  /** 2-letter US state (quasi-identifier) — the degraded-mode geocode key. */
  state: string;
  /** Soft-pull A–D tier — a monitoring dimension, never a protected class. */
  tier: string;
  /** Vertical brand the application came through. */
  brand: string;
  /**
   * REFERENCE to the encrypted HighsaleSnapshot (a UUID FK, NOT PII — the
   * DecisionEvent docstring deems it identifier-free). This is the join key the
   * sealed-path `ProxyInputResolver` OWNS (ADR-0043): it resolves surname + a
   * fine geocode from the encrypted snapshot/ConsumerProfile under the KMS
   * envelope to enable `bisg_full`. The monitor NEVER dereferences it — it only
   * hands the rows to the resolver, which returns surname+geoKey in memory. Null
   * when no snapshot was referenced (then the resolver abstains for that row and
   * the monitor falls back to state-only for it). Optional so adapters/doubles
   * that predate the join key omit it and the monitor stays degraded.
   */
  highsaleSnapshotId?: string | null;
}

/** What a stored decision projects to — the replay payload, sans liveness flag. */
export interface StoredDecision {
  decisionId: string;
  idempotencyKey: string;
  disposition: DecisionDisposition;
  response: DecideResponse;
}

/** The result of persistDecision — `replayed` distinguishes a fresh write. */
export interface PersistedDecision extends StoredDecision {
  replayed: boolean;
}

/**
 * The atomic data-access seam (ADR-0033). Implemented by an in-memory adapter
 * (P6) and a Prisma adapter (P7). `persist` MUST be all-or-nothing: a throw
 * means nothing was written, so dead-letter-then-retry never double-writes.
 *
 * `captureEvent` is the OPTIONAL Wave-1 DS/ML hook: it appends one immutable
 * DecisionEvent in the SAME transaction as `persist` when supported. It is
 * best-effort by contract — the caller never lets its failure fail the
 * decision (data capture is downstream of the authoritative decision write).
 * A repository that does not implement it (older adapters, shadow doubles)
 * simply omits the method and capture is skipped.
 */
export interface DecisionRepositoryPort {
  findByIdempotencyKey(idempotencyKey: string): Promise<StoredDecision | null>;
  persist(write: DurableDecisionWrite): Promise<void>;
  deadLetter(entry: DecisionDlqWrite): Promise<void>;
  /**
   * Append the immutable DS/ML DecisionEvent. Implemented atomically with the
   * decision write where the backend allows; best-effort otherwise. Optional
   * so the port stays back-compatible with adapters that predate capture.
   */
  captureEvent?(event: DecisionEventRow): Promise<void>;
  /**
   * DLQ recovery read (ADR-0037). Return unresolved dead-letters eligible for a
   * re-attempt — `resolved_at IS NULL`, `attempts < maxAttempts`, not past
   * `retain_until` — oldest first, capped at `limit`. Optional so adapters that
   * predate recovery (shadow doubles) simply omit it and the worker skips.
   */
  listRecoverableDlq?(opts: { limit: number; maxAttempts: number }): Promise<RecoverableDlqRow[]>;
  /** Mark a dead-letter resolved after a successful recovery re-attempt (ADR-0037). */
  markDlqResolved?(id: string): Promise<void>;
  /**
   * Bump a dead-letter's attempt count + stamp `last_attempt_at` after a failed
   * recovery re-attempt, recording the failure CLASS (never a raw error/PII).
   */
  bumpDlqAttempt?(id: string, failureReason: string): Promise<void>;
  /** Count unresolved, in-window dead-letters — the DLQ-backlog alert signal. */
  countUnresolvedDlq?(): Promise<number>;
  /**
   * Fair-lending monitor window read (ADR-0039). Return the PII-FREE projection
   * of every decision decided at-or-after `since`, for the disparate-impact
   * analysis. Carries ONLY disposition-derived `favorable` + the spine's group
   * inputs (`state`/`tier`/`brand`) — never surname, ZIP, FICO, DTI, income, or
   * any id. Optional so adapters that predate the monitor (shadow doubles)
   * simply omit it and the job ships inert. Read-only: this method NEVER writes.
   */
  listDecisionsForFairLending?(opts: { since: Date }): Promise<FairLendingDecisionRow[]>;
  /**
   * Decision-capture coverage counts over the fair-lending window (ADR-0043).
   * Returns `decisions` (rows in the authoritative `decision_records`) and
   * `captured` (those that HAVE a `decision_events` row) at-or-after `since`.
   *
   * The monitor's window read (`listDecisionsForFairLending`) inner-joins to
   * `decision_events`, so a dropped best-effort capture silently shrinks the AIR
   * population. This count measures coverage against the AUTHORITATIVE record
   * count so the monitor can alert when capture loss makes the AIR unreliable.
   * PII-FREE: two counts only — never a row, an id, or a consumer datum.
   * Optional so adapters that predate it (shadow doubles) omit it and the
   * monitor skips coverage. Read-only: this method NEVER writes.
   */
  countCaptureCoverageForFairLending?(opts: {
    since: Date;
  }): Promise<{ decisions: number; captured: number }>;
}

/**
 * Raised when the durable write fails. The original cause is attached; the
 * caller (P7 handler) maps this to a 5xx so the client retries under the same
 * derived idempotency key — fail-closed, retry-safe (ADR-0033).
 */
export class DecisionPersistenceError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message);
    this.name = 'DecisionPersistenceError';
    if (options?.cause !== undefined) {
      (this as { cause?: unknown }).cause = options.cause;
    }
  }
}
