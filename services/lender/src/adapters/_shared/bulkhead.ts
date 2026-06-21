/**
 * Shared per-lender bulkhead (ADR-0040).
 *
 * A tiny non-blocking semaphore that caps how many `quote()` calls can be
 * IN-FLIGHT to a single lender instance at once. Each adapter owns its OWN
 * bulkhead, so one saturated lender can never consume another lender's slots —
 * that is the isolation property: one slow partner cannot starve the whole
 * worker/socket pool.
 *
 * ── Shed, do not queue ───────────────────────────────────────────────────
 * When all slots are taken, `tryAcquire()` returns false IMMEDIATELY. The
 * adapter then sheds the overflow call as a clean per-lender
 * `{ outcome: 'error', reasonCodes: ['bulkhead_full'] }` — the same surface the
 * orchestrator already records as `LenderRoute(outcome='error')` and proceeds
 * past. We deliberately do NOT queue/wait: queueing would re-introduce exactly
 * the latency tail this slice removes. Backpressure here is load-shedding, not
 * buffering.
 *
 * ── Always release ───────────────────────────────────────────────────────
 * The caller MUST release the slot in a `finally`, so it is returned on
 * success, decline, error, AND on the AbortSignal timeout. `run()` is the
 * convenience wrapper that guarantees this.
 *
 * ── Scope & PII ──────────────────────────────────────────────────────────
 * Per ECS task instance (concurrency is a per-replica resource — it should NOT
 * be Redis-shared; see ADR-0040 §3). Operates purely on an integer in-flight
 * count; never touches PII, credit data, or any request body.
 */
export interface BulkheadOptions {
  /** Max concurrent in-flight calls per lender instance. Default 8. */
  maxConcurrent?: number;
}

/** Sentinel a `run()` body returns to indicate the bulkhead shed the call. */
export const BULKHEAD_FULL = Symbol('bulkhead_full');

export class AdapterBulkhead {
  private inFlight = 0;
  private readonly maxConcurrent: number;

  constructor(opts: BulkheadOptions = {}) {
    this.maxConcurrent = opts.maxConcurrent ?? 8;
  }

  /** Current number of in-flight calls (for tests / introspection). */
  get active(): number {
    return this.inFlight;
  }

  /** Try to take a slot. Returns true and reserves a slot, or false if full. */
  tryAcquire(): boolean {
    if (this.inFlight >= this.maxConcurrent) return false;
    this.inFlight++;
    return true;
  }

  /** Return a previously-acquired slot. Never drops below 0. */
  release(): void {
    if (this.inFlight > 0) this.inFlight--;
  }

  /**
   * Run `fn` inside a bulkhead slot. If the bulkhead is full, does NOT call
   * `fn` and resolves to the `BULKHEAD_FULL` sentinel so the caller can shed.
   * The slot is always released in a `finally`.
   */
  async run<T>(fn: () => Promise<T>): Promise<T | typeof BULKHEAD_FULL> {
    if (!this.tryAcquire()) return BULKHEAD_FULL;
    try {
      return await fn();
    } finally {
      this.release();
    }
  }
}
