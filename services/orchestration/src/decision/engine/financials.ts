import { z } from 'zod';

/**
 * Canonical, PII-classified client-financials contract.
 *
 * This is the validated boundary the decision engine reasons over. It
 * mirrors `PrequalInputs` in apps/partner-portal/lib/decision-engine.ts
 * field-for-field so the `/v1/decide` request is a drop-in (the portal
 * sends `{ applicationId, ...prequal }` with cents as JSON numbers).
 *
 * Cents are **string-of-integer** on the wire (ADR-0012, ADR-0044): every
 * monetary JSON field is the decimal string of an integer number of cents,
 * never a JSON number. The codec below validates the string strictly and
 * transforms it to a JavaScript `number` for the engine's internal
 * representation; the engine then promotes to BigInt for fixed-point math so
 * decisions replay byte-identically (ADR-0028). The internal `CanonicalPrequal`
 * (the parsed OUTPUT type) keeps numeric cents — the string codec lives ONLY at
 * this external boundary, so `z.input<>` is the wire shape and `z.infer<>` is
 * the internal shape. The catalog fingerprint already uses string cents
 * (snapshot.ts) and is unchanged.
 */

export const BRANDS = ['tradepay', 'medpay', 'coachpay', 'direct'] as const;
export type Brand = (typeof BRANDS)[number];

/** Consumer credit tier A–D, derived by the soft pull (best → worst). */
export const CONSUMER_TIERS = ['A', 'B', 'C', 'D'] as const;
export type ConsumerTier = (typeof CONSUMER_TIERS)[number];

/**
 * Strict string-of-integer cents — a non-empty decimal string with an optional
 * leading `-`, NO decimal point, exponent, leading `+`, or whitespace. This is
 * the wire encoding for money per ADR-0012/ADR-0044.
 */
const INTEGER_CENTS_STRING = /^-?\d+$/;

/**
 * Build a Zod codec for a string-of-integer cents wire field (ADR-0044).
 *
 * Wire INPUT is a strict integer string; the codec transforms it to a
 * JavaScript `number` (the engine's internal representation) and applies the
 * same numeric bounds the field had as `z.number()`. Precision is guaranteed:
 * a magnitude above `Number.MAX_SAFE_INTEGER` is REJECTED rather than silently
 * rounded — refusing precision loss is the whole point of ADR-0012. `min`/`max`
 * are in cents and are inclusive when provided.
 *
 * `z.input` of the result is `string` (wire); `z.output` is `number` (internal).
 */
function integerCentsString(bounds: { min?: number; max?: number; positive?: boolean }) {
  return z
    .string()
    .regex(INTEGER_CENTS_STRING, 'must be a string of an integer number of cents')
    .superRefine((value, ctx) => {
      // Zod runs every refinement regardless of a prior `.regex()` failure, so
      // re-guard the shape here before `BigInt(value)` (which throws on a
      // decimal/exponent string). A malformed value already raised its own
      // issue from `.regex()`; we just skip the range math.
      if (!INTEGER_CENTS_STRING.test(value)) return;
      // Range-check the magnitude as BigInt BEFORE coercing to Number, so an
      // out-of-safe-range value is rejected, never rounded (ADR-0012).
      const cents = BigInt(value);
      if (cents > BigInt(Number.MAX_SAFE_INTEGER) || cents < BigInt(-Number.MAX_SAFE_INTEGER)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'cents value exceeds the safe-integer range',
        });
        return;
      }
      const n = Number(cents);
      if (bounds.positive && n <= 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'must be a positive amount of cents',
        });
      }
      if (bounds.min !== undefined && n < bounds.min) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: `must be >= ${bounds.min} cents` });
      }
      if (bounds.max !== undefined && n > bounds.max) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: `must be <= ${bounds.max} cents` });
      }
    })
    .transform((value) => Number(BigInt(value)));
}

/**
 * Serialise an internal numeric-cents value to its string-of-integer wire form
 * (ADR-0012/ADR-0044). The inverse of `integerCentsString`'s transform; used at
 * the response boundary where the engine holds `number` but the wire is string.
 * Throws on a non-integer input — a fractional cent is a programmer error, not
 * a wire value, and must never be silently truncated.
 */
export function toCentsString(cents: number): string {
  if (!Number.isInteger(cents)) {
    throw new RangeError(`cents must be an integer, received ${cents}`);
  }
  return BigInt(cents).toString();
}

export const canonicalPrequalSchema = z
  .object({
    tier: z.enum(CONSUMER_TIERS),
    /** Approx FICO (5-point band). NULL on thin file — NOT a decline. */
    ficoBand: z.number().int().min(300).max(850).nullable(),
    /** Debt-to-income ratio (0..1). NULL on insufficient data. */
    dti: z.number().min(0).max(1).nullable(),
    openTradelines: z.number().int().min(0).nullable(),
    /** Loan size requested by the consumer, in string-of-integer cents (ADR-0044). */
    amountCents: integerCentsString({ positive: true, max: 10_000_000 }),
    /** Annual income in string-of-integer cents (self-reported, bureau-validated). */
    annualIncomeCents: integerCentsString({ min: 0 }),
    /** 2-letter US state / territory (uppercase). */
    state: z.string().regex(/^[A-Z]{2}$/),
    brand: z.enum(BRANDS),
    /**
     * HighSale's own approvability estimate, quantized to whole percent
     * (0..100). NULL on a thin / no-hit file. Read only by the v2+ scorer
     * (config-gated); v1 ignores it. Optional so existing v1 prequal
     * literals and fixtures are unaffected.
     */
    approvabilityPct: z.number().int().min(0).max(100).nullable().optional(),
  })
  .strict();

/**
 * Internal (parsed) prequal — money fields are `number` cents (ADR-0044). This
 * is `z.output`: the engine reasons over this shape and promotes to BigInt for
 * math. For the on-the-wire shape (string cents) use `CanonicalPrequalWire`.
 */
export type CanonicalPrequal = z.infer<typeof canonicalPrequalSchema>;

/**
 * On-the-wire prequal — money fields are string-of-integer cents (ADR-0044).
 * This is `z.input`: the exact JSON the partner posts. Distinct from
 * `CanonicalPrequal`, whose money fields are the parsed `number`.
 */
export type CanonicalPrequalWire = z.input<typeof canonicalPrequalSchema>;

/**
 * Data-classification tag per field — consumed by the PII tooling
 * (classify-before-write, encryption-at-rest, retention). Every field
 * the engine touches is classified; nothing is unclassified by default.
 */
export type DataClassification = 'pii_financial' | 'pii_quasi' | 'internal' | 'public';

export const PREQUAL_FIELD_CLASSIFICATION: Record<keyof CanonicalPrequal, DataClassification> = {
  tier: 'internal',
  ficoBand: 'pii_financial',
  dti: 'pii_financial',
  openTradelines: 'pii_financial',
  amountCents: 'pii_financial',
  annualIncomeCents: 'pii_financial',
  state: 'pii_quasi',
  brand: 'internal',
  approvabilityPct: 'pii_financial',
};
