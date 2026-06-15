import type {
  LenderBookingContext,
  LenderBookingResult,
  LenderEligibility,
  LenderEvaluationContext,
  LenderQuoteResult,
} from '../lender.types.js';

/**
 * Single interface every lender — internal (BuzzPay) and external —
 * implements. Identical contract on both sides keeps orchestration honest:
 * routing decisions cannot branch on internal-vs-external in a way that
 * disadvantages the consumer.
 */
export interface LenderAdapter {
  /** Stable string id matched against `lenders.adapter_key` in the DB. */
  readonly adapterKey: string;

  /** Cheap, synchronous-feeling eligibility check (no external I/O ideally).
   *  Called within the orchestrator's hot path before any quote() call. */
  isEligible(ctx: LenderEvaluationContext): Promise<LenderEligibility>;

  /** Real quote — the SOFT-pull prequal. Adapter should respect the timeout
   *  signal — orchestrator enforces a hard timeout on top regardless. */
  quote(ctx: LenderEvaluationContext, opts: { signal: AbortSignal }): Promise<LenderQuoteResult>;

  /**
   * HARD-pull-and-book step (ADR-0034). OPTIONAL: existing adapters and tests
   * that predate booking keep compiling, and an adapter that has not wired its
   * booking integration simply omits this method. When absent, the
   * orchestrator treats it as `{ outcome: 'not_supported' }` (see
   * `resolveBook` below) — which is NOT an adverse action, so the consumer is
   * returned to offers_presented to pick a different lender.
   *
   * book() must ONLY be called after the consumer affirmatively selected the
   * offer AND authorized the hard pull for THIS lender — the orchestrator
   * enforces that gate. The adapter respects the timeout signal; the
   * orchestrator enforces a hard timeout on top regardless.
   */
  book?(ctx: LenderBookingContext, opts: { signal: AbortSignal }): Promise<LenderBookingResult>;
}

export const LENDER_ADAPTERS = Symbol('LENDER_ADAPTERS');

/**
 * Port guard — invoke an adapter's optional book() uniformly. An adapter that
 * has not implemented booking yields `{ outcome: 'not_supported' }` rather
 * than throwing or being a missing-method runtime error. Centralised here so
 * every caller (orchestrator, tests) honours the same "not supported yet"
 * contract.
 */
export function resolveBook(
  adapter: LenderAdapter,
  ctx: LenderBookingContext,
  opts: { signal: AbortSignal },
): Promise<LenderBookingResult> {
  if (typeof adapter.book !== 'function') {
    return Promise.resolve({ outcome: 'not_supported' });
  }
  return adapter.book(ctx, opts);
}
