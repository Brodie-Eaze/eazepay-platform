import type { ConsumerTier } from './financials.js';

/**
 * The pinned, versioned engine configuration (ADR-0028).
 *
 * This blob is the single source of truth for every tunable the engine
 * uses: the hard-eligibility envelope (P2), the MLA cap (P2), and the
 * propensity scorer's tier bases / APR bands / weights (P3). It is NOT a
 * relational rules DSL — that is deliberately deferred (ADR-0028).
 *
 * Two invariants make decisions replayable byte-identically:
 *   1. Money is string-of-integer cents (ADR-0012) — never float, never
 *      BigInt here, so the blob is JSON-serialisable and content-hashable.
 *   2. The frozen constant below is immutable at runtime; the only way to
 *      change behaviour is to publish a new version + bump CONFIG_VERSION,
 *      which changes the content digest and therefore the snapshot id.
 *
 * The v1 scorer coefficients are coefficient-based, not learned
 * (ADR-0021), and MUST pass disparate-impact testing before launch
 * (ADR-0029 pre-launch gate).
 */

export const ENGINE_POLICY_VERSION = 'policy-2026.05.31';
export const ENGINE_RULE_VERSION = 'rules-2026.05.31';
export const ENGINE_SCORER_VERSION = 'scorer-linear-2026.05.31';
export const CONFIG_VERSION = 'config-2026.05.31';

export interface AprBandBps {
  minBps: number;
  maxBps: number;
}

export interface TierConfig {
  /** Starting propensity points for this tier, in scoreScale units. */
  baseScore: number;
  /** Estimated APR band a consumer in this tier would see. */
  aprBandBps: AprBandBps;
}

export interface ScorerWeights {
  /** FICO below this floor contributes nothing. */
  ficoFloor: number;
  /** Points (scoreScale units) added per FICO point above the floor. */
  ficoPerPointAboveFloor: number;
  /** Points subtracted per whole percent of DTI. */
  penaltyPerDtiPct: number;
  /** Points added per open tradeline, up to maxTradelineCredit. */
  pointsPerOpenTradeline: number;
  maxTradelineCredit: number;
  /** Points subtracted per whole percent the request exceeds product max. */
  penaltyPerPctAmountOver: number;
  /**
   * Points added per whole percent of HighSale approvability (v2+). Omitted
   * in v1, where it contributes nothing — so v1 stays byte-identical. Lets
   * the score discriminate WITHIN a tier using HighSale's own approvability
   * model (the v1 score did not — see the decision-engine gap audit).
   */
  pointsPerApprovabilityPct?: number;
}

export interface EngineConfig {
  configVersion: string;
  /** Fixed-point denominator: internal scores are integers 0..(100*scoreScale). */
  scoreScale: number;
  /** Residual-income floor for affordability, cents (string per ADR-0012). */
  affordabilityBufferCents: string;
  /** Program-wide hard envelope. Per-lender envelopes (tighter) come from the catalog. */
  envelope: {
    minAmountCents: string;
    maxAmountCents: string;
    minTermMonths: number;
    maxTermMonths: number;
  };
  /** Military Lending Act all-in MAPR cap — 36% => 3600 bps (32 CFR 232). */
  mlaMaprCapBps: number;
  tiers: Record<ConsumerTier, TierConfig>;
  weights: ScorerWeights;
  /**
   * Minimum approved-offer count that stops descent at each tier.
   * The waterfall runs tiers in order: internal → prime → near_prime → bnpl → subprime.
   * After each tier completes, if approvedCount >= gate (and gate > 0), descent stops.
   * A gate of 0 means "always run this tier completely — never stop early".
   */
  waterfallGates: {
    internal: number;
    prime: number;
    near_prime: number;
    bnpl: number;
    subprime: number;
  };
}

function deepFreeze<T>(o: T): T {
  if (o && typeof o === 'object') {
    for (const v of Object.values(o)) deepFreeze(v);
    Object.freeze(o);
  }
  return o;
}

/**
 * v1 engine config. Envelope mirrors the existing program knockouts
 * (services/orchestration/src/decision/policy.ts HARD_KNOCKOUTS:
 * max $100,000, term 3..84) so the new engine's include/exclude set can
 * match the legacy scorer in shadow (ADR-0028). Scorer coefficients are
 * free to differ — only the included-set and reason codes must match.
 */
export const ENGINE_CONFIG_V1: EngineConfig = deepFreeze({
  configVersion: CONFIG_VERSION,
  scoreScale: 100,
  affordabilityBufferCents: '50000', // $500
  envelope: {
    minAmountCents: '0', // no program floor; per-lender minimums apply via the catalog
    maxAmountCents: '10000000', // $100,000
    minTermMonths: 3,
    maxTermMonths: 84,
  },
  mlaMaprCapBps: 3600,
  tiers: {
    A: { baseScore: 9000, aprBandBps: { minBps: 599, maxBps: 1499 } },
    B: { baseScore: 7500, aprBandBps: { minBps: 1499, maxBps: 2299 } },
    C: { baseScore: 6000, aprBandBps: { minBps: 2299, maxBps: 2999 } },
    // maxBps 3599 = 35.99% — intentionally below MLA 36% cap (3600 bps) but the
    // program-level MLA gate uses this tier ceiling as a coarse pre-filter only.
    // The definitive MLA compliance gate is the post-quote MAPR filter in
    // orchestration.service.ts that fires for mlaCovered=true borrowers.
    D: { baseScore: 4500, aprBandBps: { minBps: 2999, maxBps: 3599 } },
  },
  weights: {
    ficoFloor: 300,
    ficoPerPointAboveFloor: 10,
    penaltyPerDtiPct: 50,
    pointsPerOpenTradeline: 100,
    maxTradelineCredit: 1000,
    penaltyPerPctAmountOver: 200,
  },
  waterfallGates: {
    internal: 1, // 1 internal/white-label offer stops descent
    prime: 2, // stop after 2 prime offers secured
    near_prime: 1, // 1 near-prime offer is enough
    bnpl: 1,
    subprime: 0, // gate=0: always run subprime completely if reached
  },
});

/** v2 config version. Activating v2 revs the content digest + snapshot id. */
export const CONFIG_VERSION_V2 = 'config-2026.06.13-highsale-v2';

/**
 * v2 — adds HighSale approvability as a fixed-point scored factor so the
 * propensity discriminates WITHIN a tier (v1 did not — see the
 * decision-engine gap audit). v1 (ENGINE_CONFIG_V1) is left byte-identical
 * so its snapshot / replay digests are unaffected; v2 is NOT yet the active
 * config. The 10-points/% coefficient is a pre-calibration starting value and
 * MUST clear the ADR-0029 disparate-impact gate before v2 is made active.
 */
export const ENGINE_CONFIG_V2: EngineConfig = deepFreeze({
  ...ENGINE_CONFIG_V1,
  configVersion: CONFIG_VERSION_V2,
  weights: { ...ENGINE_CONFIG_V1.weights, pointsPerApprovabilityPct: 10 },
});
