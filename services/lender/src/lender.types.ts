import type {
  LenderTier as PrismaLenderTier,
  LoanCategory as PrismaLoanCategory,
} from '@prisma/client';

export type LenderTier = PrismaLenderTier;
export type LoanCategory = PrismaLoanCategory;

/** Application context handed to lender adapters at evaluation time. */
export interface LenderEvaluationContext {
  applicationId: string;
  userId: string;
  category: LoanCategory;
  requestedAmountCents: bigint;
  termMonths: number;
  /** US-state of residence; used for state-rules-matrix gating. */
  residentState: string | null;
  /** True if the orchestrator's affordability check passed. Adapters may
   *  apply their own additional rules but cannot ignore this signal. */
  affordabilityPasses: boolean;
  /** Risk-tier hint from the decision service, if any. */
  riskScore: number | null;
}

export interface LenderQuote {
  lenderProductId: string;
  lenderOfRecord: string;
  amountCents: bigint;
  termMonths: number;
  aprBps: number;
  comparisonRateBps: number | null;
  feesCents: bigint;
  totalRepayableCents: bigint;
  /** Wall-clock validity for the offer. Orchestrator clamps to its own
   *  ceiling regardless of what the adapter returns. */
  expiresAt: Date;
}

export type LenderEligibility = { eligible: true } | { eligible: false; reasonCodes: string[] };

export type LenderQuoteResult =
  | { outcome: 'approved'; quote: LenderQuote }
  | { outcome: 'declined'; reasonCodes: string[] }
  | { outcome: 'error'; reasonCodes: string[] };

// ─────────────────────────────────────────────────────────────────────────
// Booking — the hard-pull-and-book step (ADR-0034).
// ─────────────────────────────────────────────────────────────────────────
// quote() is the SOFT-pull prequal (no consumer notification, no bureau hit).
// book() is the HARD-pull-and-book step that fires AFTER the consumer
// affirmatively selects an offer AND gives explicit per-lender hard-pull
// authorization. A hard inquiry hits the bureau and is consumer-facing, so it
// must never fire on prequal or without authorization — the orchestrator gates
// this before calling book(), and the de-identified context below carries a
// vault REFERENCE (never PII) the adapter resolves behind the vault boundary.

/**
 * De-identified booking context handed to a lender adapter's book(). Mirrors
 * LenderEvaluationContext's PII-free contract: it carries the chosen offer's
 * terms (the consumer's CHOICE — never re-ranked by EazePay economics) plus a
 * vault REFERENCE that lets the adapter's lead/subject provider resolve the
 * PII the hard pull needs, behind the vault tenancy + audit boundary. The PII
 * itself NEVER appears here.
 */
export interface LenderBookingContext {
  applicationId: string;
  userId: string;
  /** The selected Offer's id — the consumer's affirmative choice. */
  offerId: string;
  category: LoanCategory;
  residentState: string | null;
  /** Chosen offer economics (snapshotted from the selected Offer). */
  amountCents: bigint;
  termMonths: number;
  aprBps: number;
  /** Lender-of-record snapshotted on the selected offer. */
  lenderOfRecord: string;
  /**
   * Opaque vault reference (today: the userId) the adapter's PII provider
   * resolves the decrypted applicant from. NEVER the PII itself. The decrypt
   * happens inside the provider, under the vault's audit boundary.
   */
  subjectRef: string;
  /**
   * Explicit per-lender hard-pull authorization timestamp (FCRA). Present only
   * because the orchestrator already captured it; the adapter passes it
   * through to the lender as the consumer's credit-check consent. The
   * orchestrator NEVER calls book() without this set.
   */
  consumerAuthorizationAt: Date;
}

/**
 * Result of a hard-pull-and-book attempt. Discriminated union:
 *  - `booked`               — loan booked; lenderReference is the lender's id.
 *  - `declined_on_hard_pull`— a HARD-pull credit denial. This IS an adverse
 *                             action (Reg B): the orchestrator routes it to the
 *                             real AAN path with these reason codes.
 *  - `error`                — operational failure (network / non-2xx / parse /
 *                             timeout). NOT an adverse action → restore status.
 *  - `not_supported`        — the adapter does not implement booking yet (the
 *                             port default). NOT an adverse action.
 */
export type LenderBookingResult =
  | {
      outcome: 'booked';
      lenderReference: string;
      bookedAmountCents?: bigint;
      bookedTermMonths?: number;
    }
  | { outcome: 'declined_on_hard_pull'; reasonCodes: string[] }
  | { outcome: 'error'; reasonCodes: string[] }
  | { outcome: 'not_supported' };
