import { Injectable } from '@nestjs/common';
import { HARD_KNOCKOUTS, POLICY_VERSION, REASON_CODES } from './policy.js';

/** Provenance of the affordability inputs, for audit. Real bureau-derived
 *  income (`trended`/`verifiable`) is preferred; `assumed_stub` flags the
 *  $6k/$2k placeholder so a decision computed on a guess is never mistaken
 *  for one computed on data. Mirrors AffordabilityInputs in the engine's
 *  feature-assembler. */
export type AffordabilitySource = 'trended' | 'verifiable' | 'highsale' | 'assumed_stub';

export interface DecisionInput {
  requestedAmountCents: bigint;
  termMonths: number;
  /** Monthly income, cents. From HighSale (trended/verifiable) when present;
   *  the assumed stub is used ONLY when omitted. */
  declaredMonthlyIncomeCents?: bigint;
  /** Monthly fixed obligations, cents. From HighSale total_monthly_obligation
   *  when present; the assumed stub is used ONLY when omitted. */
  declaredMonthlyObligationsCents?: bigint;
}

export interface DecisionResult {
  passes: boolean;
  /** Reason codes — empty when `passes`. Map to Reg B taxonomy at notice time. */
  reasonCodes: string[];
  /** Indicative residual cents/month after this loan. Surfaced to UW console only. */
  residualCents: bigint | null;
  /** Provenance of the income/obligations used for the residual test. */
  incomeSource: AffordabilitySource;
  obligationsSource: AffordabilitySource;
  /** SR 11-7 traceability: same input + this version reproduces the decision. */
  policyVersion: string;
}

const ASSUMED_INCOME_CENTS = 600_000n; // $6,000 / month — flagged stub fallback only
const ASSUMED_OBLIGATIONS_CENTS = 200_000n;
const REQUIRED_BUFFER_CENTS = 50_000n; // $500 / month

/**
 * @deprecated ELEVATION-AUDIT P1-1 / ADR-0038. This is a SECOND, duplicate
 * affordability path: a HARD_KNOCKOUTS-based residual test that injects a
 * `$6k/$2k` `assumed_stub` placeholder when income/obligations are absent —
 * the same class of fabricated-input defect as the embed `tier:'B'`. It is NOT
 * on the audited `/v1/decide` hot path (`decide.controller.ts` runs
 * `runDecision` + `aggregateDecision`, which use `evaluateProgramEnvelope` and
 * the fixed-point scorer, NOT this service).
 *
 * Still live on the World B async path only: `orchestration.service.ts`
 * injects it as the "V1 interim" affordability check (that path's separate
 * `ASSUMED_ANNUAL_INCOME_CENTS` placeholder is the audit's consensus P0 #2,
 * owned elsewhere). Retained — not deleted — so that caller keeps compiling;
 * do NOT wire NEW traffic to it. Convergence: real bureau-derived income via
 * the audited engine's feature-assembler / program-envelope path, at which
 * point this `assumed_stub` affordability duplicate is removed.
 */
@Injectable()
export class DecisionService {
  evaluate(input: DecisionInput): DecisionResult {
    const reasonCodes: string[] = [];

    if (input.requestedAmountCents > HARD_KNOCKOUTS.maxAmountCents) {
      reasonCodes.push(REASON_CODES.amountAboveCap);
    }
    if (
      input.termMonths < HARD_KNOCKOUTS.minTermMonths ||
      input.termMonths > HARD_KNOCKOUTS.maxTermMonths
    ) {
      reasonCodes.push(REASON_CODES.termOutOfRange);
    }

    if (reasonCodes.length > 0) {
      return {
        passes: false,
        reasonCodes,
        residualCents: null,
        incomeSource: 'assumed_stub',
        obligationsSource: 'assumed_stub',
        policyVersion: POLICY_VERSION,
      };
    }

    // Real affordability: residual = income − obligations − estimated payment.
    // Income/obligations come from HighSale (trended/verifiable income,
    // total_monthly_obligation) when present; the $6k/$2k stub is the flagged
    // fallback ONLY when no signal was supplied. Provenance is returned so a
    // decision computed on a guess is auditable as such.
    const income = input.declaredMonthlyIncomeCents ?? ASSUMED_INCOME_CENTS;
    const obligations = input.declaredMonthlyObligationsCents ?? ASSUMED_OBLIGATIONS_CENTS;
    const incomeSource: AffordabilitySource =
      input.declaredMonthlyIncomeCents !== undefined ? 'highsale' : 'assumed_stub';
    const obligationsSource: AffordabilitySource =
      input.declaredMonthlyObligationsCents !== undefined ? 'highsale' : 'assumed_stub';
    const monthlyPayment = this.estimateMonthlyPaymentCents(
      input.requestedAmountCents,
      input.termMonths,
    );
    const residual = income - obligations - monthlyPayment;

    if (residual < REQUIRED_BUFFER_CENTS) {
      reasonCodes.push(REASON_CODES.affordabilityFail);
      return {
        passes: false,
        reasonCodes,
        residualCents: residual,
        incomeSource,
        obligationsSource,
        policyVersion: POLICY_VERSION,
      };
    }

    return {
      passes: true,
      reasonCodes: [],
      residualCents: residual,
      incomeSource,
      obligationsSource,
      policyVersion: POLICY_VERSION,
    };
  }

  /** Crude APR-agnostic estimate (principal / term + 10% buffer). The
   *  contract-time amortization is exact — this is a screening figure. */
  private estimateMonthlyPaymentCents(principalCents: bigint, termMonths: number): bigint {
    const base = principalCents / BigInt(termMonths);
    return (base * 110n) / 100n;
  }
}
