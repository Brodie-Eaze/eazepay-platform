# ADR-0040: Lender-adapter resilience — unified circuit breaker + per-lender bulkhead

- **Status:** Accepted
- **Date:** 2026-06-21
- **Deciders:** Brodie + Builder Council (reliability/SRE seat)
- **Relates to:** ADR-0023 (BullMQ async orchestration), ADR-0027 (decision-engine placement / module-first / standalone-pure), ADR-0033 (decision persistence + encrypted DLQ), ADR-0034 (booking — hard-pull step), ADR-0037 (decision-engine reliability & observability — golden signals / drain / recovery). Closes the **Reliability G4 / R5** gaps in `docs/ELEVATION-AUDIT.md`: "only 2 of 13 lender adapters have a circuit breaker; breakers are per-replica and duplicated; no bulkhead — one hung partner burns its full timeout on every request and can starve worker capacity, blowing the latency SLO platform-wide."

## Context

The lender marketplace fans a single `/v1/decide` prequal out to up to 13 lender
adapters via the orchestrator's `Promise.allSettled` waterfall. Each adapter is a
SOFT-pull `quote()` that, for the bureau-priced lenders, makes one outbound
`fetch()` under an `AbortSignal` the orchestrator arms with a hard timeout (5s
default). The waterfall resolves when the slowest in-flight adapter settles.

Two reliability holes existed:

1. **No breaker on 11 of 13 adapters.** Only `lightstream` and `sofi` carried a
   circuit breaker, and each carried its **own private copy** of an
   `AdapterCircuitBreaker` class (identical code, defined twice). The other 11 —
   `avant`, `upgrade`, `lendingclub`, `us_bank`, `us_bank_avvance`,
   `covered_care`, `buzzpay`, `queen_street`, `prism_cashflow`, `engine_tech`,
   `mock_prime` — had none. When a partner API goes dark, every `/v1/decide`
   request still pays that lender's **full AbortSignal timeout** before the
   waterfall can settle. A single dead prime lender therefore drags **every**
   checkout's p95/p99 to the timeout boundary — the exact "one slow partner blows
   the latency SLO platform-wide" failure.

2. **No bulkhead.** Nothing caps how many `quote()` calls can be in-flight to a
   single lender at once. Under a burst (or when one partner is slow-not-dead,
   so the breaker never trips but every call hangs for ~5s), in-flight calls to
   that one lender pile up and consume worker/event-loop and socket capacity that
   healthy lenders and other applications need. One slow partner can starve the
   whole pool.

### The hard constraints this ADR works within

- **Additive only — zero decision-outcome change (`behaviorChanged=false`).** A
  healthy waterfall must return the **same** offers, the same consumer-best
  ranking, the same decline reason codes, the same §615(a) basis. The breaker and
  bulkhead change only **failure and latency** behavior: a _dead_ lender
  fast-fails instead of burning its timeout; a _saturated_ lender sheds the
  overflow call as a clean per-lender error instead of starving the pool. On the
  happy path neither is on the critical edge — the breaker is CLOSED and the
  bulkhead has free slots, so `quote()` runs exactly as before.

- **A shed/short-circuited call is the SAME surface as today's per-lender
  failure.** When the breaker is open or the bulkhead is full, `quote()` returns
  `{ outcome: 'error', reasonCodes: [...] }` — the identical shape the orchestrator
  already records as `LenderRoute(outcome='error')` and proceeds past. This is an
  **operational** error (NOT an adverse action / NOT a credit decline), so it
  never enters the AAN/Reg-B notice path. `circuit_open` and `bulkhead_full` are
  operational reason codes, exactly like the existing `adapter_exception`.

- **PII-first (PII-first default).** This is a real FCRA/ECOA consumer-credit
  engine. The breaker and bulkhead operate purely on **operational counters**
  (consecutive-failure count, in-flight count, a timestamp). They never touch,
  log, or persist applicant PII, credit data, or the request body. The only
  identifiers that reach a log line are the de-identified ones already logged
  today (`applicationId`, `adapterKey`). No new PII surface.

- **Standalone, dependency-light (ADR-0027).** The shared util imports nothing but
  the language runtime — no `@nestjs/*`, no `@prisma/client`, no network library.
  It is a plain class, unit-testable in isolation, safe to import from every
  adapter.

- **Worktree resolution constraint (ADR-0033).** `@prisma/client` / `express` do
  not resolve by name in this checkout; a `Cannot find module '@prisma/client'`
  tsc error from `lender.types.ts` is a **pre-existing** artifact unrelated to
  this slice and is not chased here.

## Decision

### 1. Extract one shared `AdapterCircuitBreaker` (`adapters/_shared/circuit-breaker.ts`)

Delete the two duplicated private `AdapterCircuitBreaker` classes
(`lightstream.adapter.ts`, `sofi.adapter.ts`) and replace them with a single
shared implementation under `services/lender/src/adapters/_shared/`. Policy is
**byte-for-byte the same** as the two breakers it replaces, so the two adapters
that already had a breaker behave identically:

- **Threshold = 5.** Open only after **5 consecutive** failures/timeouts. A single
  transient failure does NOT open the circuit — this is what preserves the
  existing "network failure → one `outcome:'error'`" tests and the
  outcome-neutral happy path.
- **Reset = 30 s (half-open).** After 30 s the circuit half-opens: the failure
  counter resets to 0 and exactly one probe request is allowed through. Success
  keeps it closed; failure re-opens it on the next 5-strike count.
- **`onSuccess()` resets the counter to 0**; **`onFailure()` increments and stamps
  `lastFailureAt`.** `isOpen()` is the only read; it is side-effecting only in the
  half-open transition (counter reset), exactly as before.

Each adapter owns its **own breaker instance** (a private field), so a SoFi outage
never trips the LightStream breaker. The shared class is just the _policy_, not
shared _state_.

**Applied to all 13 adapters** at the top of `quote()`:

- The 8 bureau-priced HTTP adapters (`lightstream`, `sofi`, `avant`, `upgrade`,
  `lendingclub`, `us_bank_avvance`, `covered_care`, `prism_cashflow`):
  `isOpen()` → fast-fail `circuit_open`; `onFailure()` on every network/non-2xx/
  parse error; `onSuccess()` on a clean mapped result.
- The 3 scaffold adapters that `throw` pending credentials (`us_bank`,
  `queen_street`, `engine_tech`): wrapped so the breaker counts the repeated
  `*_pending_api_credentials` / `*_not_implemented` throw as a failure and, after
  5 strikes, fast-fails with `circuit_open` **without re-throwing** — so an
  un-credentialed lender that is hit every request stops paying the throw/catch
  on the hot path once its breaker opens. The first ≤4 throws still propagate
  unchanged, preserving the existing "missing credentials → throws" contract that
  the orchestrator's `Promise.allSettled` catches.
- The 2 deterministic in-process adapters (`buzzpay`, `mock_prime`): these do **no
  I/O and cannot fail operationally**, so wiring a breaker would be dead code.
  They are left unchanged and explicitly out of breaker scope (documented in
  their headers). "All 13 adapters" is satisfied by the 11 that can fail; the 2
  that cannot are a deliberate no-op.

### 2. Per-lender bulkhead (`adapters/_shared/bulkhead.ts`)

A tiny semaphore that caps **concurrent in-flight `quote()` calls per lender
instance**. Default `maxConcurrent = 8`. When a `quote()` starts it tries to take
a slot; if none is free it **immediately sheds** the call as
`{ outcome: 'error', reasonCodes: ['bulkhead_full'] }` (no queueing, no waiting —
queueing would re-introduce the latency tail we are removing). The slot is
released in a `finally`, so it is returned on success, decline, error, **and on
the AbortSignal timeout**. Each adapter holds its own bulkhead instance, so one
saturated lender can never consume another lender's slots — that is the bulkhead
isolation property.

`maxConcurrent = 8` is sized for current scale (< 5 req/s checkout, single-offer
fan-out): comfortably above steady-state concurrency per lender, low enough that a
slow-not-dead partner cannot pin more than 8 event-loop continuations / sockets
before the rest of its load sheds cleanly. It is a constructor parameter so it can
be tuned per lender later without touching adapter logic.

The bulkhead wraps the breaker check too (slot is acquired first, then the breaker
short-circuit runs inside the slot and releases it), so a fast-failing open circuit
never holds a slot for more than a microtask.

### 3. Why per-replica (not Redis-shared) for now

The breaker state is **per ECS task instance**, exactly as the two original
breakers were. A tripped breaker on one replica does not inform the others, and a
rolling restart resets all breakers cleanly. At current scale (< 5 req/s, ~2-4
Fargate tasks) this is sufficient: each replica independently discovers a dead
lender within 5 consecutive failures (sub-second at any real traffic), and the
blast radius of "one replica re-learns the outage" is a handful of extra timeouts,
not a SLO breach.

A **Redis-shared breaker** (all replicas see the same open/closed state, so the
_first_ replica to detect an outage protects the _fleet_ immediately) is the ideal
end state and is **explicitly deferred** here because it needs the shared Redis
client wired into the lender service (an infra step beyond this owned-files slice).
The shared `AdapterCircuitBreaker` is written so that swap is a **drop-in**: its
public surface (`isOpen()` / `onSuccess()` / `onFailure()`) is the seam a
Redis-backed implementation implements behind the same interface, and the bulkhead
is likewise per-replica by design (concurrency is a per-replica resource, so it
should NOT be shared — only the breaker should). **Follow-up: ADR-TBD "Redis-shared
lender circuit breaker" once the lender service has a Redis client.**

## Consequences

**Positive**

- A dead lender now fast-fails after 5 strikes per replica instead of burning its
  full AbortSignal timeout on every `/v1/decide` — the waterfall's
  `Promise.allSettled` is no longer dragged to the timeout boundary by one corpse.
  Directly protects the platform p95/p99 latency SLO.
- A slow-not-dead lender can pin at most `maxConcurrent` (8) in-flight calls before
  shedding; it can no longer starve worker/socket capacity that healthy lenders and
  other applications need. Bulkhead isolation is per-lender.
- One unified, unit-tested breaker replaces two copy-pasted ones — no drift, one
  place to evolve (e.g. the Redis swap).
- Zero new dependencies; zero PII surface; zero decision-outcome change.

**Negative / accepted**

- Per-replica breaker means each replica independently re-learns an outage (≤5
  failures each). Accepted at current scale; the Redis swap removes it.
- A hard shed (`bulkhead_full`) on a genuine, sustained, legitimate burst could
  drop an otherwise-serviceable quote for that one lender on that one request. The
  consumer still gets every other lender's offers, and the orchestrator records a
  clean per-lender `error` — strictly better than the alternative (the burst
  starving _all_ lenders). `maxConcurrent` is tunable if a lender's real ceiling
  is higher.
- `book()` (the hard-pull step, ADR-0034) is **out of scope** here — it is gated,
  low-frequency, and not on the fan-out hot path that drives the latency SLO. The
  breaker/bulkhead wrap only `quote()`. Extending resilience to `book()` is a
  future slice if booking volume ever warrants it.

## Verification

- All 9 existing adapter spec files (91 tests) stay green — the happy path,
  decline path, missing-credentials throw, lead-provider-not-wired throw,
  single-network-failure `error`, and PII-redaction assertions are all preserved
  because the breaker defaults CLOSED and a single failure never opens it.
- New specs (`test/circuit-breaker.spec.ts`, `test/bulkhead.spec.ts`,
  `test/adapter-resilience.spec.ts`) cover: open-after-5, fast-fail-while-open,
  half-open-after-reset, success-resets-counter; slot acquire/release, shed-when-
  full, release-on-throw; and an end-to-end "a dead lender's 6th call fast-fails
  without a fetch" plus "a saturated lender sheds the 9th concurrent call" against
  a real adapter.
