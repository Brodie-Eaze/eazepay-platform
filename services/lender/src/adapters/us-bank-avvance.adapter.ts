import { Injectable, Logger } from '@nestjs/common';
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
 * U.S. Bank Avvance lender adapter — point-of-sale installment financing
 * (Avvance is U.S. Bank's merchant-embedded instalment-loan product),
 * routed in the home_improvement / retail verticals.
 *
 * Contract: SPEC PENDING. The shapes below are a best-effort model of an
 * Avvance prequalify/offer call and are marked "// SPEC: confirm vs Avvance
 * docs" — they MUST be reconciled against the real Avvance partner API spec
 * before this lender is enabled in prod. The env-gate keeps the adapter
 * inert (throws `us_bank_avvance_pending_api_credentials`) until both the
 * base URL and key are configured, so wiring it into the registry now does
 * NOT call any endpoint.
 *
 * Auth: `Authorization: Bearer ${US_BANK_AVVANCE_API_KEY}` against
 * `${US_BANK_AVVANCE_BASE_URL}`. Both are read from env at quote() time;
 * the key is NEVER hardcoded and NEVER logged.
 *
 * Distinct from `us_bank` (the U.S. Bank personal-loan adapter): Avvance is
 * a separate U.S. Bank product line with its own credentials, envelope and
 * endpoint, so it ships as its own adapterKey (`us_bank_avvance`).
 *
 * PII boundary: like every adapter, only the de-identified
 * `LenderEvaluationContext` (applicationId, amount, term, residentState,
 * affordabilityPasses, riskScore) crosses this seam. Avvance's full
 * prequalify call needs applicant PII; when the contract is confirmed that
 * PII MUST arrive via a narrow vault-backed provider (mirror
 * CoveredCareLeadProvider), never decrypted in this adapter. The current
 * de-identified prequalify body is what we send for the soft-pull / catalog
 * prequal world; the binding-offer world is gated on the provider landing.
 *
 * We never log the request body or any applicant field — only
 * de-identified identifiers (applicationId, adapterKey, offer counts,
 * decline reason codes, HTTP status).
 *
 * Marketplace placement: home_improvement / retail; envelope is indicative
 * (the LenderProduct row is the gate). Multiple Avvance offers are collapsed
 * to the single consumer-best offer (lowest totalRepayable) to fit the
 * one-quote port; if/when the port grows to LenderQuoteResult[], return all.
 */

/** Avvance prequalify request body. // SPEC: confirm vs Avvance docs */
interface AvvanceQuoteRequest {
  /** Our application id; doubles as the Avvance idempotency anchor so a
   *  retried quote() resolves to the same prequalify record. */
  merchantReferenceId: string;
  requestedAmount: number; // whole USD dollars // SPEC: confirm vs Avvance docs
  termMonths: number;
  applicantState: string | null;
  /** Internal risk-tier hint, when present. // SPEC: confirm vs Avvance docs */
  creditScoreHint?: number;
}

/** A single Avvance offer line. // SPEC: confirm vs Avvance docs */
interface AvvanceOffer {
  offerId?: string | null;
  approvedAmount?: number | null; // whole USD dollars
  aprBps?: number | null; // integer basis points
  comparisonAprBps?: number | null;
  originationFee?: number | null; // whole USD dollars, consumer-borne
  totalOfPayments?: number | null; // whole USD dollars
  termMonths?: number | null;
  /** ISO-8601 instant the offer expires. // SPEC: confirm vs Avvance docs */
  expiresAt?: string | null;
}

/** Avvance prequalify response envelope. // SPEC: confirm vs Avvance docs */
interface AvvanceQuoteResponse {
  decision?: 'approved' | 'declined' | 'pending' | null;
  /** Avvance decline reason slugs, when declined. // SPEC: confirm vs Avvance docs */
  declineReasons?: string[] | null;
  offers?: AvvanceOffer[] | null;
}

const LENDER_PRODUCT_ID = 'us_bank_avvance_installment';
const LENDER_OF_RECORD = 'U.S. Bank, National Association (Avvance)';
/** Fallback offer TTL when Avvance omits expiresAt; the orchestrator clamps. */
const OFFER_TTL_MINUTES = 30;

@Injectable()
export class UsBankAvvanceLenderAdapter implements LenderAdapter {
  private readonly logger = new Logger(UsBankAvvanceLenderAdapter.name);
  readonly adapterKey = 'us_bank_avvance';
  /** Per-instance resilience (ADR-0040): fast-fail a dead lender, shed a
   *  saturated one. Each adapter owns its own breaker + bulkhead state. */
  private readonly circuit = new AdapterCircuitBreaker();
  private readonly bulkhead = new AdapterBulkhead();

  async isEligible(_ctx: LenderEvaluationContext): Promise<LenderEligibility> {
    // Eligibility is evaluated BEFORE quote(); never throw here (would
    // pollute the LenderRoute audit trail). Envelope gating is enforced by
    // the LenderProduct row and by Avvance itself at quote time.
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
            'us_bank_avvance bulkhead full — shedding request',
          ),
        onCircuitOpen: () =>
          this.logger.warn(
            { applicationId: ctx.applicationId, adapterKey: this.adapterKey },
            'us_bank_avvance circuit open — skipping request',
          ),
      },
      () => this.runQuote(ctx, opts),
    );
  }

  private async runQuote(
    ctx: LenderEvaluationContext,
    opts: { signal: AbortSignal },
  ): Promise<LenderQuoteResult> {
    const baseUrl = process.env.US_BANK_AVVANCE_BASE_URL;
    const apiKey = process.env.US_BANK_AVVANCE_API_KEY;
    if (!baseUrl || !apiKey) {
      // Per-lender failure rather than a process-wide crash, and never a
      // hardcoded key. Orchestrator records outcome='error' and continues.
      this.logger.warn(
        { applicationId: ctx.applicationId, adapterKey: this.adapterKey },
        'us_bank_avvance adapter invoked but base URL / API key missing — returning error',
      );
      throw new Error('us_bank_avvance_pending_api_credentials');
    }

    const body = this.buildQuoteRequest(ctx);

    let response: Response;
    try {
      // SPEC: confirm endpoint path vs Avvance docs.
      response = await fetch(`${baseUrl.replace(/\/+$/, '')}/v1/prequalify`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
          // Idempotency anchor for retried quote() calls within the
          // prequalify window. // SPEC: confirm header name vs Avvance docs.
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
        'us_bank_avvance request failed (network/abort)',
      );
      this.circuit.onFailure();
      return { outcome: 'error', reasonCodes: ['adapter_exception'] };
    }

    if (!response.ok) {
      this.logger.error(
        { applicationId: ctx.applicationId, adapterKey: this.adapterKey, status: response.status },
        'us_bank_avvance returned non-2xx',
      );
      this.circuit.onFailure();
      return { outcome: 'error', reasonCodes: ['adapter_exception'] };
    }

    let parsed: AvvanceQuoteResponse;
    try {
      parsed = (await response.json()) as AvvanceQuoteResponse;
    } catch (err) {
      this.logger.error(
        { applicationId: ctx.applicationId, adapterKey: this.adapterKey, err },
        'us_bank_avvance response was not valid JSON',
      );
      this.circuit.onFailure();
      return { outcome: 'error', reasonCodes: ['adapter_exception'] };
    }

    // A clean, parseable response (approved OR a credit decline) closes the
    // circuit: the lender API is healthy. A decline is NOT a breaker failure.
    this.circuit.onSuccess();
    return this.mapResult(ctx, parsed);
  }

  /** Build the de-identified prequalify body. // SPEC: confirm vs Avvance docs */
  private buildQuoteRequest(ctx: LenderEvaluationContext): AvvanceQuoteRequest {
    return {
      merchantReferenceId: ctx.applicationId,
      requestedAmount: Number(ctx.requestedAmountCents) / 100,
      termMonths: ctx.termMonths,
      applicantState: ctx.residentState,
      creditScoreHint: ctx.riskScore ?? undefined,
    };
  }

  /** Map a parsed Avvance response into the lender port's quote result. */
  private mapResult(ctx: LenderEvaluationContext, parsed: AvvanceQuoteResponse): LenderQuoteResult {
    // A declined/pending decision is a synchronous decline on the merits.
    // 'pending' (manual review) surfaces as a decline so the consumer gets a
    // consistent surface; ops works the review queue out of band.
    if (parsed.decision === 'declined' || parsed.decision === 'pending') {
      const reasonCodes = this.mapDeclineReasonCodes(parsed.declineReasons ?? []);
      this.logger.warn(
        { applicationId: ctx.applicationId, adapterKey: this.adapterKey, reasonCodes },
        'us_bank_avvance declined',
      );
      return { outcome: 'declined', reasonCodes };
    }

    const quotes = this.mapOffers(parsed.offers ?? []);

    if (quotes.length === 0) {
      // Approved decision but no parseable offer, or no offers at all: a
      // no-program-matched decline rather than an operational error.
      this.logger.warn(
        { applicationId: ctx.applicationId, adapterKey: this.adapterKey },
        'us_bank_avvance returned no usable offers',
      );
      return { outcome: 'declined', reasonCodes: ['amount_above_max'] };
    }

    // One-quote port: surface the consumer-best (lowest total repayable).
    const best = quotes.reduce((a, b) => (b.totalRepayableCents < a.totalRepayableCents ? b : a));
    return { outcome: 'approved', quote: best };
  }

  /** Map Avvance offers to LenderQuote[], dropping any that lack the minimum
   *  comparable fields. Returns all parseable offers (the caller collapses to
   *  the consumer-best for the one-quote port). */
  private mapOffers(offers: AvvanceOffer[]): LenderQuote[] {
    return offers.map((o) => this.mapOffer(o)).filter((q): q is LenderQuote => q !== null);
  }

  private mapOffer(o: AvvanceOffer): LenderQuote | null {
    const amountCents = dollarsToCents(o.approvedAmount);
    const termMonths = o.termMonths ?? null;
    if (amountCents === null || o.aprBps == null || termMonths === null) return null;
    if (!Number.isInteger(o.aprBps) || !Number.isInteger(termMonths) || termMonths <= 0)
      return null;

    const feesCents = dollarsToCents(o.originationFee) ?? 0n;
    const totalFromApi = dollarsToCents(o.totalOfPayments);
    // Prefer Avvance's stated total of payments; fall back to principal+fees
    // when absent so the offer is still comparable.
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
   * Derive AAN-taxonomy decline reason codes from Avvance's decline slugs.
   * Only emits codes already in the platform's locked raw-decline set
   * (services/compliance-doc decline-code-mapper RAW_ADAPTER_DECLINE_CODES);
   * an un-enumerated Avvance reason degrades to the program-envelope reason
   * rather than introducing an unmapped code that would break the
   * statutory-notice pipeline. Adding Avvance-specific reasons is a
   * deliberate cross-service taxonomy change, out of scope here.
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
    // Default: an unmapped/empty decline maps to the program-envelope reason.
    // In-taxonomy and honest for "no Avvance program matched".
    return ['amount_above_max'];
  }
}

/** Parse a whole/decimal USD dollar amount to BigInt cents. */
function dollarsToCents(n: number | null | undefined): bigint | null {
  if (n == null || !Number.isFinite(n)) return null;
  // Round to nearest cent to avoid float drift before going to BigInt.
  return BigInt(Math.round(n * 100));
}

/** Parse Avvance's expiresAt; fall back to +30m when absent/invalid so the
 *  orchestrator always has a usable (and it then clamps) TTL. */
function parseExpiresAt(s: string | null | undefined): Date {
  if (s != null && s.trim() !== '') {
    const d = new Date(s);
    if (!Number.isNaN(d.getTime())) return d;
  }
  return new Date(Date.now() + OFFER_TTL_MINUTES * 60 * 1000);
}
