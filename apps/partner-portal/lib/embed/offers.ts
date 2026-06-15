/**
 * Consumer-best offer shaping for the merchant embed.
 *
 * The embed surface (merchant page → iframe) shows the consumer their
 * financing options. UDAAP (12 USC 5536) forbids ranking those options by
 * what's best for EazePay or the merchant — the order shown MUST be the one
 * that is best for the CONSUMER. We define consumer-best as LOWEST APR FIRST
 * (ties broken by larger max-approval, then lender id for determinism).
 *
 * The decision engine ranks INCLUDED lenders by descending propensity (the
 * internal scorer's notion of "most likely to approve"), which is a useful
 * internal signal but is NOT a consumer-facing ordering. This module
 * deliberately RE-SORTS the included set into consumer-best order and is the
 * ONLY ordering the embed ever serves. Never re-order by economics.
 *
 * It also strips the offer down to a non-PII card: lender display name, APR
 * band, estimated max. No consumer financials, no raw bureau data, nothing
 * the merchant page (which receives the offer count via postMessage) could
 * use to reconstruct PII.
 */

import type { IncludedLender, RankedLender } from '../decision-engine';

/** A single consumer-facing offer card. Non-PII by construction. */
export interface EmbedOffer {
  lenderId: string;
  displayName: string;
  /** APR the consumer would see, in basis points (599 = 5.99%). */
  estimatedAprBps: number;
  /** Estimated max approval amount, in cents. */
  estimatedMaxCents: number;
}

/**
 * Project the engine's ranked lenders into consumer-best embed offers.
 *
 *   1. keep only INCLUDED lenders (excluded = adverse-action, not an offer).
 *   2. sort LOWEST APR FIRST — the consumer-best order. Ties: larger max
 *      first, then lenderId asc for a stable, audit-reproducible sequence.
 *
 * Pure: no IO, no mutation of the input array.
 */
export function toConsumerBestOffers(ranked: readonly RankedLender[]): EmbedOffer[] {
  return ranked
    .filter((r): r is IncludedLender => r.included)
    .map((r) => ({
      lenderId: r.lenderId,
      displayName: r.displayName,
      estimatedAprBps: r.estimatedAprBps,
      estimatedMaxCents: r.estimatedMaxCents,
    }))
    .sort((a, b) => {
      if (a.estimatedAprBps !== b.estimatedAprBps) {
        return a.estimatedAprBps - b.estimatedAprBps; // lowest APR first
      }
      if (a.estimatedMaxCents !== b.estimatedMaxCents) {
        return b.estimatedMaxCents - a.estimatedMaxCents; // larger max first
      }
      return a.lenderId < b.lenderId ? -1 : a.lenderId > b.lenderId ? 1 : 0;
    });
}
