import { runDecision } from './decide.js';
import type { CanonicalPrequal } from './financials.js';
import type { CatalogProductFingerprint } from './snapshot.js';
import type { EngineConfig } from './config.js';
import { isIncludedLender } from './wire.js';

/**
 * Config-shadow comparator — the safety primitive for activating a new engine
 * config (e.g. ENGINE_CONFIG_V2's HighSale-approvability scorer factor) without
 * a served-behaviour change.
 *
 * It runs the SAME applicant under a primary (served) config and a shadow
 * (candidate) config and reports two things:
 *   1. Served-outcome STABILITY — the included lender set, the consumer-visible
 *      ranking order, and the top offer. Offers are ranked by consumer cost
 *      (ADR-0031), independent of the propensity score, so a sound scoring
 *      change leaves all three stable.
 *   2. The propensity SCORE deltas per lender — what the candidate config
 *      actually moves. This is the signal an operator watches in shadow before
 *      flipping the config active.
 *
 * Pure + standalone (ADR-0027): two runDecision calls + set/sequence math, no IO.
 */
export interface ConfigScoreDelta {
  lenderId: string;
  primaryScore: number;
  shadowScore: number;
  /** shadowScore − primaryScore. */
  delta: number;
}

export interface ConfigShadowResult {
  /** Same SET of included lender ids under both configs. */
  includedSetStable: boolean;
  /** Identical consumer-visible ranking SEQUENCE (cost order is config-independent). */
  orderStable: boolean;
  /** The #1 presented offer is unchanged. */
  topOfferStable: boolean;
  /** Per-lender propensity score movement (primary → shadow), sorted by lender. */
  scoreDeltas: ConfigScoreDelta[];
  /** Largest absolute propensity move across included lenders (0 if none moved). */
  maxAbsScoreDelta: number;
}

export function compareConfigShadow(args: {
  prequal: CanonicalPrequal;
  products: readonly CatalogProductFingerprint[];
  primaryConfig: EngineConfig;
  shadowConfig: EngineConfig;
  mlaCovered?: boolean;
}): ConfigShadowResult {
  const mlaCovered = args.mlaCovered ?? false;
  const primary = runDecision(args.prequal, args.products, {
    config: args.primaryConfig,
    mlaCovered,
  }).response;
  const shadow = runDecision(args.prequal, args.products, {
    config: args.shadowConfig,
    mlaCovered,
  }).response;

  const primaryIncluded = primary.rankedLenders.filter(isIncludedLender);
  const shadowIncluded = shadow.rankedLenders.filter(isIncludedLender);
  const primaryIds = primaryIncluded.map((l) => l.lenderId);
  const shadowIds = shadowIncluded.map((l) => l.lenderId);

  const primarySet = new Set(primaryIds);
  const shadowSet = new Set(shadowIds);
  const includedSetStable =
    primarySet.size === shadowSet.size && [...primarySet].every((id) => shadowSet.has(id));
  const orderStable =
    primaryIds.length === shadowIds.length && primaryIds.every((id, i) => id === shadowIds[i]);
  const topOfferStable = primaryIds[0] === shadowIds[0];

  const shadowScoreById = new Map(shadowIncluded.map((l) => [l.lenderId, l.propensityScore]));
  const scoreDeltas: ConfigScoreDelta[] = primaryIncluded
    .map((l) => {
      const shadowScore = shadowScoreById.get(l.lenderId) ?? l.propensityScore;
      return {
        lenderId: l.lenderId,
        primaryScore: l.propensityScore,
        shadowScore,
        delta: shadowScore - l.propensityScore,
      };
    })
    .sort((a, b) => a.lenderId.localeCompare(b.lenderId));

  const maxAbsScoreDelta = scoreDeltas.reduce((m, d) => Math.max(m, Math.abs(d.delta)), 0);

  return { includedSetStable, orderStable, topOfferStable, scoreDeltas, maxAbsScoreDelta };
}
