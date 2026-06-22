import type { EngineConfig } from './config.js';

/**
 * The slice of a lender quote the all-in MAPR computation reads. Declared
 * structurally (not as the full `LenderQuote`) so this module has no dependency
 * on @eazepay/service-lender — the orchestrator passes the quote, which is a
 * structural supertype of this shape.
 *
 * All money is integer cents (ADR-0028). `feesCents` is the lender's COVERED
 * charge total for MLA purposes — application/participation fees + credit-
 * insurance / debt-cancellation premiums + other finance charges the lender
 * folds into the offer. We fold the total; we never under-count a covered fee.
 */
export interface MaprQuoteInput {
  /** Interest-based APR in basis points (the TILA APR, NOT the MAPR). */
  aprBps: number;
  /** Total covered charges in integer cents (32 CFR 232.4(c)(1)). */
  feesCents: bigint;
  /** Amount financed in integer cents. */
  amountCents: bigint;
  /** Loan term in whole months. */
  termMonths: number;
}

const BPS_SCALE = 10_000n; // 100% = 10,000 bps
const MONTHS_PER_YEAR = 12n;

/**
 * True all-in Military APR (MAPR) in integer basis points, per 32 CFR 232.4(c).
 *
 * The MAPR folds the COVERED CHARGES (`feesCents` — finance charges, credit-
 * insurance / debt-cancellation premiums, ancillary-product fees, and
 * application/participation fees) onto the interest APR, annualized over the
 * financed amount and the term:
 *
 *   maprBps = aprBps + round( feesCents * 10000 * 12 / (amountCents * termMonths) )
 *
 * Fixed-point: all arithmetic is BigInt over integer cents (ADR-0028), so the
 * include/exclude boundary is byte-identical on replay. The rounding is
 * round-half-up on the annualized fee term; the final value is a small bounded
 * integer safely representable as `number`.
 *
 * Fail-closed: a non-positive financed amount or term cannot annualize a
 * per-period charge. Rather than divide-by-zero or silently drop the fee, the
 * function returns POSITIVE_INFINITY so the `> cap` test excludes the offer — a
 * covered borrower is never shown an offer whose all-in cost cannot be PROVEN
 * to be at or below the cap.
 *
 * Monotonic vs. the interest APR: when `feesCents == 0` the MAPR equals
 * `aprBps`, so a zero-fee offer behaves exactly as it did under the old
 * interest-APR-only filter. The gate can only become stricter, never looser.
 */
export function computeAllInMaprBps(quote: MaprQuoteInput): number {
  const { aprBps, feesCents, amountCents, termMonths } = quote;

  // Fail-closed on degenerate inputs — cannot annualize against a zero base.
  if (amountCents <= 0n || termMonths <= 0) {
    // A zero-fee, valid-APR quote with a degenerate base is still just its APR;
    // but we cannot reach here with amountCents>0, so any fee is unannualizable.
    // If there is no fee to annualize, the MAPR is simply the interest APR.
    if (feesCents <= 0n) return aprBps;
    return Number.POSITIVE_INFINITY;
  }

  // annualizedFeeChargeBps = feesCents * BPS_SCALE * 12 / (amountCents * termMonths)
  const numerator = feesCents * BPS_SCALE * MONTHS_PER_YEAR;
  const denominator = amountCents * BigInt(termMonths);
  // Round-half-up: add half the denominator before the integer division.
  const annualizedFeeChargeBps = (numerator + denominator / 2n) / denominator;

  return aprBps + Number(annualizedFeeChargeBps);
}

/**
 * The definitive 32 CFR 232.4 offer gate: true when this concrete lender offer's
 * ALL-IN MAPR breaches the MLA cap for a covered borrower. The cap is read from
 * the pinned, versioned EngineConfig (`mlaMaprCapBps`, 3600 = 36%), never a
 * magic literal.
 *
 * This is the authoritative gate. `knockouts.ts:exceedsMlaMaprCap` remains a
 * coarse pre-estimate that short-circuits the waterfall on the tier's estimated
 * APR (ignoring fees); it can only over-include relative to this real,
 * fee-aware test, which is the backstop.
 *
 * !!! HONESTY WARNING — THIS GATE IS CURRENTLY INERT FOR COVERED CHARGES !!!
 * `computeAllInMaprBps` folds `quote.feesCents`, but NO lender adapter populates
 * `feesCents` with the full set of 32 CFR 232.4(c) covered charges. Adapters set
 * `feesCents` to the consumer ORIGINATION FEE only (`dollarsToCents(o.originationFee)
 * ?? 0n`), and covered-care.adapter.ts hardcodes `feesCents: 0n` with a comment that
 * credit-insurance premiums are deliberately NOT folded in. The covered-charge
 * categories that actually drive MAPR over the interest APR — credit-insurance /
 * debt-cancellation premiums, ancillary-product fees, participation/application
 * fees — are absent from `feesCents`. With `feesCents == 0` the MAPR EQUALS the
 * interest `aprBps`, so this gate is behaviorally identical to the OLD
 * interest-APR-only filter for those offers. Do NOT represent all-in MAPR
 * enforcement as live. See ADR-0046 open-items (LAWYER-REQUIRED) and
 * `maprChargesUnproven` below, which surfaces the gap rather than silently passing.
 */
export function offerExceedsMlaMaprCap(quote: MaprQuoteInput, config: EngineConfig): boolean {
  return computeAllInMaprBps(quote) > config.mlaMaprCapBps;
}

/**
 * TRUE when an MLA-covered offer's all-in MAPR CANNOT BE PROVEN at or below the cap
 * because its 32 CFR 232.4(c) covered charges are absent from the quote.
 *
 * Today every adapter leaves `feesCents` at the origination fee or `0n` and never
 * folds in the covered-charge categories (credit-insurance / debt-cancellation
 * premiums, ancillary fees, participation/application fees). When `feesCents <= 0`
 * the MAPR fold contributes nothing, so `offerExceedsMlaMaprCap` reduces to the
 * old interest-APR-only test — the all-in gate is INERT for that offer. Approving
 * or ranking such an offer for a covered borrower would imply an enforcement the
 * pipeline does not actually perform ("green tests, red reality").
 *
 * This predicate exists to make that gap LOUD: a contract test asserts it is true
 * for any covered offer with unset/zero `feesCents`, and the orchestrator can use
 * it to refuse to silently present an MLA offer whose all-in cost is unprovable.
 * It is deliberately NOT a methodology — it does not attempt the finance-charge
 * computation or the bona-fide-fee exclusion (32 CFR 232.4(c)/(d)), which are
 * LAWYER-REQUIRED. It only detects the inert condition.
 */
export function maprChargesUnproven(quote: Pick<MaprQuoteInput, 'feesCents'>): boolean {
  return quote.feesCents <= 0n;
}
