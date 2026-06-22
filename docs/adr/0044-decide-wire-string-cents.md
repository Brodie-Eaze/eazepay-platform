# ADR-0044: `/v1/decide` money fields are string-of-integer cents on the wire

- **Status:** Accepted
- **Date:** 2026-06-22
- **Deciders:** Brodie
- **Relates to:** ADR-0012 (money as BigInt cents, serialised as string-of-integer), ADR-0031 (catalog-only prequal), ADR-0041 (decide wire contract hardening)

## Context

ADR-0012 made the wire format for every monetary JSON field a
**string of an integer** (cents), parsed to BigInt for math. The
`/v1/decide` endpoint shipped its money fields as JSON **numbers**
instead — `amountCents` / `annualIncomeCents` on the request
(`financials.ts`) and `estimatedMaxCents` on each included lender in
the response (`wire.ts`). A `financials.ts` comment justified this as
"these prequal fields are bounded, so `number` is exact here."

That carve-out is real for today's values, but it is still a contract
deviation: `/v1/decide` is the single externally-versioned,
partner-facing money endpoint in this service, and the catalog
fingerprint it already emits (`snapshot.ts`,
`CatalogProductFingerprint.min/maxAmountCents`) is **already** string
cents per ADR-0012. Two money encodings on one endpoint is exactly the
"two paths is two bugs" failure ADR-0012 closed:

- Non-JS client SDKs (Python/Ruby/PHP) that follow the documented
  "money fields are strings" rule mis-parse `/v1/decide` numbers.
- A future field that legitimately exceeds `2^53` cents (e.g. an
  aggregate or a non-USD minor unit) silently loses precision with no
  schema-level tripwire.
- The deviation is invisible at the type level — `z.number()` and a
  bounded comment are not an enforced contract.

## Decision

The **external `/v1/decide` wire money fields are string-of-integer
cents**, validated by a strict Zod codec:

- **Request** (`canonicalPrequalSchema` → `decideRequestSchema`):
  `amountCents` and `annualIncomeCents` accept a string of an integer
  on the wire and **transform** to a JavaScript `number` in the parsed
  output. The string is validated `^-?\d+$` (no decimals, no
  exponent, no leading `+`, no whitespace), then range-checked with
  the same bounds as before (`amountCents` `1..10_000_000`,
  `annualIncomeCents` `>= 0`). A value outside `Number.MAX_SAFE_INTEGER`
  is rejected — the codec refuses to silently lose precision.
- **Response** (`DecideHttpResponse`): each included lender's
  `estimatedMaxCents` is serialised as a string of an integer at the
  controller boundary.

**Internal representation is unchanged.** `CanonicalPrequal`,
`IncludedLender`, and every engine module keep numeric cents and the
existing BigInt fixed-point math (`estimatedMaxCents()` already lifts
to BigInt). The codec lives **only at the external boundary**: the
parse output and the pre-serialisation response are byte-identical to
before, so the engine, persistence, fingerprint, idempotency key, and
all replay invariants (ADR-0028, ADR-0033) are untouched. This is the
narrowest change that makes the wire conform to ADR-0012 without
re-meaning any persisted id.

The split is expressed in the type system: `z.input<>` of the request
schema is the **wire shape** (string cents), `z.infer<>`/`z.output<>`
is the **internal shape** (number cents). `DecideRequestWire` names the
wire input explicitly.

## Alternatives considered

- **Leave it as `number` (status quo).** Rejected. It is a documented
  contract deviation on the one externally-versioned money endpoint;
  the "bounded today" justification does not survive a non-JS client
  or a future larger field, and it diverges from the catalog
  fingerprint on the _same_ endpoint.
- **Make the internal `CanonicalPrequal` BigInt too.** Rejected for
  this lane. It would touch ~10 engine modules and every fixture for
  zero wire benefit, and risks the replay/fingerprint invariants. The
  engine already promotes to BigInt exactly where it does money math.
- **Accept both string and number on the request (lenient input).**
  Rejected. Lenient money parsing is how float drift creeps back in;
  a strict single encoding is the ADR-0012 posture. (Partner cutover
  is coordinated; the portal sends what the contract says.)

## Consequences

- `docs/bff-contract.md` documents `/v1/decide` money fields as
  `string` and the contract version note is bumped.
- This is a **breaking wire change** for any caller posting numeric
  `amountCents`/`annualIncomeCents` or reading numeric
  `estimatedMaxCents`. The branch is held pre-merge (ADR-0031 fork);
  the partner-portal payload is updated in lockstep at cutover.
- The codec gives a precise RFC-7807 validation error (per ADR-0041)
  when a money field is a number, a decimal string, or out of range —
  no silent coercion.
- Internal replay, idempotency, fingerprint, and persisted ids are
  provably unchanged (the parsed output equals the prior numeric
  output for every in-range value).
