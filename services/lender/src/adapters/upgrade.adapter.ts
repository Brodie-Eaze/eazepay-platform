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
 * Upgrade, Inc. lender adapter — prime-tier personal loans (loans
 * originated through Upgrade's partner banks), routed in the personal /
 * home_improvement / consolidation verticals.
 *
 * Contract: SPEC PENDING. The shapes below model an Upgrade partner
 * prequalify/offer call and are marked "// SPEC: confirm vs Upgrade docs";
 * they MUST be reconciled against the real partner API spec before this
 * lender is enabled in prod. The env-gate keeps the adapter inert (throws
 * `upgrade_pending_api_credentials`) until both the base URL and key are
 * configured, so wiring it into the registry now does NOT call any endpoint.
 *
 * Auth: `Authorization: Bearer ${UPGRADE_API_KEY}` against
 * `${UPGRADE_BASE_URL}`. Both are read from env at quote() time; the key is
 * NEVER hardcoded and NEVER logged.
 *
 * ───────────────────────────────────────────────────────────────────────
 * PII BOUNDARY (read before extending — this is the load-bearing seam).
 *
 * A binding Upgrade offer call needs applicant PII the lender port does NOT
 * carry (legal name, SSN, DOB, address, income). At the adapter boundary the
 * orchestrator passes only the de-identified `LenderEvaluationContext` — by
 * design, so adapters never see decrypted PII. That PII lives encrypted
 * behind the user-service PII vault.
 *
 * This adapter therefore takes an `UpgradeLeadProvider`: a narrow async port
 * the orchestration/PII engineer wires to the vault. The provider is the
 * ONLY place a decrypt happens, under the existing vault tenancy +
 * access-audit controls — NOT inside this adapter. Until it is wired,
 * `quote()` returns a clean per-lender error (NOT a crash, NOT a
 * hardcoded/placeholder applicant) so the orchestrator records a
 * LenderRoute(outcome='error') and proceeds with other lenders.
 *
 * We never log the request body or any applicant field — only de-identified
 * identifiers (applicationId, adapterKey, offer counts, decline reason
 * codes, HTTP status).
 *
 * Marketplace placement: prime; envelope is indicative (the LenderProduct
 * row is the gate). Multiple offers are collapsed to the single
 * consumer-best (lowest totalRepayable) to fit the one-quote port; if/when
 * the port grows to LenderQuoteResult[], return all offers instead.
 * ───────────────────────────────────────────────────────────────────────
 */

export interface UpgradeLead {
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

export interface UpgradeLeadProvider {
  /** Resolve the decrypted lead for an application, or null if unavailable.
   *  Implemented by the orchestration/PII layer against the vault. */
  resolveLead(ctx: LenderEvaluationContext): Promise<UpgradeLead | null>;
}

export const UPGRADE_LEAD_PROVIDER = Symbol('UPGRADE_LEAD_PROVIDER');

/** Upgrade prequalify request body. // SPEC: confirm vs Upgrade docs */
interface UpgradeQuoteRequest {
  partnerReferenceId: string;
  requestedAmount: number; // whole USD dollars
  termMonths: number;
  applicantState: string | null;
  loanPurpose: string;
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

/** A single Upgrade offer line. // SPEC: confirm vs Upgrade docs */
interface UpgradeOffer {
  offerId?: string | null;
  approvedAmount?: number | null; // whole USD dollars
  aprBps?: number | null; // integer basis points
  comparisonAprBps?: number | null;
  originationFee?: number | null; // whole USD dollars, consumer-borne
  totalOfPayments?: number | null; // whole USD dollars
  termMonths?: number | null;
  expiresAt?: string | null; // ISO-8601 instant
}

/** Upgrade prequalify response envelope. // SPEC: confirm vs Upgrade docs */
interface UpgradeQuoteResponse {
  decision?: 'approved' | 'declined' | 'pending' | null;
  declineReasons?: string[] | null;
  offers?: UpgradeOffer[] | null;
}

const LENDER_PRODUCT_ID = 'upgrade_personal';
const LENDER_OF_RECORD = 'Upgrade, Inc. (loans by partner banks)';
/** Indicative envelope; the LenderProduct row is the authoritative gate. */
const MIN_AMOUNT_CENTS = 500_000n; // $5,000
const MAX_AMOUNT_CENTS = 10_000_000n; // $100,000
const MIN_TERM_MONTHS = 24;
const MAX_TERM_MONTHS = 84;
const OFFER_TTL_MINUTES = 30;

@Injectable()
export class UpgradeLenderAdapter implements LenderAdapter {
  private readonly logger = new Logger(UpgradeLenderAdapter.name);
  readonly adapterKey = 'upgrade';
  /** Per-instance resilience (ADR-0040): fast-fail a dead lender, shed a
   *  saturated one. Each adapter owns its own breaker + bulkhead state. */
  private readonly circuit = new AdapterCircuitBreaker();
  private readonly bulkhead = new AdapterBulkhead();

  constructor(
    @Optional()
    @Inject(UPGRADE_LEAD_PROVIDER)
    private readonly leadProvider?: UpgradeLeadProvider,
  ) {}

  async isEligible(ctx: LenderEvaluationContext): Promise<LenderEligibility> {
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
            'upgrade bulkhead full — shedding request',
          ),
        onCircuitOpen: () =>
          this.logger.warn(
            { applicationId: ctx.applicationId, adapterKey: this.adapterKey },
            'upgrade circuit open — skipping request',
          ),
      },
      () => this.runQuote(ctx, opts),
    );
  }

  private async runQuote(
    ctx: LenderEvaluationContext,
    opts: { signal: AbortSignal },
  ): Promise<LenderQuoteResult> {
    const baseUrl = process.env.UPGRADE_BASE_URL;
    const apiKey = process.env.UPGRADE_API_KEY;
    if (!baseUrl || !apiKey) {
      this.logger.warn(
        { applicationId: ctx.applicationId, adapterKey: this.adapterKey },
        'upgrade adapter invoked but base URL / API key missing — returning error',
      );
      throw new Error('upgrade_pending_api_credentials');
    }

    if (!this.leadProvider) {
      this.logger.warn(
        { applicationId: ctx.applicationId, adapterKey: this.adapterKey },
        'upgrade lead provider not wired — returning error',
      );
      throw new Error('upgrade_lead_provider_not_wired');
    }

    const lead = await this.leadProvider.resolveLead(ctx);
    if (lead === null) {
      this.logger.warn(
        { applicationId: ctx.applicationId, adapterKey: this.adapterKey },
        'upgrade lead unavailable for application — returning error',
      );
      throw new Error('upgrade_lead_unavailable');
    }

    const body = this.buildQuoteRequest(ctx, lead);

    let response: Response;
    try {
      // SPEC: confirm endpoint path vs Upgrade docs.
      response = await fetch(`${baseUrl.replace(/\/+$/, '')}/v1/prequalify`, {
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
        'upgrade request failed (network/abort)',
      );
      this.circuit.onFailure();
      return { outcome: 'error', reasonCodes: ['adapter_exception'] };
    }

    if (!response.ok) {
      this.logger.error(
        { applicationId: ctx.applicationId, adapterKey: this.adapterKey, status: response.status },
        'upgrade returned non-2xx',
      );
      this.circuit.onFailure();
      return { outcome: 'error', reasonCodes: ['adapter_exception'] };
    }

    let parsed: UpgradeQuoteResponse;
    try {
      parsed = (await response.json()) as UpgradeQuoteResponse;
    } catch (err) {
      this.logger.error(
        { applicationId: ctx.applicationId, adapterKey: this.adapterKey, err },
        'upgrade response was not valid JSON',
      );
      this.circuit.onFailure();
      return { outcome: 'error', reasonCodes: ['adapter_exception'] };
    }

    // A clean, parseable response (approved OR a credit decline) closes the
    // circuit: the lender API is healthy. A decline is NOT a breaker failure.
    this.circuit.onSuccess();
    return this.mapResult(ctx, parsed);
  }

  /** Build the prequalify body from context + resolved lead.
   *  // SPEC: confirm vs Upgrade docs */
  private buildQuoteRequest(ctx: LenderEvaluationContext, lead: UpgradeLead): UpgradeQuoteRequest {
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

  private mapResult(ctx: LenderEvaluationContext, parsed: UpgradeQuoteResponse): LenderQuoteResult {
    if (parsed.decision === 'declined' || parsed.decision === 'pending') {
      const reasonCodes = this.mapDeclineReasonCodes(parsed.declineReasons ?? []);
      this.logger.warn(
        { applicationId: ctx.applicationId, adapterKey: this.adapterKey, reasonCodes },
        'upgrade declined',
      );
      return { outcome: 'declined', reasonCodes };
    }

    const quotes = (parsed.offers ?? [])
      .map((o) => this.mapOffer(o))
      .filter((q): q is LenderQuote => q !== null);

    if (quotes.length === 0) {
      this.logger.warn(
        { applicationId: ctx.applicationId, adapterKey: this.adapterKey },
        'upgrade returned no usable offers',
      );
      return { outcome: 'declined', reasonCodes: ['amount_above_max'] };
    }

    const best = quotes.reduce((a, b) => (b.totalRepayableCents < a.totalRepayableCents ? b : a));
    return { outcome: 'approved', quote: best };
  }

  private mapOffer(o: UpgradeOffer): LenderQuote | null {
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

  /** Map Upgrade decline slugs to the locked AAN raw-decline taxonomy; an
   *  un-enumerated reason degrades to the program-envelope reason. */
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

/** Parse Upgrade's expiresAt; fall back to +30m when absent/invalid. */
function parseExpiresAt(s: string | null | undefined): Date {
  if (s != null && s.trim() !== '') {
    const d = new Date(s);
    if (!Number.isNaN(d.getTime())) return d;
  }
  return new Date(Date.now() + OFFER_TTL_MINUTES * 60 * 1000);
}
