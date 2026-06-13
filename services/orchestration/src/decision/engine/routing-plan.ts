/**
 * Routing plan (Increment 4a) — propensity-ordered descent for EFFICIENCY.
 *
 * This orders the PULL sequence — which lenders to attempt, in what order, and
 * when to stop — to maximise approvals-per-pull in World B. It deliberately does
 * NOT reorder the consumer-facing offers: those are always displayed
 * consumer-best (lowest cost, ADR-0031). Putting EazePay's economics ahead of
 * the borrower's price would be a UDAAP / fair-lending exposure, so PULL order
 * (our efficiency) is kept strictly separate from DISPLAY order (the consumer's
 * best price).
 *
 * Pure + deterministic (ADR-0027/0028): a stable sort over candidates, no IO.
 * Today the propensity is applicant-level (constant across lenders), so the
 * descent falls back to catalog priority then estimated cost; when a per-lender
 * propensity model lands (World B), it drives the order with zero call-site
 * change.
 */

export interface RoutingCandidate {
  lenderId: string;
  lenderProductId: string;
  /** P(approve at this lender), 0..100. Per-lender when available; else applicant-level. */
  propensity: number;
  /** Catalog priority (higher = preferred) — the deterministic tie-break. */
  priority: number;
  /** Estimated consumer APR bps (lower = cheaper) — the final cost tie-break. */
  estAprBps: number;
}

export interface RoutingStep {
  /** 1-based position in the descent. */
  order: number;
  lenderId: string;
  lenderProductId: string;
  /** The primary ordering key actually used (propensity). */
  routingScore: number;
}

export interface RoutingPlan {
  /** Pull order for the World-B descent — NOT the consumer display order. */
  steps: RoutingStep[];
  /** Stop the descent once this many approvals are secured (cost/latency control). */
  stopAfterApprovals: number;
}

export interface RoutingPlanOptions {
  /** Default 3 — secure a few strong offers without burning the whole panel. */
  stopAfterApprovals?: number;
}

/**
 * Build the propensity-ordered pull plan. Order: highest approval likelihood
 * first, then catalog priority, then cheaper-for-the-consumer, then lender id
 * for a fully deterministic, replayable sequence.
 */
export function buildRoutingPlan(
  candidates: readonly RoutingCandidate[],
  opts: RoutingPlanOptions = {},
): RoutingPlan {
  const stopAfterApprovals = opts.stopAfterApprovals ?? 3;
  const ordered = [...candidates].sort(
    (a, b) =>
      b.propensity - a.propensity ||
      b.priority - a.priority ||
      a.estAprBps - b.estAprBps ||
      a.lenderId.localeCompare(b.lenderId),
  );
  const steps: RoutingStep[] = ordered.map((c, i) => ({
    order: i + 1,
    lenderId: c.lenderId,
    lenderProductId: c.lenderProductId,
    routingScore: c.propensity,
  }));
  return { steps, stopAfterApprovals };
}
