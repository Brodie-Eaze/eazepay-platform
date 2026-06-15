/**
 * Adapter-code → Reg B reason-code translation layer.
 *
 * Reg B §1002.9(b)(2): an adverse-action notice must state the "principal
 * reason or reasons" actually relied upon. Raw adapter strings such as
 * `'fraud_check_failed'`, `'system_timeout'`, or `'circuit_open'` are
 * INTERNAL engineering signals — not articulable credit-denial reasons. Placing
 * them verbatim on an AAN is a §1002.9(b)(2) violation.
 *
 * This module provides a single function that maps every adapter string to
 * either:
 *   (a) the correct RegBReasonCode (consumer-visible, legally articulable), or
 *   (b) null  — operational/system codes that are NOT credit-denial reasons and
 *       must be SUPPRESSED from the AAN entirely.
 *
 * Reg B §1002.9(b)(2) / 12 CFR 1002.9(b)(2) compliance control: ECOA-03.
 */

import { type RegBReasonCode } from './reason-codes.js';

/**
 * Mapping from raw lender-adapter strings to canonical Reg B reason codes.
 * null entries are suppressed (operational codes that do not belong on an AAN).
 *
 * Update this table — NOT the AAN renderer — when new adapter codes arrive.
 * Every new adapter string MUST be classified here before the adapter ships.
 */
const ADAPTER_CODE_TO_REG_B: Record<string, RegBReasonCode | null> = {
  // ── Credit-profile / underwriting declines ───────────────────────────────
  dti_too_high: 'DTI_EXCESSIVE',
  dti_exceeds_maximum: 'DTI_EXCESSIVE',
  dti_ratio_too_high: 'DTI_EXCESSIVE',
  income_insufficient: 'INCOME_INSUFFICIENT',
  income_too_low: 'INCOME_INSUFFICIENT',
  insufficient_income: 'INCOME_INSUFFICIENT',
  fico_too_low: 'CREDIT_PROFILE_NEGATIVE',
  credit_score_too_low: 'CREDIT_PROFILE_NEGATIVE',
  not_eligible: 'CREDIT_PROFILE_NEGATIVE',
  fraud_check_failed: 'CREDIT_PROFILE_NEGATIVE',
  credit_check_failed: 'CREDIT_PROFILE_NEGATIVE',
  thin_file: 'CREDIT_HISTORY_INSUFFICIENT',
  insufficient_credit_history: 'CREDIT_HISTORY_INSUFFICIENT',

  // ── Amount / product constraints ─────────────────────────────────────────
  amount_too_high: 'LOAN_AMOUNT_TOO_LARGE',
  amount_exceeds_maximum: 'LOAN_AMOUNT_TOO_LARGE',
  loan_amount_too_large: 'LOAN_AMOUNT_TOO_LARGE',
  amount_too_low: 'LOAN_AMOUNT_TOO_SMALL',
  amount_below_minimum: 'LOAN_AMOUNT_TOO_SMALL',
  loan_amount_too_small: 'LOAN_AMOUNT_TOO_SMALL',

  // ── Geography ────────────────────────────────────────────────────────────
  state_not_permitted: 'GEOGRAPHY',
  geography: 'GEOGRAPHY',
  unsupported_state: 'GEOGRAPHY',

  // ── Operational / system codes — SUPPRESS from AAN (null) ────────────────
  // These are infrastructure/circuit-breaker signals, not credit-denial reasons.
  // Putting them on an AAN would be inaccurate and confusing to the consumer.
  system_timeout: null,
  adapter_timeout: null,
  circuit_open: null,
  circuit_breaker: null,
  error: null,
  adapter_exception: null,
  not_supported: null,
  timeout: null,
  service_unavailable: null,
};

/**
 * Translate raw lender-adapter reason codes to Reg B §1002.9(b)(2) compliant
 * codes suitable for inclusion on an adverse-action notice.
 *
 * Rules:
 *  1. Adapter strings mapped to `null` (operational codes) are suppressed.
 *  2. Unmapped strings are treated as CREDIT_PROFILE_NEGATIVE — the catch-all
 *     code is accurate (the lender declined on creditworthiness grounds, even
 *     if the specific sub-reason is not enumerated).
 *  3. Deduplication: the output Set is stable-ordered via the input traversal.
 *  4. Reg B §1002.9(b)(2) requires at least one articulable reason; this
 *     function ALWAYS returns a non-empty array (falling back to
 *     CREDIT_PROFILE_NEGATIVE if every input code mapped to null / the input
 *     was empty).
 *  5. Callers must slice to ≤ 4 principal reasons (Reg B §1002.9(b)(2) limit).
 *     This function returns the full deduplicated set; slicing is the caller's
 *     responsibility so callers can decide their own priority order.
 *
 * ECOA-03 / Reg B §1002.9(b)(2).
 */
export function translateAdapterCodesToRegB(rawCodes: string[]): RegBReasonCode[] {
  const seen = new Set<RegBReasonCode>();
  for (const code of rawCodes) {
    const mapped = ADAPTER_CODE_TO_REG_B[code];
    if (mapped === undefined) {
      // Unmapped adapter string: treat as CREDIT_PROFILE_NEGATIVE to ensure the
      // AAN carries an articulable reason rather than an opaque internal label.
      seen.add('CREDIT_PROFILE_NEGATIVE');
    } else if (mapped !== null) {
      // Mapped to a Reg B code: include it.
      seen.add(mapped);
    }
    // mapped === null: suppress (operational code, not a credit-denial reason).
  }
  // Guarantee at least one code (Reg B §1002.9(b)(2) mandates an articulable reason).
  if (seen.size === 0) {
    seen.add('CREDIT_PROFILE_NEGATIVE');
  }
  return Array.from(seen);
}
