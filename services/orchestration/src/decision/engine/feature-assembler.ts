/**
 * Feature Assembler — HighSale v2 response → the engine's feature vector.
 *
 * THE FAIR-LENDING BOUNDARY (ECOA / Reg B, 12 CFR 1002.6). This module is
 * the single, audited seam where bureau data becomes decision features.
 * It is ALLOW-LIST ONLY: it reads a fixed, named set of credit + income +
 * model-output fields and constructs its output from those alone. The
 * prohibited-basis demographic block (gender, ethnicity, ethnic_group,
 * marital_status, occupation*, education, business_owner, net_worth,
 * estimated_*, number_of_children, language) is NEVER read here, and the
 * output types have NO member able to hold one — so emitting a prohibited
 * field is a COMPILE error, not a runtime hope. (The upstream
 * parseHighSaleResponse never even deserialises those keys.)
 *
 * Output: the canonical `CanonicalPrequal` the scorer/knockouts consume,
 * plus `AffordabilityInputs` for the real residual test, plus a small,
 * explicitly allow-listed `HighSalePriors` bag (HighSale's own approvability
 * estimates) carried as PRIORS only — never as a prohibited basis.
 *
 * Pure and deterministic: identical (response, context) yields a deeply-equal
 * result, so the assembled features replay byte-identically (ADR-0028).
 */

import type { Brand, CanonicalPrequal, ConsumerTier } from './financials.js';
import type { HighSaleResponse } from './highsale-client.js';

/** Non-bureau context the assembler needs but HighSale does not provide. */
export interface FeatureContext {
  /** Loan size requested by the consumer, in cents. */
  requestedAmountCents: number;
  /** Requested term, months — drives the affordability payment estimate. */
  termMonths: number;
  /** 2-letter US state (uppercase) from the verified application, not bureau. */
  state: string;
  brand: Brand;
}

/**
 * HighSale's own approvability outputs, carried as model PRIORS. These are
 * NOT a prohibited basis and NOT a bureau §615(a) factor — they are a vendor
 * estimate the propensity model may weight later (docs/integrations/
 * highsale-data-v2.md). Kept in a separate bag so they never masquerade as
 * canonical credit attributes.
 */
export interface HighSalePriors {
  approvalRate: number | null;
  isQualified: boolean | null;
  confidenceScore: number | null;
}

/**
 * Inputs to the real residual-income affordability test. Monthly, BigInt
 * cents (ADR-0012). `incomeSource` makes the provenance auditable: HighSale
 * trended income is preferred, self-reported verifiable income is the
 * fallback, and `assumed_stub` flags the last-resort placeholder so a
 * decision computed on a guess is never mistaken for one computed on data.
 */
export interface AffordabilityInputs {
  monthlyIncomeCents: bigint;
  monthlyObligationsCents: bigint;
  incomeSource: 'trended' | 'verifiable' | 'assumed_stub';
  obligationsSource: 'highsale' | 'assumed_stub';
}

export interface AssembledFeatures {
  prequal: CanonicalPrequal;
  affordability: AffordabilityInputs;
  priors: HighSalePriors;
}

/** Self-declared income for the MVP affordability stub; used ONLY when
 *  HighSale supplies no income signal. Mirrors decision.service.ts. */
const ASSUMED_MONTHLY_INCOME_CENTS = 600_000n; // $6,000 / month
const ASSUMED_MONTHLY_OBLIGATIONS_CENTS = 200_000n; // $2,000 / month
const CENTS_PER_DOLLAR = 100n;

/**
 * Map a HighSale score to the engine's A–D consumer tier (best → worst).
 * HighSale grades are coarse; the engine's tier is the soft-pull tier the
 * scorer anchors on. Thresholds are FICO8-style bands (score → tier). A
 * thin/no-hit file (null score) is the lowest tier 'D' — never a decline by
 * itself; the aggregation layer decides disposition (ADR-0032).
 */
function deriveTier(score: number | null): ConsumerTier {
  if (score === null) return 'D';
  if (score >= 720) return 'A';
  if (score >= 660) return 'B';
  if (score >= 600) return 'C';
  return 'D';
}

/** Clamp a score to the engine's [300,850] ficoBand range, or null if absent. */
function toFicoBand(score: number | null): number | null {
  if (score === null) return null;
  const clamped = score < 300 ? 300 : score > 850 ? 850 : score;
  return Math.trunc(clamped);
}

/**
 * Debt-to-income ratio (0..1) from HighSale trended figures, or null when
 * either side is missing (thin file). Computed in float at this single
 * labelled boundary; the scorer re-quantises to whole percent (ADR-0028).
 */
function deriveDti(income: number | null, debt: number | null): number | null {
  if (income === null || debt === null || income <= 0) return null;
  const ratio = debt / income;
  return ratio < 0 ? 0 : ratio > 1 ? 1 : ratio;
}

/** Whole-dollar HighSale amount → BigInt cents (exact, never float). */
function dollarsToCents(dollars: number): bigint {
  // HighSale income/obligation figures are whole dollars; trunc defends
  // against an unexpected fractional value without introducing float cents.
  return BigInt(Math.trunc(dollars)) * CENTS_PER_DOLLAR;
}

/**
 * Resolve the monthly income for affordability. Preference order per the
 * captured contract: trended_income (bureau-derived, annual) → verifiable_
 * income (self-reported, annual) → flagged stub. Annual figures are divided
 * to monthly in integer cents.
 */
function resolveMonthlyIncome(r: HighSaleResponse): {
  cents: bigint;
  source: AffordabilityInputs['incomeSource'];
} {
  if (r.trended_income !== null && r.trended_income > 0) {
    return { cents: dollarsToCents(r.trended_income) / 12n, source: 'trended' };
  }
  if (r.verifiable_income !== null && r.verifiable_income > 0) {
    return { cents: dollarsToCents(r.verifiable_income) / 12n, source: 'verifiable' };
  }
  return { cents: ASSUMED_MONTHLY_INCOME_CENTS, source: 'assumed_stub' };
}

/**
 * Resolve monthly obligations. HighSale `total_monthly_obligation` is already
 * monthly; the stub is the flagged fallback when absent.
 */
function resolveMonthlyObligations(r: HighSaleResponse): {
  cents: bigint;
  source: AffordabilityInputs['obligationsSource'];
} {
  if (r.total_monthly_obligation !== null && r.total_monthly_obligation >= 0) {
    return { cents: dollarsToCents(r.total_monthly_obligation), source: 'highsale' };
  }
  return { cents: ASSUMED_MONTHLY_OBLIGATIONS_CENTS, source: 'assumed_stub' };
}

/**
 * Annual income in cents for CanonicalPrequal. Uses the same preference order
 * as the affordability monthly income; 0 when only the stub would apply, so
 * the aggregation layer's `affordabilityAssessable` (income > 0) correctly
 * routes a no-income file to INCOMPLETE rather than scoring on a guess.
 */
function deriveAnnualIncomeCents(r: HighSaleResponse): number {
  const annual = r.trended_income ?? r.verifiable_income;
  if (annual === null || annual <= 0) return 0;
  return Math.trunc(annual) * 100;
}

/**
 * HighSale approvability quantized to whole percent (0..100) for the v2+
 * scorer. `approval_rate` is HighSale's own approval probability. Single
 * float→int boundary, then clamped. Returns null on a thin / no-hit file so
 * the scorer treats it as absent. Defensive on scale: a value ≤1 is read as
 * a fraction (×100); a value >1 is read as an already-expressed percent.
 */
function deriveApprovabilityPct(r: HighSaleResponse): number | null {
  const rate = r.approval_rate;
  if (rate === null || rate === undefined) return null;
  const pct = Math.round(rate <= 1 ? rate * 100 : rate);
  return pct < 0 ? 0 : pct > 100 ? 100 : pct;
}

/**
 * Assemble the engine feature vector from a HighSale response. ALLOW-LIST
 * ONLY — see the module header. Every field below is read by NAME from the
 * credit/income/model surface; the demographic block is structurally
 * unreachable (it is neither typed on the input nor present on any output).
 */
export function assembleFeatures(
  response: HighSaleResponse,
  context: FeatureContext,
): AssembledFeatures {
  const prequal: CanonicalPrequal = {
    tier: deriveTier(response.score),
    ficoBand: toFicoBand(response.score),
    dti: deriveDti(response.trended_income, response.trended_debt),
    openTradelines: response.total_revolving_lines,
    amountCents: context.requestedAmountCents,
    annualIncomeCents: deriveAnnualIncomeCents(response),
    state: context.state,
    brand: context.brand,
    approvabilityPct: deriveApprovabilityPct(response),
  };

  const income = resolveMonthlyIncome(response);
  const obligations = resolveMonthlyObligations(response);

  return {
    prequal,
    affordability: {
      monthlyIncomeCents: income.cents,
      monthlyObligationsCents: obligations.cents,
      incomeSource: income.source,
      obligationsSource: obligations.source,
    },
    priors: {
      approvalRate: response.approval_rate,
      isQualified: response.is_qualified,
      confidenceScore: response.confidence_score,
    },
  };
}
