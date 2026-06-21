/**
 * Shared per-instance circuit breaker for lender adapters (ADR-0040).
 *
 * Extracted, unchanged in policy, from the two private copies that previously
 * lived inline in `lightstream.adapter.ts` and `sofi.adapter.ts`. Every lender
 * adapter that can fail operationally now holds ONE instance of this class and
 * consults it at the top of `quote()`.
 *
 * ── What it buys ─────────────────────────────────────────────────────────
 * Prevents a dead or slow lender API from consuming an AbortSignal timeout
 * slot on EVERY `/v1/decide` request while the lender is down. After
 * `threshold` consecutive failures the circuit opens and the adapter
 * fast-fails (returns a clean per-lender `error`) WITHOUT a network call —
 * so the orchestrator's `Promise.allSettled` waterfall is not dragged to the
 * timeout boundary by one corpse. After `resetAfterMs` the circuit half-opens
 * (failure counter reset to 0) and allows one probe request through; if that
 * probe succeeds the circuit stays closed, if it fails it re-opens on the next
 * `threshold`-strike count.
 *
 * ── Scope: per ECS task instance (NOT Redis-shared) ──────────────────────
 * Each adapter owns its OWN breaker instance — a SoFi outage never trips the
 * LightStream breaker (this class is the policy, not shared state). A tripped
 * circuit on one replica does not affect other replicas, and a rolling restart
 * resets all breakers cleanly. At current scale (< 5 req/s checkout) this is
 * sufficient. A Redis-shared breaker (fleet-wide open/closed state) is the
 * ideal end-state and is a drop-in behind this same public surface
 * (`isOpen()` / `onSuccess()` / `onFailure()`) — see ADR-0040 §3.
 *
 * ── PII ──────────────────────────────────────────────────────────────────
 * Operates purely on operational counters (a consecutive-failure count and a
 * timestamp). It never touches, logs, or persists applicant PII, credit data,
 * or any request body.
 */
export interface CircuitBreakerOptions {
  /** Open after this many CONSECUTIVE failures. Default 5. A single transient
   *  failure must never open the circuit (preserves outcome-neutral behavior). */
  threshold?: number;
  /** Half-open this long after the last failure, in ms. Default 30_000. */
  resetAfterMs?: number;
}

export class AdapterCircuitBreaker {
  private failures = 0;
  private lastFailureAt = 0;
  private readonly threshold: number;
  private readonly resetAfterMs: number;

  constructor(opts: CircuitBreakerOptions = {}) {
    this.threshold = opts.threshold ?? 5;
    this.resetAfterMs = opts.resetAfterMs ?? 30_000;
  }

  /**
   * True when the circuit is OPEN (skip the call, fast-fail). Side-effecting
   * only in the half-open transition: once `resetAfterMs` has elapsed since the
   * last failure it resets the counter to 0 and returns false, letting exactly
   * one probe request through.
   */
  isOpen(): boolean {
    if (this.failures < this.threshold) return false;
    if (Date.now() - this.lastFailureAt > this.resetAfterMs) {
      this.failures = 0; // half-open — allow one request through
      return false;
    }
    return true;
  }

  /** A clean result closed the circuit; reset the consecutive-failure counter. */
  onSuccess(): void {
    this.failures = 0;
  }

  /** A failure/timeout; increment the consecutive-failure counter and stamp it. */
  onFailure(): void {
    this.failures++;
    this.lastFailureAt = Date.now();
  }
}
