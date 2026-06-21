import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import type { LenderAdapter } from '../ports/lender-adapter.port.js';
import type {
  LenderBookingContext,
  LenderBookingResult,
  LenderEligibility,
  LenderEvaluationContext,
  LenderQuote,
  LenderQuoteResult,
} from '../lender.types.js';
import { AdapterCircuitBreaker } from './_shared/circuit-breaker.js';
import { AdapterBulkhead } from './_shared/bulkhead.js';
import { runResilientQuote } from './_shared/resilient-quote.js';

/**
 * Covered Care (CoveredCare.Aggregator.Api) lender adapter — point-of-care
 * medical financing for the MedPay/VetPay verticals.
 *
 * Contract: docs/integrations/covered-care.openapi.json. We call
 * `POST {COVERED_CARE_BASE_URL}/Aggregator/lead-offer-request` with the
 * `LeadOfferRequestModel` body and parse the `CoakResult` response.
 * Auth is the `Ocp-Apim-Subscription-Key` header
 * (ApiKey security scheme), value from `COVERED_CARE_SUBSCRIPTION_KEY`.
 *
 * ───────────────────────────────────────────────────────────────────────
 * PII BOUNDARY (read before extending — this is the load-bearing seam).
 *
 * `/Aggregator/lead-offer-request` REQUIRES per-consumer PII the lender
 * port does NOT carry: legal name, SSN, full street address, DOB, salary,
 * and the procedure(s) being financed (see LeadContactInfo /
 * PatientInformation / Procedures in the contract). At the adapter
 * boundary the orchestrator passes only the de-identified
 * `LenderEvaluationContext` (applicationId, amount, term, residentState,
 * affordabilityPasses, riskScore) — by design, so adapters never see
 * decrypted PII. That PII lives encrypted behind the user-service PII
 * vault (ConsumerProfile.piiCiphertext).
 *
 * This adapter therefore takes a `CoveredCareLeadProvider`: a narrow async
 * port the orchestration/PII engineer wires to the vault. The provider is
 * the ONLY place a decrypt happens, under the existing vault tenancy +
 * access-audit controls — NOT inside this adapter. Until it is wired,
 * `quote()` returns a clean per-lender error (NOT a crash, NOT a
 * hardcoded/placeholder applicant) so the orchestrator records a
 * LenderRoute(outcome='error') and proceeds with other lenders.
 *
 * We never log the request body, the lead context, or any field of the
 * decrypted applicant — only de-identified identifiers (applicationId,
 * trackingGuid, adapterKey, offer counts, error numbers).
 *
 * Marketplace placement: medical/retail verticals. Multiple offers per
 * applicant are collapsed to the single consumer-best offer to fit the
 * one-quote port (lowest totalRepayable); the others are dropped. If/when
 * the port grows to LenderQuoteResult[], return all offers instead.
 * ───────────────────────────────────────────────────────────────────────
 */

/** Covered Care response envelope — subset of CoakResult we consume. */
interface CoveredCareOffer {
  LoanAmount?: string | null;
  LoanInterest?: string | null;
  EstMonthlyPaymentAmt?: string | null;
  Term?: string | null;
  ExpireDate?: string | null;
  LoanMDR?: string | null;
  LoanGradeDescription?: string | null;
  StartURL?: string | null;
}

interface CoveredCareErrStatus {
  trackingGUID?: string;
  starturl?: string | null;
  maxapprovedamt?: string | null;
  minapprovedamt?: string | null;
  loangradedescription?: string | null;
  errornum?: string | null;
  errordescription?: string | null;
  offers?: { offer?: CoveredCareOffer[] | null } | null;
}

interface CoveredCareResult {
  coack?: {
    errstatus?: CoveredCareErrStatus | null;
    loanAppNumber?: string | null;
  } | null;
}

/**
 * Applicant lead context resolved from the PII vault by the
 * orchestration/PII layer. Supplied to the adapter so the decrypt stays
 * inside the vault's tenancy + audit boundary, never in the adapter.
 *
 * Shape mirrors the fields the contract marks required on
 * LeadInformation / LeadContactInfo / LoanRequest / PatientInformation.
 */
export interface CoveredCareLead {
  partnerGuid: string;
  branchLocationGuid: string;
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
  /** Procedure(s) being financed. At least one required by the contract. */
  procedures: Array<{ procedureName: string; procedureAmount: number; procedureDate: string }>;
  /** Statutory consent booleans — captured at application time, never defaulted. */
  consents: {
    agreeToEsignConsent: boolean;
    agreeToPrivacyPolicy: boolean;
    agreeToCreditCheckAuthorization: boolean;
    agreeToServicingComms: boolean;
    agreeToBankPrivacyPolicy: boolean;
    agreeToPatriotAct: boolean;
    agreeDateTime: string;
  };
}

export interface CoveredCareLeadProvider {
  /** Resolve the decrypted lead for an application, or null if unavailable.
   *  Implemented by the orchestration/PII layer against the vault. */
  resolveLead(ctx: LenderEvaluationContext): Promise<CoveredCareLead | null>;
}

export const COVERED_CARE_LEAD_PROVIDER = Symbol('COVERED_CARE_LEAD_PROVIDER');

const LOAN_TYPE = 'Installment';

@Injectable()
export class CoveredCareLenderAdapter implements LenderAdapter {
  private readonly logger = new Logger(CoveredCareLenderAdapter.name);
  readonly adapterKey = 'covered_care';
  /** Per-instance resilience (ADR-0040): fast-fail a dead lender, shed a
   *  saturated one. Each adapter owns its own breaker + bulkhead state. Wraps
   *  the quote() hot path only; book() (ADR-0034) is out of scope (low-volume,
   *  gated, off the fan-out path). */
  private readonly circuit = new AdapterCircuitBreaker();
  private readonly bulkhead = new AdapterBulkhead();

  /** Optional so the adapter can be DI-constructed before the PII layer is
   *  wired; quote() returns a clean per-lender error if it is absent. */
  constructor(
    @Optional()
    @Inject(COVERED_CARE_LEAD_PROVIDER)
    private readonly leadProvider?: CoveredCareLeadProvider,
  ) {}

  async isEligible(_ctx: LenderEvaluationContext): Promise<LenderEligibility> {
    // Eligibility is evaluated BEFORE quote(); never throw here (would
    // pollute the LenderRoute audit trail). Envelope gating is enforced by
    // the LenderProduct row (min/max amount, term, permitted states) and by
    // Covered Care itself at quote time.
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
            'covered_care bulkhead full — shedding request',
          ),
        onCircuitOpen: () =>
          this.logger.warn(
            { applicationId: ctx.applicationId, adapterKey: this.adapterKey },
            'covered_care circuit open — skipping request',
          ),
      },
      () => this.runQuote(ctx, opts),
    );
  }

  private async runQuote(
    ctx: LenderEvaluationContext,
    opts: { signal: AbortSignal },
  ): Promise<LenderQuoteResult> {
    const baseUrl = process.env.COVERED_CARE_BASE_URL;
    const subscriptionKey = process.env.COVERED_CARE_SUBSCRIPTION_KEY;
    if (!baseUrl || !subscriptionKey) {
      // Per-lender failure rather than a process-wide crash, and never a
      // hardcoded key. Orchestrator records outcome='error' and continues.
      this.logger.warn(
        { applicationId: ctx.applicationId, adapterKey: this.adapterKey },
        'covered_care adapter invoked but subscription key / base URL missing — returning error',
      );
      throw new Error('covered_care_adapter_pending_api_credentials');
    }

    if (!this.leadProvider) {
      // The applicant PII required by lead-offer-request is not reachable at
      // the adapter boundary by design. Until the PII layer wires the
      // provider, fail per-lender rather than decrypt PII here or send a
      // placeholder applicant.
      this.logger.warn(
        { applicationId: ctx.applicationId, adapterKey: this.adapterKey },
        'covered_care lead provider not wired — returning error',
      );
      throw new Error('covered_care_adapter_lead_provider_not_wired');
    }

    const lead = await this.leadProvider.resolveLead(ctx);
    if (lead === null) {
      this.logger.warn(
        { applicationId: ctx.applicationId, adapterKey: this.adapterKey },
        'covered_care lead unavailable for application — returning error',
      );
      throw new Error('covered_care_adapter_lead_unavailable');
    }

    const body = this.buildLeadOfferRequest(ctx, lead);

    let response: Response;
    try {
      response = await fetch(`${baseUrl.replace(/\/+$/, '')}/Aggregator/lead-offer-request`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          // ApiKey security scheme: header name fixed by the contract.
          'Ocp-Apim-Subscription-Key': subscriptionKey,
        },
        body: JSON.stringify(body),
        signal: opts.signal,
      });
    } catch (err) {
      // Network/abort/timeout. Operational, not a credit judgment — maps to
      // adapter_exception in the AAN taxonomy.
      this.logger.error(
        { applicationId: ctx.applicationId, adapterKey: this.adapterKey, err },
        'covered_care request failed (network/abort)',
      );
      this.circuit.onFailure();
      return { outcome: 'error', reasonCodes: ['adapter_exception'] };
    }

    if (!response.ok) {
      this.logger.error(
        { applicationId: ctx.applicationId, adapterKey: this.adapterKey, status: response.status },
        'covered_care returned non-2xx',
      );
      this.circuit.onFailure();
      return { outcome: 'error', reasonCodes: ['adapter_exception'] };
    }

    let parsed: CoveredCareResult;
    try {
      parsed = (await response.json()) as CoveredCareResult;
    } catch (err) {
      this.logger.error(
        { applicationId: ctx.applicationId, adapterKey: this.adapterKey, err },
        'covered_care response was not valid JSON',
      );
      this.circuit.onFailure();
      return { outcome: 'error', reasonCodes: ['adapter_exception'] };
    }

    // A clean, parseable response (approved OR a credit decline) closes the
    // circuit: the lender API is healthy. A decline is NOT a breaker failure.
    this.circuit.onSuccess();
    return this.mapResult(ctx, parsed);
  }

  /**
   * HARD-pull-and-book step (ADR-0034). Fires the hard credit inquiry with
   * Covered Care and books the loan for the consumer-selected offer. This is
   * the consumer-facing hard pull — the orchestrator guarantees it is only
   * called AFTER the consumer affirmatively selected this offer and authorized
   * the hard pull for this lender (ctx.consumerAuthorizationAt).
   *
   * Same disciplines as quote(): env-gated (no hardcoded key), AbortSignal
   * honoured, PII resolved ONLY behind the vault-backed lead provider (never
   * decrypted here, never logged), clean per-lender result on every failure so
   * the orchestrator can restore offers_presented rather than crash. We never
   * log the request body, the lead, or any applicant field — only de-identified
   * identifiers (applicationId, offerId, adapterKey, lender reference, error
   * numbers).
   *
   * Result mapping mirrors the FCRA distinction the orchestrator relies on:
   *   - a synchronous credit decline (errornum set) → `declined_on_hard_pull`
   *     with in-taxonomy Reg B reason codes (→ real AAN),
   *   - a network/parse/non-2xx failure → `error` (operational, NOT an adverse
   *     action → restore status, no AAN).
   */
  async book(
    ctx: LenderBookingContext,
    opts: { signal: AbortSignal },
  ): Promise<LenderBookingResult> {
    const baseUrl = process.env.COVERED_CARE_BASE_URL;
    const subscriptionKey = process.env.COVERED_CARE_SUBSCRIPTION_KEY;
    if (!baseUrl || !subscriptionKey) {
      // Per-lender failure rather than a process-wide crash, and never a
      // hardcoded key. Orchestrator records the failure + restores status.
      this.logger.warn(
        { applicationId: ctx.applicationId, offerId: ctx.offerId, adapterKey: this.adapterKey },
        'covered_care book() invoked but subscription key / base URL missing — returning error',
      );
      return { outcome: 'error', reasonCodes: ['adapter_pending_api_credentials'] };
    }

    if (!this.leadProvider) {
      // The applicant PII the hard pull needs is not reachable at the adapter
      // boundary by design. Until the PII layer wires the provider, fail
      // per-lender rather than decrypt PII here or send a placeholder applicant.
      this.logger.warn(
        { applicationId: ctx.applicationId, offerId: ctx.offerId, adapterKey: this.adapterKey },
        'covered_care book() lead provider not wired — returning error',
      );
      return { outcome: 'error', reasonCodes: ['lead_provider_not_wired'] };
    }

    // Resolve the decrypted lead behind the vault boundary. The booking ctx is
    // de-identified, so the provider reads the EvaluationContext shape — we
    // adapt the booking ctx to it without ever holding PII here.
    const lead = await this.leadProvider.resolveLead(this.toEvaluationContext(ctx));
    if (lead === null) {
      this.logger.warn(
        { applicationId: ctx.applicationId, offerId: ctx.offerId, adapterKey: this.adapterKey },
        'covered_care book() lead unavailable for application — returning error',
      );
      return { outcome: 'error', reasonCodes: ['lead_unavailable'] };
    }

    // FCRA: the hard pull requires the consumer's explicit credit-check
    // authorization. The orchestrator only calls book() once that is captured;
    // we assert the consent boolean is set on the resolved lead so we never
    // send a hard-pull request without it.
    if (!lead.consents.agreeToCreditCheckAuthorization) {
      this.logger.warn(
        { applicationId: ctx.applicationId, offerId: ctx.offerId, adapterKey: this.adapterKey },
        'covered_care book() missing credit-check authorization on lead — refusing hard pull',
      );
      return { outcome: 'error', reasonCodes: ['hard_pull_authorization_missing'] };
    }

    const body = this.buildBookingRequest(ctx, lead);

    let response: Response;
    try {
      response = await fetch(`${baseUrl.replace(/\/+$/, '')}/Aggregator/book-loan`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Ocp-Apim-Subscription-Key': subscriptionKey,
        },
        body: JSON.stringify(body),
        signal: opts.signal,
      });
    } catch (err) {
      // Network/abort/timeout. Operational, not a credit judgment → the
      // orchestrator restores offers_presented, no AAN.
      this.logger.error(
        {
          applicationId: ctx.applicationId,
          offerId: ctx.offerId,
          adapterKey: this.adapterKey,
          err,
        },
        'covered_care book() request failed (network/abort)',
      );
      return { outcome: 'error', reasonCodes: ['adapter_exception'] };
    }

    if (!response.ok) {
      this.logger.error(
        {
          applicationId: ctx.applicationId,
          offerId: ctx.offerId,
          adapterKey: this.adapterKey,
          status: response.status,
        },
        'covered_care book() returned non-2xx',
      );
      return { outcome: 'error', reasonCodes: ['adapter_exception'] };
    }

    let parsed: CoveredCareResult;
    try {
      parsed = (await response.json()) as CoveredCareResult;
    } catch (err) {
      this.logger.error(
        {
          applicationId: ctx.applicationId,
          offerId: ctx.offerId,
          adapterKey: this.adapterKey,
          err,
        },
        'covered_care book() response was not valid JSON',
      );
      return { outcome: 'error', reasonCodes: ['adapter_exception'] };
    }

    return this.mapBookingResult(ctx, parsed);
  }

  /** Map a parsed CoakResult into the booking result (ADR-0034). */
  private mapBookingResult(
    ctx: LenderBookingContext,
    parsed: CoveredCareResult,
  ): LenderBookingResult {
    const errstatus = parsed.coack?.errstatus ?? null;
    if (errstatus === null) {
      // No envelope — operational failure, NOT a credit decline.
      this.logger.error(
        { applicationId: ctx.applicationId, offerId: ctx.offerId, adapterKey: this.adapterKey },
        'covered_care book() response missing coack.errstatus',
      );
      return { outcome: 'error', reasonCodes: ['adapter_exception'] };
    }

    // An error number set on the hard pull is a synchronous CREDIT DECLINE on
    // the merits → adverse action. Reuse the locked AAN taxonomy mapper so the
    // statutory notice never sees an unmapped code.
    if (errstatus.errornum != null && errstatus.errornum.trim() !== '') {
      const reasonCodes = this.mapDeclineReasonCodes(errstatus);
      this.logger.warn(
        {
          applicationId: ctx.applicationId,
          offerId: ctx.offerId,
          adapterKey: this.adapterKey,
          errornum: errstatus.errornum,
          reasonCodes,
        },
        'covered_care book() declined on hard pull (errornum set)',
      );
      return { outcome: 'declined_on_hard_pull', reasonCodes };
    }

    // Booked: the lender's booking id is loanAppNumber (fallback to the
    // starturl-derived ref). Absent any booking reference, treat as an
    // operational error rather than fabricate a reference.
    const lenderReference = parsed.coack?.loanAppNumber ?? null;
    if (lenderReference == null || lenderReference.trim() === '') {
      this.logger.error(
        { applicationId: ctx.applicationId, offerId: ctx.offerId, adapterKey: this.adapterKey },
        'covered_care book() succeeded without a loanAppNumber — treating as error',
      );
      return { outcome: 'error', reasonCodes: ['adapter_exception'] };
    }

    this.logger.log(
      {
        applicationId: ctx.applicationId,
        offerId: ctx.offerId,
        adapterKey: this.adapterKey,
        lenderReference,
      },
      'covered_care book() booked',
    );
    return {
      outcome: 'booked',
      lenderReference,
      bookedAmountCents: ctx.amountCents,
      bookedTermMonths: ctx.termMonths,
    };
  }

  /**
   * Adapt the de-identified booking ctx to the EvaluationContext shape the
   * lead provider's resolveLead() expects. PII-free — only ids + economics.
   */
  private toEvaluationContext(ctx: LenderBookingContext): LenderEvaluationContext {
    return {
      applicationId: ctx.applicationId,
      userId: ctx.userId,
      category: ctx.category,
      requestedAmountCents: ctx.amountCents,
      termMonths: ctx.termMonths,
      residentState: ctx.residentState,
      affordabilityPasses: true,
      riskScore: null,
    };
  }

  /**
   * Build the book-loan request body from the selected-offer ctx + resolved
   * lead. The chosen amount/term/apr come from the consumer's SELECTED offer
   * (ctx) — never re-derived by EazePay economics — and the consent block
   * carries the explicit hard-pull authorization.
   */
  private buildBookingRequest(
    ctx: LenderBookingContext,
    lead: CoveredCareLead,
  ): Record<string, unknown> {
    const chosenAmountDollars = Number(ctx.amountCents) / 100;
    return {
      bookingInformation: {
        partnerGUID: lead.partnerGuid,
        branchLocationGUID: lead.branchLocationGuid,
        // trackingGUID ties Covered Care's record back to our application and
        // is the idempotency anchor for retried book() calls.
        trackingGUID: ctx.applicationId,
        leadPatientID: ctx.applicationId,
        // The consumer's affirmatively selected offer — passed through, never
        // re-ranked.
        selectedOfferRef: ctx.offerId,
        requestDate: new Date().toISOString(),
        // Hard pull authorized: pass the explicit per-lender consent + its
        // capture time through as the credit-check authorization.
        agreeToCreditCheckAuthorization: lead.consents.agreeToCreditCheckAuthorization,
        creditCheckAuthorizedAt: ctx.consumerAuthorizationAt.toISOString(),
        agreeToEsignConsent: lead.consents.agreeToEsignConsent,
        agreeToPrivacyPolicy: lead.consents.agreeToPrivacyPolicy,
        agreeToServicingComms: lead.consents.agreeToServicingComms,
        agreeToBankPrivacyPolicy: lead.consents.agreeToBankPrivacyPolicy,
        agreeToPatriotAct: lead.consents.agreeToPatriotAct,
        agreeDateTime: lead.consents.agreeDateTime,
        leadContactInfo: {
          leadFirstName: lead.leadFirstName,
          leadLastName: lead.leadLastName,
          leadDateOfBirth: lead.leadDateOfBirth,
          leadAddress: lead.leadAddress,
          leadCity: lead.leadCity,
          leadState: lead.leadState,
          leadZip: lead.leadZip,
          leadEmailAddress: lead.leadEmail,
          leadPhone: lead.leadPhone,
          leadSSN: lead.leadSsn,
          salaryAnnual: lead.salaryAnnual,
        },
        loanRequest: {
          loanType: LOAN_TYPE,
          // The CHOSEN offer amount/term/apr (consumer's selection).
          requestedAmount: chosenAmountDollars,
          termMonths: ctx.termMonths,
          aprBps: ctx.aprBps,
          Procedures: {
            ProcedureService: lead.procedures.map((p) => ({
              procedureName: p.procedureName,
              procedureAmount: p.procedureAmount,
              procedureDate: p.procedureDate,
            })),
          },
        },
        patientInformation: {
          patientFirstName: lead.leadFirstName,
          patientLastName: lead.leadLastName,
          patientDateOfBirth: lead.leadDateOfBirth,
          patientState: lead.leadState,
          isPatientSameAsLead: true,
        },
      },
    };
  }

  /** Build the LeadOfferRequestModel body from context + resolved lead. */
  private buildLeadOfferRequest(
    ctx: LenderEvaluationContext,
    lead: CoveredCareLead,
  ): Record<string, unknown> {
    const requestedAmountDollars = Number(ctx.requestedAmountCents) / 100;
    return {
      leadInformation: {
        partnerGUID: lead.partnerGuid,
        branchLocationGUID: lead.branchLocationGuid,
        // trackingGUID ties Covered Care's record back to our application —
        // it is also the idempotency anchor for retried quote() calls.
        trackingGUID: ctx.applicationId,
        leadPatientID: ctx.applicationId,
        requestDate: new Date().toISOString(),
        returnOffers: true,
        agreeToEsignConsent: lead.consents.agreeToEsignConsent,
        agreeToPrivacyPolicy: lead.consents.agreeToPrivacyPolicy,
        agreeToCreditCheckAuthorization: lead.consents.agreeToCreditCheckAuthorization,
        agreeToServicingComms: lead.consents.agreeToServicingComms,
        agreeToBankPrivacyPolicy: lead.consents.agreeToBankPrivacyPolicy,
        agreeToPatriotAct: lead.consents.agreeToPatriotAct,
        agreeDateTime: lead.consents.agreeDateTime,
        leadContactInfo: {
          leadFirstName: lead.leadFirstName,
          leadLastName: lead.leadLastName,
          leadDateOfBirth: lead.leadDateOfBirth,
          leadAddress: lead.leadAddress,
          leadCity: lead.leadCity,
          leadState: lead.leadState,
          leadZip: lead.leadZip,
          leadEmailAddress: lead.leadEmail,
          leadPhone: lead.leadPhone,
          leadSSN: lead.leadSsn,
          salaryAnnual: lead.salaryAnnual,
          // riskScore here is our internal credit/risk score hint; the
          // contract's creditScore field accepts it when present.
          creditScore: ctx.riskScore ?? undefined,
        },
        loanRequest: {
          loanType: LOAN_TYPE,
          requestedAmount: requestedAmountDollars,
          Procedures: {
            ProcedureService: lead.procedures.map((p) => ({
              procedureName: p.procedureName,
              procedureAmount: p.procedureAmount,
              procedureDate: p.procedureDate,
            })),
          },
        },
        patientInformation: {
          patientFirstName: lead.leadFirstName,
          patientLastName: lead.leadLastName,
          patientDateOfBirth: lead.leadDateOfBirth,
          patientState: lead.leadState,
          isPatientSameAsLead: true,
        },
      },
    };
  }

  /** Map a parsed CoakResult into the lender port's quote result. */
  private mapResult(ctx: LenderEvaluationContext, parsed: CoveredCareResult): LenderQuoteResult {
    const errstatus = parsed.coack?.errstatus ?? null;
    if (errstatus === null) {
      // No envelope at all — treat as an operational failure, not a decline.
      this.logger.error(
        { applicationId: ctx.applicationId, adapterKey: this.adapterKey },
        'covered_care response missing coack.errstatus',
      );
      return { outcome: 'error', reasonCodes: ['adapter_exception'] };
    }

    const offers = (errstatus.offers?.offer ?? []).filter((o) => o.LoanAmount != null);

    // An error number set, OR zero offers, is a synchronous decline on the
    // merits. Reason codes stay inside the locked AAN taxonomy
    // (services/compliance-doc decline-code-mapper) so the statutory notice
    // never sees an unmapped code.
    if (errstatus.errornum != null && errstatus.errornum.trim() !== '') {
      const reasonCodes = this.mapDeclineReasonCodes(errstatus);
      this.logger.warn(
        {
          applicationId: ctx.applicationId,
          adapterKey: this.adapterKey,
          errornum: errstatus.errornum,
          reasonCodes,
        },
        'covered_care declined (errornum set)',
      );
      return { outcome: 'declined', reasonCodes };
    }

    if (offers.length === 0) {
      this.logger.warn(
        { applicationId: ctx.applicationId, adapterKey: this.adapterKey },
        'covered_care returned no offers',
      );
      return { outcome: 'declined', reasonCodes: ['amount_above_max'] };
    }

    const quotes = offers.map((o) => this.mapOffer(o)).filter((q): q is LenderQuote => q !== null);

    if (quotes.length === 0) {
      // Offers present but none parseable — operational, not a credit decline.
      this.logger.error(
        { applicationId: ctx.applicationId, adapterKey: this.adapterKey, rawCount: offers.length },
        'covered_care offers present but none mappable',
      );
      return { outcome: 'error', reasonCodes: ['adapter_exception'] };
    }

    // One-quote port: surface the consumer-best (lowest total repayable).
    const best = quotes.reduce((a, b) => (b.totalRepayableCents < a.totalRepayableCents ? b : a));
    return { outcome: 'approved', quote: best };
  }

  /** Map one OFFERDTO to a LenderQuote, or null if it lacks the minimum
   *  fields needed to present a comparable offer. */
  private mapOffer(o: CoveredCareOffer): LenderQuote | null {
    const amountCents = dollarsToCents(o.LoanAmount);
    const aprBps = pctToBps(o.LoanInterest);
    const termMonths = parseIntOrNull(o.Term);
    if (amountCents === null || aprBps === null || termMonths === null) return null;

    const monthly = dollarsToCents(o.EstMonthlyPaymentAmt);
    // LoanMDR is the merchant discount rate Covered Care charges the
    // provider; it is an economics field, not a consumer-borne fee, so it
    // is NOT folded into feesCents (which is the consumer origination fee).
    const totalRepayable =
      monthly !== null && termMonths > 0 ? monthly * BigInt(termMonths) : amountCents;

    return {
      lenderProductId: 'covered_care_medical',
      lenderOfRecord: 'Covered Care, LLC',
      amountCents,
      termMonths,
      aprBps,
      comparisonRateBps: null,
      feesCents: 0n,
      totalRepayableCents: totalRepayable,
      expiresAt: parseExpireDate(o.ExpireDate),
    };
  }

  /**
   * Derive AAN-taxonomy decline reason codes from the Covered Care error.
   * Only emits codes already in the platform's locked raw-decline set
   * (services/compliance-doc decline-code-mapper RAW_ADAPTER_DECLINE_CODES);
   * an un-enumerated Covered Care error therefore degrades to the program
   * envelope reason rather than introducing an unmapped code that would
   * break the statutory-notice pipeline. Adding Covered-Care-specific
   * reasons is a deliberate cross-service taxonomy change, out of scope here.
   */
  private mapDeclineReasonCodes(errstatus: CoveredCareErrStatus): string[] {
    const desc = (errstatus.errordescription ?? '').toLowerCase();
    if (desc.includes('age') || desc.includes('underage')) {
      // Legal-incapacity decline (minor applicant), NOT an affordability finding.
      // Mapping this to affordability_fail would be a false adverse-action reason
      // under Reg B — it makes a false claim about the consumer's finances.
      // amount_above_max is the safe generic fallback that avoids that assertion.
      // TODO: replace with applicant_ineligible when that taxonomy code is added
      // to the locked RAW_ADAPTER_DECLINE_CODES set (services/compliance-doc).
      return ['amount_above_max'];
    }
    if (desc.includes('income') || desc.includes('salary') || desc.includes('afford')) {
      return ['affordability_fail'];
    }
    if (desc.includes('credit') || desc.includes('score') || desc.includes('bureau')) {
      return ['risk_score_below_threshold'];
    }
    if (desc.includes('amount') || desc.includes('limit')) {
      return ['amount_above_max'];
    }
    if (desc.includes('term')) {
      return ['term_out_of_range'];
    }
    // Default: a generic decline maps to the program-envelope reason. This
    // is in-taxonomy and honest for an aggregator "no program matched".
    return ['amount_above_max'];
  }
}

function parseIntOrNull(s: string | null | undefined): number | null {
  if (s == null) return null;
  const n = Number.parseInt(s.trim(), 10);
  return Number.isFinite(n) ? n : null;
}

/** Parse a USD-string ("12500.00", "$12,500") to BigInt cents. */
function dollarsToCents(s: string | null | undefined): bigint | null {
  if (s == null) return null;
  const cleaned = s.replace(/[$,\s]/g, '');
  if (cleaned === '') return null;
  const n = Number.parseFloat(cleaned);
  if (!Number.isFinite(n)) return null;
  // Round to the nearest cent to avoid float drift before going to BigInt.
  return BigInt(Math.round(n * 100));
}

/** Parse an APR percent string ("12.99") to integer basis points. */
function pctToBps(s: string | null | undefined): number | null {
  if (s == null) return null;
  const cleaned = s.replace(/[%\s]/g, '');
  if (cleaned === '') return null;
  const n = Number.parseFloat(cleaned);
  if (!Number.isFinite(n)) return null;
  return Math.round(n * 100);
}

/** Parse Covered Care's ExpireDate; fall back to +30m if absent/invalid so
 *  the orchestrator always has a usable (and it then clamps) TTL. */
function parseExpireDate(s: string | null | undefined): Date {
  if (s != null && s.trim() !== '') {
    const d = new Date(s);
    if (!Number.isNaN(d.getTime())) return d;
  }
  return new Date(Date.now() + 30 * 60 * 1000);
}
