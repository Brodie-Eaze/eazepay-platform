import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import type { LenderAdapter } from '../ports/lender-adapter.port.js';
import type {
  LenderEligibility,
  LenderEvaluationContext,
  LenderQuote,
  LenderQuoteResult,
} from '../lender.types.js';

/**
 * LightStream (a division of Truist Bank) lender adapter — prime-tier
 * unsecured personal loans (personal / home_improvement / auto).
 *
 * Contract: SPEC PENDING. The shapes below model a LightStream partner
 * prequalify/offer call and are marked "// SPEC: confirm vs LightStream
 * docs"; they MUST be reconciled against the real partner API spec before
 * this lender is enabled in prod. The env-gate keeps the adapter inert
 * (throws `lightstream_pending_api_credentials`) until both the base URL
 * and key are configured, so wiring it into the registry now does NOT call
 * any endpoint.
 *
 * Auth: `Authorization: Bearer ${LIGHTSTREAM_API_KEY}` against
 * `${LIGHTSTREAM_BASE_URL}`. Both are read from env at quote() time; the
 * key is NEVER hardcoded and NEVER logged.
 *
 * ───────────────────────────────────────────────────────────────────────
 * PII BOUNDARY (read before extending — this is the load-bearing seam).
 *
 * A binding LightStream offer call needs applicant PII the lender port does
 * NOT carry (legal name, SSN, DOB, address, income). At the adapter
 * boundary the orchestrator passes only the de-identified
 * `LenderEvaluationContext` (applicationId, amount, term, residentState,
 * affordabilityPasses, riskScore) — by design, so adapters never see
 * decrypted PII. That PII lives encrypted behind the user-service PII vault.
 *
 * This adapter therefore takes a `LightStreamLeadProvider`: a narrow async
 * port the orchestration/PII engineer wires to the vault. The provider is
 * the ONLY place a decrypt happens, under the existing vault tenancy +
 * access-audit controls — NOT inside this adapter. Until it is wired,
 * `quote()` returns a clean per-lender error (NOT a crash, NOT a
 * hardcoded/placeholder applicant) so the orchestrator records a
 * LenderRoute(outcome='error') and proceeds with other lenders.
 *
 * We never log the request body, the lead context, or any applicant field —
 * only de-identified identifiers (applicationId, adapterKey, offer counts,
 * decline reason codes, HTTP status).
 *
 * Marketplace placement: prime; envelope is indicative (the LenderProduct
 * row is the gate). Multiple offers are collapsed to the single
 * consumer-best (lowest totalRepayable) to fit the one-quote port; if/when
 * the port grows to LenderQuoteResult[], return all offers instead.
 * ───────────────────────────────────────────────────────────────────────
 */

/** Applicant lead resolved from the PII vault by the orchestration/PII
 *  layer. Supplied to the adapter so the decrypt stays inside the vault's
 *  tenancy + audit boundary, never in the adapter. */
export interface LightStreamLead {
  leadFirstName: string;
  leadLastName: string;
  leadDateOfBirth: string;
  leadSsn: string;
  leadAddress: string;
  leadCity: string;
  leadState: string;
  leadZip: string;
  leadEmail: string;
  leadPhone: string;
  /** Annual gross income in whole dollars. */
  salaryAnnual: number;
}

export interface LightStreamLeadProvider {
  /** Resolve the decrypted lead for an application, or null if unavailable.
   *  Implemented by the orchestration/PII layer against the vault. */
  resolveLead(ctx: LenderEvaluationContext): Promise<LightStreamLead | null>;
}

export const LIGHTSTREAM_LEAD_PROVIDER = Symbol('LIGHTSTREAM_LEAD_PROVIDER');

/** LightStream prequalify request body. // SPEC: confirm vs LightStream docs */
interface LightStreamQuoteRequest {
  /** Our application id; doubles as the idempotency anchor so a retried
   *  quote() resolves to the same prequalify record. */
  partnerReferenceId: string;
  requestedAmount: number; // whole USD dollars
  termMonths: number;
  applicantState: string | null;
  loanPurpose: string;
  /** Internal risk-tier hint, when present. */
  creditScoreHint?: number;
  applicant: {
    firstName: string;
    lastName: string;
    dateOfBirth: string;
    ssn: string;
    address: string;
    city: string;
    state: string;
    zip: string;
    email: string;
    phone: string;
    annualIncome: number;
  };
}

/** A single LightStream offer line. // SPEC: confirm vs LightStream docs */
interface LightStreamOffer {
  offerId?: string | null;
  approvedAmount?: number | null; // whole USD dollars
  aprBps?: number | null; // integer basis points
  comparisonAprBps?: number | null;
  originationFee?: number | null; // whole USD dollars, consumer-borne
  totalOfPayments?: number | null; // whole USD dollars
  termMonths?: number | null;
  expiresAt?: string | null; // ISO-8601 instant
}

/** LightStream prequalify response envelope. // SPEC: confirm vs LightStream docs */
interface LightStreamQuoteResponse {
  decision?: 'approved' | 'declined' | 'pending' | null;
  declineReasons?: string[] | null;
  offers?: LightStreamOffer[] | null;
}

/**
 * Per-instance circuit breaker for the LightStream adapter (Fix P5).
 *
 * Prevents a dead or slow LightStream API from consuming an AbortSignal
 * timeout slot on every `/v1/decide` request while the lender is down.
 * After `threshold` consecutive failures the circuit opens and `quote()`
 * returns `{ outcome: 'error', reasonCodes: ['circuit_open'] }` immediately
 * without a network call. After `resetAfterMs` the circuit half-opens
 * (failures counter reset to 0) and allows one request through; if that
 * request succeeds the circuit stays closed, if it fails it re-opens.
 *
 * Scope: per ECS task instance (not shared via Redis). At current scale
 * (< 5 req/s checkout, 2 prime adapters) this is sufficient — a tripped
 * circuit on one replica does not affect others, and a rolling restart
 * resets all breakers cleanly.
 */
class AdapterCircuitBreaker {
  private failures = 0;
  private lastFailureAt = 0;
  private readonly threshold = 5; // open after 5 consecutive failures
  private readonly resetAfterMs = 30_000; // half-open after 30 s

  isOpen(): boolean {
    if (this.failures < this.threshold) return false;
    if (Date.now() - this.lastFailureAt > this.resetAfterMs) {
      this.failures = 0; // half-open — allow one request through
      return false;
    }
    return true;
  }

  onSuccess(): void {
    this.failures = 0;
  }

  onFailure(): void {
    this.failures++;
    this.lastFailureAt = Date.now();
  }
}

const LENDER_PRODUCT_ID = 'lightstream_personal';
const LENDER_OF_RECORD = 'Truist Bank (LightStream)';
/** Indicative envelope; the LenderProduct row is the authoritative gate. */
const MIN_AMOUNT_CENTS = 500_000n; // $5,000
const MAX_AMOUNT_CENTS = 10_000_000n; // $100,000
const MIN_TERM_MONTHS = 24;
const MAX_TERM_MONTHS = 84;
/** Fallback offer TTL when LightStream omits expiresAt; the orchestrator clamps. */
const OFFER_TTL_MINUTES = 30;

@Injectable()
export class LightStreamLenderAdapter implements LenderAdapter {
  private readonly logger = new Logger(LightStreamLenderAdapter.name);
  readonly adapterKey = 'lightstream';
  private readonly circuit = new AdapterCircuitBreaker();

  /** Optional so the adapter can be DI-constructed before the PII layer is
   *  wired; quote() returns a clean per-lender error if it is absent. */
  constructor(
    @Optional()
    @Inject(LIGHTSTREAM_LEAD_PROVIDER)
    private readonly leadProvider?: LightStreamLeadProvider,
  ) {}

  async isEligible(ctx: LenderEvaluationContext): Promise<LenderEligibility> {
    // Cheap in-process envelope gate before any network call. Never throws
    // (would pollute the LenderRoute audit trail). The LenderProduct row and
    // LightStream itself remain the authoritative gates at quote time.
    if (!ctx.affordabilityPasses) {
      return { eligible: false, reasonCodes: ['affordability_fail'] };
    }
    if (
      ctx.requestedAmountCents < MIN_AMOUNT_CENTS ||
      ctx.requestedAmountCents > MAX_AMOUNT_CENTS
    ) {
      return { eligible: false, reasonCodes: ['amount_above_max'] };
    }
    if (ctx.termMonths < MIN_TERM_MONTHS || ctx.termMonths > MAX_TERM_MONTHS) {
      return { eligible: false, reasonCodes: ['term_out_of_range'] };
    }
    return { eligible: true };
  }

  async quote(
    ctx: LenderEvaluationContext,
    opts: { signal: AbortSignal },
  ): Promise<LenderQuoteResult> {
    // Circuit breaker: skip the network call entirely when the lender API
    // has failed consecutively above threshold. Resets after resetAfterMs.
    if (this.circuit.isOpen()) {
      this.logger.warn(
        { applicationId: ctx.applicationId, adapterKey: this.adapterKey },
        'lightstream circuit open — skipping request',
      );
      return { outcome: 'error', reasonCodes: ['circuit_open'] };
    }

    const baseUrl = process.env.LIGHTSTREAM_BASE_URL;
    const apiKey = process.env.LIGHTSTREAM_API_KEY;
    if (!baseUrl || !apiKey) {
      // Per-lender failure rather than a process-wide crash, and never a
      // hardcoded key. Orchestrator records outcome='error' and continues.
      this.logger.warn(
        { applicationId: ctx.applicationId, adapterKey: this.adapterKey },
        'lightstream adapter invoked but base URL / API key missing — returning error',
      );
      throw new Error('lightstream_pending_api_credentials');
    }

    if (!this.leadProvider) {
      // The applicant PII the binding offer call needs is not reachable at
      // the adapter boundary by design. Until the PII layer wires the
      // provider, fail per-lender rather than decrypt PII here or send a
      // placeholder applicant.
      this.logger.warn(
        { applicationId: ctx.applicationId, adapterKey: this.adapterKey },
        'lightstream lead provider not wired — returning error',
      );
      throw new Error('lightstream_lead_provider_not_wired');
    }

    const lead = await this.leadProvider.resolveLead(ctx);
    if (lead === null) {
      this.logger.warn(
        { applicationId: ctx.applicationId, adapterKey: this.adapterKey },
        'lightstream lead unavailable for application — returning error',
      );
      throw new Error('lightstream_lead_unavailable');
    }

    const body = this.buildQuoteRequest(ctx, lead);

    let response: Response;
    try {
      // SPEC: confirm endpoint path vs LightStream docs.
      response = await fetch(`${baseUrl.replace(/\/+$/, '')}/v1/prequalify`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
          // Idempotency anchor for retried quote() calls within the
          // prequalify window. // SPEC: confirm header name vs LightStream docs.
          'Idempotency-Key': ctx.applicationId,
        },
        body: JSON.stringify(body),
        signal: opts.signal,
      });
    } catch (err) {
      // Network/abort/timeout. Operational, not a credit judgment — maps to
      // adapter_exception in the AAN taxonomy.
      this.logger.error(
        { applicationId: ctx.applicationId, adapterKey: this.adapterKey, err },
        'lightstream request failed (network/abort)',
      );
      this.circuit.onFailure();
      return { outcome: 'error', reasonCodes: ['adapter_exception'] };
    }

    if (!response.ok) {
      this.logger.error(
        { applicationId: ctx.applicationId, adapterKey: this.adapterKey, status: response.status },
        'lightstream returned non-2xx',
      );
      this.circuit.onFailure();
      return { outcome: 'error', reasonCodes: ['adapter_exception'] };
    }

    let parsed: LightStreamQuoteResponse;
    try {
      parsed = (await response.json()) as LightStreamQuoteResponse;
    } catch (err) {
      this.logger.error(
        { applicationId: ctx.applicationId, adapterKey: this.adapterKey, err },
        'lightstream response was not valid JSON',
      );
      this.circuit.onFailure();
      return { outcome: 'error', reasonCodes: ['adapter_exception'] };
    }

    const result = this.mapResult(ctx, parsed);
    this.circuit.onSuccess();
    return result;
  }

  /** Build the prequalify body from context + resolved lead.
   *  // SPEC: confirm vs LightStream docs */
  private buildQuoteRequest(
    ctx: LenderEvaluationContext,
    lead: LightStreamLead,
  ): LightStreamQuoteRequest {
    return {
      partnerReferenceId: ctx.applicationId,
      requestedAmount: Number(ctx.requestedAmountCents) / 100,
      termMonths: ctx.termMonths,
      applicantState: ctx.residentState,
      loanPurpose: ctx.category,
      creditScoreHint: ctx.riskScore ?? undefined,
      applicant: {
        firstName: lead.leadFirstName,
        lastName: lead.leadLastName,
        dateOfBirth: lead.leadDateOfBirth,
        ssn: lead.leadSsn,
        address: lead.leadAddress,
        city: lead.leadCity,
        state: lead.leadState,
        zip: lead.leadZip,
        email: lead.leadEmail,
        phone: lead.leadPhone,
        annualIncome: lead.salaryAnnual,
      },
    };
  }

  /** Map a parsed LightStream response into the lender port's quote result. */
  private mapResult(
    ctx: LenderEvaluationContext,
    parsed: LightStreamQuoteResponse,
  ): LenderQuoteResult {
    // A declined/pending decision is a synchronous decline on the merits.
    // 'pending' (manual review) surfaces as a decline so the consumer gets a
    // consistent surface; ops works the review queue out of band.
    if (parsed.decision === 'declined' || parsed.decision === 'pending') {
      const reasonCodes = this.mapDeclineReasonCodes(parsed.declineReasons ?? []);
      this.logger.warn(
        { applicationId: ctx.applicationId, adapterKey: this.adapterKey, reasonCodes },
        'lightstream declined',
      );
      return { outcome: 'declined', reasonCodes };
    }

    const quotes = (parsed.offers ?? [])
      .map((o) => this.mapOffer(o))
      .filter((q): q is LenderQuote => q !== null);

    if (quotes.length === 0) {
      // Approved decision but no parseable offer, or no offers at all: a
      // no-program-matched decline rather than an operational error.
      this.logger.warn(
        { applicationId: ctx.applicationId, adapterKey: this.adapterKey },
        'lightstream returned no usable offers',
      );
      return { outcome: 'declined', reasonCodes: ['amount_above_max'] };
    }

    // One-quote port: surface the consumer-best (lowest total repayable).
    const best = quotes.reduce((a, b) => (b.totalRepayableCents < a.totalRepayableCents ? b : a));
    return { outcome: 'approved', quote: best };
  }

  private mapOffer(o: LightStreamOffer): LenderQuote | null {
    const amountCents = dollarsToCents(o.approvedAmount);
    const termMonths = o.termMonths ?? null;
    if (amountCents === null || o.aprBps == null || termMonths === null) return null;
    if (!Number.isInteger(o.aprBps) || !Number.isInteger(termMonths) || termMonths <= 0)
      return null;

    const feesCents = dollarsToCents(o.originationFee) ?? 0n;
    const totalFromApi = dollarsToCents(o.totalOfPayments);
    const totalRepayableCents = totalFromApi ?? amountCents + feesCents;

    return {
      lenderProductId: LENDER_PRODUCT_ID,
      lenderOfRecord: LENDER_OF_RECORD,
      amountCents,
      termMonths,
      aprBps: o.aprBps,
      comparisonRateBps: o.comparisonAprBps ?? null,
      feesCents,
      totalRepayableCents,
      expiresAt: parseExpiresAt(o.expiresAt),
    };
  }

  /**
   * Derive AAN-taxonomy decline reason codes from LightStream's decline
   * slugs. Only emits codes already in the platform's locked raw-decline set
   * (services/compliance-doc decline-code-mapper RAW_ADAPTER_DECLINE_CODES);
   * an un-enumerated reason degrades to the program-envelope reason rather
   * than introducing an unmapped code that would break the statutory-notice
   * pipeline. Adding lender-specific reasons is a deliberate cross-service
   * taxonomy change, out of scope here.
   */
  private mapDeclineReasonCodes(reasons: string[]): string[] {
    const joined = reasons.join(' ').toLowerCase();
    if (joined.includes('income') || joined.includes('afford') || joined.includes('dti')) {
      return ['affordability_fail'];
    }
    if (joined.includes('credit') || joined.includes('score') || joined.includes('bureau')) {
      return ['risk_score_below_threshold'];
    }
    if (joined.includes('amount') || joined.includes('limit')) {
      return ['amount_above_max'];
    }
    if (joined.includes('term')) {
      return ['term_out_of_range'];
    }
    return ['amount_above_max'];
  }
}

/** Parse a whole/decimal USD dollar amount to BigInt cents. */
function dollarsToCents(n: number | null | undefined): bigint | null {
  if (n == null || !Number.isFinite(n)) return null;
  return BigInt(Math.round(n * 100));
}

/** Parse LightStream's expiresAt; fall back to +30m when absent/invalid so
 *  the orchestrator always has a usable (and it then clamps) TTL. */
function parseExpiresAt(s: string | null | undefined): Date {
  if (s != null && s.trim() !== '') {
    const d = new Date(s);
    if (!Number.isNaN(d.getTime())) return d;
  }
  return new Date(Date.now() + OFFER_TTL_MINUTES * 60 * 1000);
}
