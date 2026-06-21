/**
 * Resilient-quote guard (ADR-0040): the one-call composition of the per-lender
 * bulkhead + circuit breaker that every adapter's `quote()` wraps its real
 * body in.
 *
 * Ordering (deliberate):
 *   1. Bulkhead first — acquire a slot. If full, SHED immediately
 *      (`bulkhead_full`) without touching the breaker or the network.
 *   2. Breaker check INSIDE the slot — if the circuit is open, fast-fail
 *      (`circuit_open`) and release the slot in the same microtask, so an open
 *      circuit never pins a slot.
 *   3. Run the adapter body. The body itself records breaker success/failure
 *      (it already knows the difference between an operational error and a
 *      credit decline — a decline is NOT a breaker failure).
 *
 * The body returns the adapter's normal `LenderQuoteResult`. The two shed/short
 * surfaces (`bulkhead_full`, `circuit_open`) are operational errors — the same
 * shape the orchestrator already records as `LenderRoute(outcome='error')` and
 * proceeds past; they are NOT adverse actions and never enter the AAN path.
 *
 * PII: this guard sees only the result discriminant. It never logs; the adapter
 * body owns its (de-identified) logging.
 */
import type { LenderQuoteResult } from '../../lender.types.js';
import type { AdapterBulkhead } from './bulkhead.js';
import { BULKHEAD_FULL } from './bulkhead.js';
import type { AdapterCircuitBreaker } from './circuit-breaker.js';

export interface ResilientQuoteDeps {
  bulkhead: AdapterBulkhead;
  circuit: AdapterCircuitBreaker;
  /** Called when the bulkhead sheds (full) — for the adapter to log/observe. */
  onBulkheadFull?: () => void;
  /** Called when the breaker is open (fast-fail) — for the adapter to log. */
  onCircuitOpen?: () => void;
}

/**
 * Wrap an adapter `quote()` body with the bulkhead + breaker. The `body` MUST
 * call `circuit.onFailure()` / `circuit.onSuccess()` itself — it is the only
 * code that can tell an operational failure from a credit decline.
 */
export async function runResilientQuote(
  deps: ResilientQuoteDeps,
  body: () => Promise<LenderQuoteResult>,
): Promise<LenderQuoteResult> {
  const result = await deps.bulkhead.run<LenderQuoteResult>(async () => {
    if (deps.circuit.isOpen()) {
      deps.onCircuitOpen?.();
      return { outcome: 'error', reasonCodes: ['circuit_open'] };
    }
    return body();
  });

  if (result === BULKHEAD_FULL) {
    deps.onBulkheadFull?.();
    return { outcome: 'error', reasonCodes: ['bulkhead_full'] };
  }
  return result;
}
