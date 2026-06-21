import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import type { LenderAdapter } from '../ports/lender-adapter.port.js';
import type {
  LenderEligibility,
  LenderEvaluationContext,
  LenderQuote,
  LenderQuoteResult,
} from '../lender.types.js';
import { AdapterCircuitBreaker } from './_shared/circuit-breaker.js';
import { AdapterBulkhead } from './_shared/bulkhead.js';
import { runResilientQuote } from './_shared/resilient-quote.js';

/**
 * Prism Data cash-flow underwriting adapter — specialty/last-resort tier
 * (registered as `subprime`, the lowest tier in the waterfall enum), routed
 * in the personal / medical / retail verticals.
 *
 * WHAT MAKES THIS ADAPTER DIFFERENT
 * ─────────────────────────────────
 * Every other adapter underwrites off a credit-bureau / FICO score: the
 * applicant has a thick file and the lender prices off it. Prism is the
 * opposite end of the waterfall — it underwrites THIN-FILE / CREDIT-INVISIBLE
 * applicants on BANK-TRANSACTION CASH-FLOW DATA (categorized inflows/outflows
 * derived from a consented bank-data connection), NOT on a FICO score. That
 * is why it sits LAST in the waterfall: it is the program that can still say
 * "approved" for an applicant the prime/near-prime bureau-priced lenders
 * decline for "no credit history" rather than for bad credit.
 *
 * Consequently this adapter does NOT send `ctx.riskScore` (the bureau-score
 * hint) as the basis of the decision — Prism's signal is the cash-flow
 * attribute bundle (e.g. average monthly net deposits, deposit volatility,
 * NSF/overdraft count, days-since-last-negative-balance). Those attributes
 * are derived ONLY from a consented bank-data connection and are resolved by
 * the same vault-backed provider seam as PII, never assembled in the adapter.
 *
 * Contract: SPEC PENDING. The shapes below model a Prism cash-flow
 * decisioning call and are marked "// SPEC: confirm vs Prism docs"; they MUST
 * be reconciled against the real Prism API spec before this lender is enabled
 * in prod. The env-gate keeps the adapter inert (throws
 * `prism_cashflow_pending_api_credentials`) until both the base URL and key
 * are configured, so wiring it into the registry now does NOT call any
 * endpoint.
 *
 * Auth: `Authorization: Bearer ${PRISM_API_KEY}` against `${PRISM_BASE_URL}`.
 * Both are read from env at quote() time; the key is NEVER hardcoded and
 * NEVER logged.
 *
 * ───────────────────────────────────────────────────────────────────────
 * PII / FINANCIAL-DATA BOUNDARY (read before extending — load-bearing seam).
 *
 * Cash-flow underwriting needs both applicant PII (legal name, SSN, DOB,
 * address) AND the categorized bank-transaction attribute bundle — neither
 * of which the lender port carries. At the adapter boundary the orchestrator
 * passes only the de-identified `LenderEvaluationContext`, so the adapter
 * never sees decrypted PII or raw transaction data. Both live encrypted
 * behind the user-service vault (PII) and the bank-data store (transactions).
 *
 * This adapter therefore takes a `PrismCashflowLeadProvider`: a narrow async
 * port the orchestration/PII engineer wires to the vault + bank-data store.
 * The provider is the ONLY place a decrypt / cash-flow assembly happens,
 * under the existing tenancy + access-audit controls — NOT inside this
 * adapter. Until it is wired, `quote()` returns a clean per-lender error (NOT
 * a crash, NOT a hardcoded/placeholder applicant, NOT fabricated cash-flow)
 * so the orchestrator records a LenderRoute(outcome='error') and proceeds.
 *
 * FAIR LENDING: the cash-flow attributes provided here MUST be limited to
 * financial-behavior signals. No prohibited-basis field (race, sex, age,
 * marital status, national origin, receipt of public assistance, etc.) is
 * accepted by this adapter and none may be introduced into the attribute
 * bundle — doing so would taint a cash-flow model with a Reg B violation.
 *
 * We never log the request body, the lead, or any cash-flow attribute — only
 * de-identified identifiers (applicationId, adapterKey, offer counts, decline
 * reason codes, HTTP status).
 *
 * Marketplace placement: subprime/specialty (last in the waterfall).
 * Multiple offers are collapsed to the single consumer-best (lowest
 * totalRepayable) to fit the one-quote port; if/when the port grows to
 * LenderQuoteResult[], return all offers instead.
 * ───────────────────────────────────────────────────────────────────────
 */

/**
 * Categorized cash-flow attribute bundle — financial-behavior signals ONLY.
 * Derived from a consented bank-data connection by the provider. This is the
 * underwriting basis, in place of a bureau score. NO prohibited-basis field
 * belongs here (see FAIR LENDING note above).
 */
export interface PrismCashflowAttributes {
  /** Average monthly net deposits, whole USD dollars. */
  avgMonthlyNetDepositsUsd: number;
  /** Coefficient of variation of monthly deposits (volatility); unitless. */
  depositVolatility: number;
  /** Count of NSF / overdraft events in the lookback window. */
  nsfCount: number;
  /** Days since the most recent negative end-of-day balance. */
  daysSinceLastNegativeBalance: number;
  /** Number of months of bank history the bundle was computed over. */
  historyMonths: number;
}

/** Applicant lead + consented cash-flow bundle, resolved from the vault +
 *  bank-data store by the orchestration/PII layer. */
export interface PrismCashflowLead {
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
  /** Categorized cash-flow attributes — the underwriting basis. */
  cashflow: PrismCashflowAttributes;
}

export interface PrismCashflowLeadProvider {
  /** Resolve the decrypted lead + consented cash-flow bundle for an
   *  application, or null if unavailable (e.g. no consented bank-data
   *  connection). Implemented by the orchestration/PII layer. */
  resolveLead(ctx: LenderEvaluationContext): Promise<PrismCashflowLead | null>;
}

export const PRISM_CASHFLOW_LEAD_PROVIDER = Symbol('PRISM_CASHFLOW_LEAD_PROVIDER');

/** Prism cash-flow decisioning request body. // SPEC: confirm vs Prism docs */
interface PrismQuoteRequest {
  partnerReferenceId: string;
  requestedAmount: number; // whole USD dollars
  termMonths: number;
  applicantState: string | null;
  loanPurpose: string;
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
  };
  /** The cash-flow underwriting basis — NOT a bureau score. */
  cashflowAttributes: PrismCashflowAttributes;
}

/** A single Prism offer line. // SPEC: confirm vs Prism docs */
interface PrismOffer {
  offerId?: string | null;
  approvedAmount?: number | null; // whole USD dollars
  aprBps?: number | null; // integer basis points
  comparisonAprBps?: number | null;
  originationFee?: number | null; // whole USD dollars, consumer-borne
  totalOfPayments?: number | null; // whole USD dollars
  termMonths?: number | null;
  expiresAt?: string | null; // ISO-8601 instant
}

/** Prism decisioning response envelope. // SPEC: confirm vs Prism docs */
interface PrismQuoteResponse {
  decision?: 'approved' | 'declined' | 'pending' | null;
  declineReasons?: string[] | null;
  offers?: PrismOffer[] | null;
}

const LENDER_PRODUCT_ID = 'prism_cashflow_personal';
const LENDER_OF_RECORD = 'Prism Data (cash-flow underwriting)';
/** Indicative envelope; the LenderProduct row is the authoritative gate. */
const MIN_AMOUNT_CENTS = 50_000n; // $500
const MAX_AMOUNT_CENTS = 2_500_000n; // $25,000
const MIN_TERM_MONTHS = 6;
const MAX_TERM_MONTHS = 48;
const OFFER_TTL_MINUTES = 30;

@Injectable()
export class PrismCashflowLenderAdapter implements LenderAdapter {
  private readonly logger = new Logger(PrismCashflowLenderAdapter.name);
  readonly adapterKey = 'prism_cashflow';
  /** Per-instance resilience (ADR-0040): fast-fail a dead lender, shed a
   *  saturated one. Each adapter owns its own breaker + bulkhead state. */
  private readonly circuit = new AdapterCircuitBreaker();
  private readonly bulkhead = new AdapterBulkhead();

  constructor(
    @Optional()
    @Inject(PRISM_CASHFLOW_LEAD_PROVIDER)
    private readonly leadProvider?: PrismCashflowLeadProvider,
  ) {}

  async isEligible(ctx: LenderEvaluationContext): Promise<LenderEligibility> {
    // NOTE: unlike the bureau-priced adapters, this specialty program does
    // NOT gate on affordabilityPasses or riskScore here — a thin-file/
    // credit-invisible applicant is exactly who this last-resort program
    // serves, and the cash-flow model (not a bureau score) makes the merits
    // call at quote time. We still apply the amount/term envelope so the
    // orchestrator's hot path skips out-of-envelope requests cheaply.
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
    // Resilience guard (ADR-0040): bulkhead sheds an over-capacity call
    // (bulkhead_full); breaker fast-fails a dead lender (circuit_open) without
    // a network call. On the happy path both are inert and runQuote runs as
    // before. runQuote records breaker success/failure.
    return runResilientQuote(
      {
        bulkhead: this.bulkhead,
        circuit: this.circuit,
        onBulkheadFull: () =>
          this.logger.warn(
            { applicationId: ctx.applicationId, adapterKey: this.adapterKey },
            'prism_cashflow bulkhead full — shedding request',
          ),
        onCircuitOpen: () =>
          this.logger.warn(
            { applicationId: ctx.applicationId, adapterKey: this.adapterKey },
            'prism_cashflow circuit open — skipping request',
          ),
      },
      () => this.runQuote(ctx, opts),
    );
  }

  private async runQuote(
    ctx: LenderEvaluationContext,
    opts: { signal: AbortSignal },
  ): Promise<LenderQuoteResult> {
    const baseUrl = process.env.PRISM_BASE_URL;
    const apiKey = process.env.PRISM_API_KEY;
    if (!baseUrl || !apiKey) {
      this.logger.warn(
        { applicationId: ctx.applicationId, adapterKey: this.adapterKey },
        'prism_cashflow adapter invoked but base URL / API key missing — returning error',
      );
      throw new Error('prism_cashflow_pending_api_credentials');
    }

    if (!this.leadProvider) {
      // PII + consented cash-flow data are not reachable at the adapter
      // boundary by design. Until the provider is wired, fail per-lender
      // rather than decrypt PII or fabricate cash-flow attributes here.
      this.logger.warn(
        { applicationId: ctx.applicationId, adapterKey: this.adapterKey },
        'prism_cashflow lead provider not wired — returning error',
      );
      throw new Error('prism_cashflow_lead_provider_not_wired');
    }

    const lead = await this.leadProvider.resolveLead(ctx);
    if (lead === null) {
      // null commonly means "no consented bank-data connection" — without it
      // there is nothing to underwrite on. Per-lender error, not a decline.
      this.logger.warn(
        { applicationId: ctx.applicationId, adapterKey: this.adapterKey },
        'prism_cashflow lead/cash-flow unavailable for application — returning error',
      );
      throw new Error('prism_cashflow_lead_unavailable');
    }

    const body = this.buildQuoteRequest(ctx, lead);

    let response: Response;
    try {
      // SPEC: confirm endpoint path vs Prism docs.
      response = await fetch(`${baseUrl.replace(/\/+$/, '')}/v1/cashflow-decision`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
          'Idempotency-Key': ctx.applicationId,
        },
        body: JSON.stringify(body),
        signal: opts.signal,
      });
    } catch (err) {
      this.logger.error(
        { applicationId: ctx.applicationId, adapterKey: this.adapterKey, err },
        'prism_cashflow request failed (network/abort)',
      );
      this.circuit.onFailure();
      return { outcome: 'error', reasonCodes: ['adapter_exception'] };
    }

    if (!response.ok) {
      this.logger.error(
        { applicationId: ctx.applicationId, adapterKey: this.adapterKey, status: response.status },
        'prism_cashflow returned non-2xx',
      );
      this.circuit.onFailure();
      return { outcome: 'error', reasonCodes: ['adapter_exception'] };
    }

    let parsed: PrismQuoteResponse;
    try {
      parsed = (await response.json()) as PrismQuoteResponse;
    } catch (err) {
      this.logger.error(
        { applicationId: ctx.applicationId, adapterKey: this.adapterKey, err },
        'prism_cashflow response was not valid JSON',
      );
      this.circuit.onFailure();
      return { outcome: 'error', reasonCodes: ['adapter_exception'] };
    }

    // A clean, parseable response (approved OR a credit decline) closes the
    // circuit: the lender API is healthy. A decline is NOT a breaker failure.
    this.circuit.onSuccess();
    return this.mapResult(ctx, parsed);
  }

  /** Build the cash-flow decisioning body from context + resolved lead.
   *  Sends the cash-flow attribute bundle as the underwriting basis — NOT a
   *  bureau score. // SPEC: confirm vs Prism docs */
  private buildQuoteRequest(
    ctx: LenderEvaluationContext,
    lead: PrismCashflowLead,
  ): PrismQuoteRequest {
    return {
      partnerReferenceId: ctx.applicationId,
      requestedAmount: Number(ctx.requestedAmountCents) / 100,
      termMonths: ctx.termMonths,
      applicantState: ctx.residentState,
      loanPurpose: ctx.category,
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
      },
      cashflowAttributes: lead.cashflow,
    };
  }

  private mapResult(ctx: LenderEvaluationContext, parsed: PrismQuoteResponse): LenderQuoteResult {
    if (parsed.decision === 'declined' || parsed.decision === 'pending') {
      const reasonCodes = this.mapDeclineReasonCodes(parsed.declineReasons ?? []);
      this.logger.warn(
        { applicationId: ctx.applicationId, adapterKey: this.adapterKey, reasonCodes },
        'prism_cashflow declined',
      );
      return { outcome: 'declined', reasonCodes };
    }

    const quotes = (parsed.offers ?? [])
      .map((o) => this.mapOffer(o))
      .filter((q): q is LenderQuote => q !== null);

    if (quotes.length === 0) {
      this.logger.warn(
        { applicationId: ctx.applicationId, adapterKey: this.adapterKey },
        'prism_cashflow returned no usable offers',
      );
      return { outcome: 'declined', reasonCodes: ['amount_above_max'] };
    }

    const best = quotes.reduce((a, b) => (b.totalRepayableCents < a.totalRepayableCents ? b : a));
    return { outcome: 'approved', quote: best };
  }

  private mapOffer(o: PrismOffer): LenderQuote | null {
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
   * Map Prism cash-flow decline slugs to the locked AAN raw-decline taxonomy.
   * Cash-flow declines (insufficient/volatile deposits, NSF history, too
   * little bank history) are an AFFORDABILITY finding in our taxonomy — the
   * model says the consumer's cash flow can't support the loan — NOT a
   * bureau "risk_score_below_threshold", which would be a false adverse-action
   * reason for a program that never looked at a bureau score. An un-enumerated
   * reason degrades to the program-envelope reason.
   */
  private mapDeclineReasonCodes(reasons: string[]): string[] {
    const joined = reasons.join(' ').toLowerCase();
    if (
      joined.includes('income') ||
      joined.includes('afford') ||
      joined.includes('deposit') ||
      joined.includes('cash') ||
      joined.includes('nsf') ||
      joined.includes('overdraft') ||
      joined.includes('insufficient') ||
      joined.includes('history') ||
      joined.includes('dti')
    ) {
      return ['affordability_fail'];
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

/** Parse Prism's expiresAt; fall back to +30m when absent/invalid. */
function parseExpiresAt(s: string | null | undefined): Date {
  if (s != null && s.trim() !== '') {
    const d = new Date(s);
    if (!Number.isNaN(d.getTime())) return d;
  }
  return new Date(Date.now() + OFFER_TTL_MINUTES * 60 * 1000);
}
