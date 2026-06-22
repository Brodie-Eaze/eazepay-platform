import { z } from 'zod';
import { canonicalPrequalSchema, toCentsString } from './financials.js';
import type { RegBReasonCode } from './reason-codes.js';

/**
 * The `POST /v1/decide` wire contract.
 *
 * The partner-portal already calls this shape today (it posts
 * `{ applicationId, ...prequal }` and reads `{ rankedLenders }`). These
 * types are the canonical, services-side mirror of the portal's
 * `RankedLender` union. Field names are copied verbatim from
 * apps/partner-portal/lib/decision-engine.ts.
 *
 * Money on the WIRE is string-of-integer cents (ADR-0012/ADR-0044). The
 * internal `IncludedLender` keeps numeric `estimatedMaxCents` (the engine
 * computes in BigInt and holds `number`); `IncludedLenderWire` is the
 * serialised shape, produced by `toWireRankedLender` at the response boundary.
 */

/**
 * A lender the consumer is included for — INTERNAL shape. `estimatedMaxCents`
 * is `number`; it is serialised to a string-of-integer for the wire (ADR-0044).
 */
export interface IncludedLender {
  included: true;
  lenderId: string;
  displayName: string;
  /** 0..100 — likelihood of approval, given the consumer's profile. */
  propensityScore: number;
  /** Final rank — 1 = top. */
  rank: number;
  /** Estimated APR band the consumer would see, in basis points. */
  estimatedAprBps: number;
  /** Estimated max approval amount, in cents (internal numeric). */
  estimatedMaxCents: number;
}

/** A lender the consumer is excluded from — carries an AA-safe reason. */
export interface ExcludedLender {
  included: false;
  lenderId: string;
  displayName: string;
  /** Internal rule code that knocked the lender out (never shown to consumer). */
  reasonCode: string;
  /** CFPB Reg B code suitable for an adverse-action notice. */
  regBReasonCode: RegBReasonCode;
  /** Human-readable principal-reason text from CFPB Model Form C-1. */
  principalReasonText: string;
}

export type RankedLender = IncludedLender | ExcludedLender;

/** Runtime discriminator — mirrors the `if (!r.included)` portal idiom. */
export function isIncludedLender(r: RankedLender): r is IncludedLender {
  return r.included;
}

/**
 * WIRE shape of an included lender — `estimatedMaxCents` is a string of an
 * integer number of cents (ADR-0012/ADR-0044). Differs from `IncludedLender`
 * (internal numeric) only in that one field.
 */
export interface IncludedLenderWire extends Omit<IncludedLender, 'estimatedMaxCents'> {
  estimatedMaxCents: string;
}

/** WIRE shape of a ranked lender. `ExcludedLender` carries no money. */
export type RankedLenderWire = IncludedLenderWire | ExcludedLender;

/**
 * Serialise one internal ranked lender to its wire form, converting
 * `estimatedMaxCents` from numeric to string-of-integer cents (ADR-0044). An
 * excluded lender carries no money and passes through unchanged.
 */
export function toWireRankedLender(lender: RankedLender): RankedLenderWire {
  if (!lender.included) return lender;
  return { ...lender, estimatedMaxCents: toCentsString(lender.estimatedMaxCents) };
}

/** Request body: flattened `{ applicationId, ...canonicalPrequal }`. */
export const decideRequestSchema = canonicalPrequalSchema.extend({
  applicationId: z.string().uuid(),
});

/**
 * Internal (parsed) request — money fields are `number` cents. This is the
 * engine's input type (`z.output`). For the on-the-wire JSON the partner posts
 * (string cents) use `DecideRequestWire`.
 */
export type DecideRequest = z.infer<typeof decideRequestSchema>;

/**
 * On-the-wire request — money fields are string-of-integer cents (ADR-0044).
 * This is `z.input`: the exact JSON body a partner sends to `POST /v1/decide`.
 */
export type DecideRequestWire = z.input<typeof decideRequestSchema>;

/**
 * The decision engine's INTERNAL response — `rankedLenders` carry numeric
 * `estimatedMaxCents`. This is what the engine, persistence, and replay reason
 * over. It is serialised to string-of-integer cents (ADR-0044) at the HTTP
 * boundary via `toWireRankedLender` (see `DecideHttpResponse`).
 */
export interface DecideResponse {
  rankedLenders: RankedLender[];
}
