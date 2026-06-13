/**
 * HighSale `highsale_data` v2 client — the credit/financial soft-pull
 * source that feeds the decision engine (ADR-0030 primary; docs/integrations/
 * highsale-data-v2.md). Mirrors the native-fetch + AbortController + typed-
 * error pattern of ResendEmailAdapter rather than pulling in a vendor SDK.
 *
 * PII / fair-lending posture:
 *   - The request carries raw applicant PII (name, DOB, address). It is
 *     sent ONCE over TLS and is NEVER logged. Only non-PII correlation
 *     keys (applicationId, transaction_id, HTTP status) reach the logger.
 *   - The RAW response is never logged either — it contains both credit
 *     data and a prohibited-basis demographic block (gender/ethnicity/...).
 *     The Feature Assembler (feature-assembler.ts) is the ONLY consumer of
 *     this response and drops the demographic block at ingest via an
 *     allow-list. Nothing here reasons over the response.
 *
 * The API key is read from `HIGHSALE_API_KEY` at call time and never
 * hardcoded or logged (rails).
 */

import { Logger } from '@nestjs/common';

const HIGHSALE_ENDPOINT = 'https://api.highsale.com/v2/highsale_data';
/** Soft-pull is consumer-facing latency-sensitive; fail fast, fail closed. */
const HIGHSALE_TIMEOUT_MS = 10_000;

/**
 * Applicant identity + self-reported affordability inputs sent to HighSale.
 * This is PII (pii_financial / pii_quasi) and MUST NOT be logged. Field
 * names mirror the captured contract (docs/integrations/highsale-data-v2.md).
 */
export interface HighSaleRequest {
  first_name: string;
  last_name: string;
  /** MM-DD-YYYY per the captured contract. */
  date_of_birth: string;
  email: string;
  phone: string;
  street_address_1: string;
  street_address_2: string | null;
  city: string;
  state: string;
  zip_code: string;
  /** Self-reported annual income, whole dollars (HighSale input contract). */
  verifiable_income: number;
  /** Self-reported monthly rent, whole dollars. */
  rent_payment: number;
}

/**
 * The decision-relevant projection of the HighSale v2 response.
 *
 * IMPORTANT: this type intentionally models ONLY the meta + credit + income
 * + model-output fields. The prohibited-basis demographic block
 * (gender, ethnicity, ethnic_group, marital_status, occupation*, education,
 * business_owner, net_worth, estimated_*, number_of_children, language) is
 * DELIBERATELY ABSENT — it is never deserialised into a typed field, so no
 * downstream code can read it off this object. The over-the-wire JSON may
 * still contain those keys; they are dropped at the unknown→typed boundary
 * in `parseHighSaleResponse`. (fair-lending, ECOA/Reg B 12 CFR 1002.6.)
 */
export interface HighSaleResponse {
  // Meta / flags
  transaction_id: string;
  is_frozen: boolean;
  is_no_hit: boolean;
  is_insufficient_credit_data: boolean;

  // Score + grades
  score: number | null;

  // HighSale model outputs (used downstream only as PRIORS, never as a basis)
  approval_rate: number | null;
  is_qualified: boolean | null;
  confidence_score: number | null;

  // Income / affordability (whole dollars per the contract)
  verifiable_income: number | null;
  trended_income: number | null;
  trended_debt: number | null;
  total_monthly_obligation: number | null;

  // Credit attributes
  total_revolving_lines: number | null;
  available_credit: number | null;
  oldest_credit_age: number | null;
  average_credit_age: number | null;
  total_inquiries: number | null;
  utilization: number | null;
  late_payments: number | null;
  collections: number | null;

  // Derogatory counts
  num_of_charge_offs: number | null;
  num_of_repos: number | null;
  num_of_foreclosures: number | null;
  num_pr_bankruptcies_in_last_24_months: number | null;
  num_third_party_collections_with_balance: number | null;

  // Decline reasons → candidate AAN codes
  dq_reasons: string[];
}

/** Coerce an unknown JSON value to `number | null` without throwing. */
function numOrNull(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

/** Coerce an unknown JSON value to `boolean | null`. */
function boolOrNull(v: unknown): boolean | null {
  return typeof v === 'boolean' ? v : null;
}

/**
 * Project the raw JSON onto `HighSaleResponse` — the allow-list boundary.
 * Only the named credit/income/model fields are read; every other key in
 * the raw object (including the entire demographic block) is discarded
 * here and never reaches a typed field. This is the first of two
 * allow-list gates; the Feature Assembler is the second.
 */
export function parseHighSaleResponse(raw: unknown): HighSaleResponse {
  const r = (raw ?? {}) as Record<string, unknown>;
  const dq = Array.isArray(r.dq_reasons)
    ? r.dq_reasons.filter((x): x is string => typeof x === 'string')
    : [];
  return {
    transaction_id: typeof r.transaction_id === 'string' ? r.transaction_id : '',
    is_frozen: r.is_frozen === true,
    is_no_hit: r.is_no_hit === true,
    is_insufficient_credit_data: r.is_insufficient_credit_data === true,
    score: numOrNull(r.score),
    approval_rate: numOrNull(r.approval_rate),
    is_qualified: boolOrNull(r.is_qualified),
    confidence_score: numOrNull(r.confidence_score),
    verifiable_income: numOrNull(r.verifiable_income),
    trended_income: numOrNull(r.trended_income),
    trended_debt: numOrNull(r.trended_debt),
    total_monthly_obligation: numOrNull(r.total_monthly_obligation),
    total_revolving_lines: numOrNull(r.total_revolving_lines),
    available_credit: numOrNull(r.available_credit),
    oldest_credit_age: numOrNull(r.oldest_credit_age),
    average_credit_age: numOrNull(r.average_credit_age),
    total_inquiries: numOrNull(r.total_inquiries),
    utilization: numOrNull(r.utilization),
    late_payments: numOrNull(r.late_payments),
    collections: numOrNull(r.collections),
    num_of_charge_offs: numOrNull(r.num_of_charge_offs),
    num_of_repos: numOrNull(r.num_of_repos),
    num_of_foreclosures: numOrNull(r.num_of_foreclosures),
    num_pr_bankruptcies_in_last_24_months: numOrNull(r.num_pr_bankruptcies_in_last_24_months),
    num_third_party_collections_with_balance: numOrNull(r.num_third_party_collections_with_balance),
    dq_reasons: dq,
  };
}

export type HighSaleErrorCode = 'timeout' | 'network' | 'unauthorized' | 'http' | 'malformed';

/**
 * Typed failure surface. Mirrors EmailSendError: a single error class with a
 * machine code + transient flag so the caller branches without string
 * matching. The message is NON-PII (status + code only), safe to log.
 */
export class HighSaleClientError extends Error {
  constructor(
    readonly code: HighSaleErrorCode,
    message: string,
    readonly meta: { transient: boolean; status?: number },
  ) {
    super(message);
    this.name = 'HighSaleClientError';
  }
}

export interface HighSaleClientOpts {
  /** Caller correlation key for logs — NEVER PII. */
  applicationId: string;
  /** Composes with the engine's own timeout if one is supplied. */
  signal?: AbortSignal;
}

/**
 * Typed HighSale client. Reads the API key from env at call time, POSTs the
 * applicant payload, enforces a hard timeout, and returns the allow-listed
 * projection. THROWS HighSaleClientError on any failure (it never returns a
 * synthetic result) so the collect phase fails closed (ADR-0028/0030).
 */
export class HighSaleClient {
  private readonly logger = new Logger(HighSaleClient.name);

  async fetchData(req: HighSaleRequest, opts: HighSaleClientOpts): Promise<HighSaleResponse> {
    const apiKey = process.env.HIGHSALE_API_KEY;
    if (!apiKey) {
      // Configuration fault, not a per-request transient. Fail closed.
      throw new HighSaleClientError('unauthorized', 'HIGHSALE_API_KEY is not set.', {
        transient: false,
      });
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), HIGHSALE_TIMEOUT_MS);
    const onAbort = (): void => controller.abort();
    opts.signal?.addEventListener('abort', onAbort, { once: true });

    let res: Response;
    try {
      res = await fetch(HIGHSALE_ENDPOINT, {
        method: 'POST',
        signal: controller.signal,
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        // The body is PII and is intentionally never logged.
        body: JSON.stringify(req),
      });
    } catch (err) {
      const aborted = err instanceof Error && err.name === 'AbortError';
      this.logger.warn(
        `highsale pull failed application=${opts.applicationId} reason=${aborted ? 'timeout' : 'network'}`,
      );
      throw new HighSaleClientError(
        aborted ? 'timeout' : 'network',
        aborted
          ? `HighSale request timed out after ${HIGHSALE_TIMEOUT_MS}ms.`
          : 'HighSale network failure.',
        { transient: true },
      );
    } finally {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
    }

    if (!res.ok) {
      // Drain the body to free the socket; we deliberately DO NOT log it
      // (it may echo PII back). 401/403 = permanent; 5xx / 429 = transient.
      await res.text().catch(() => undefined);
      const code: HighSaleErrorCode =
        res.status === 401 || res.status === 403 ? 'unauthorized' : 'http';
      const transient = res.status >= 500 || res.status === 429;
      this.logger.warn(
        `highsale pull non-ok application=${opts.applicationId} status=${res.status}`,
      );
      throw new HighSaleClientError(code, `HighSale HTTP ${res.status}.`, {
        transient,
        status: res.status,
      });
    }

    let raw: unknown;
    try {
      raw = await res.json();
    } catch {
      throw new HighSaleClientError('malformed', 'HighSale returned a non-JSON body.', {
        transient: false,
      });
    }

    const parsed = parseHighSaleResponse(raw);
    // Non-PII observability: correlation key + HighSale's own txn id + flags.
    // The raw payload (credit data + demographics) is never logged.
    this.logger.log(
      `highsale pull ok application=${opts.applicationId} transaction_id=${parsed.transaction_id} no_hit=${parsed.is_no_hit} thin=${parsed.is_insufficient_credit_data}`,
    );
    return parsed;
  }
}
