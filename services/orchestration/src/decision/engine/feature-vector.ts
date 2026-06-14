import type { CanonicalPrequal } from './financials.js';
import type { HighSalePriors } from './feature-assembler.js';

/**
 * The ML-FACING feature vector (Wave 1, DS/ML data-capture substrate).
 *
 * This is the allow-listed, FLAT, queryable projection of one decision's
 * inputs — the exact shape a data scientist trains on. It is DELIBERATELY
 * DISTINCT from three neighbours:
 *
 *   • `CanonicalPrequal` (financials.ts) — the engine's validated INPUT
 *     contract. The FeatureVector is built FROM it.
 *   • `AssembledFeatures` (feature-assembler.ts) — the engine-INTERNAL
 *     working shape (prequal + affordability BigInt cents + priors). Not
 *     queryable (BigInt isn't JSON), and richer than what DS needs.
 *   • `DurableBasis` (persistence.ts) — the ENCRYPTED §615(a) compliance
 *     basis. PII-bearing, sealed at rest, NOT trainable directly.
 *
 * THE FAIR-LENDING BOUNDARY (ECOA / Reg B, 12 CFR 1002.6) is inherited:
 * every field here is sourced by NAME from the already-allow-listed
 * `CanonicalPrequal` + `HighSalePriors`. The prohibited-basis demographic
 * block (gender, ethnicity, marital_status, …) is structurally unreachable
 * — it is neither typed on the inputs nor present on this output — so a
 * prohibited field cannot land in a FeatureVector by construction. The
 * `assertFeatureVectorFairLending` guard re-checks at the durable boundary
 * (defense-in-depth, mirroring `assertAuditSafe`).
 *
 * Pure + deterministic: identical inputs yield a deeply-equal vector, so a
 * captured feature row replays byte-identically (ADR-0028).
 */

/**
 * Bump when the FeatureVector field set changes (column add/remove/rename).
 * DS keys training pipelines off this so a schema change is an explicit,
 * versioned migration — never a silent column drift. Mirrors
 * BASIS_SCHEMA_VERSION.
 */
export const FEATURE_SCHEMA_VERSION = 1;

/**
 * The flat ML feature vector. JSON-safe scalars only (number | string |
 * boolean | null) so it serialises to a queryable JSONB column AND flattens
 * cleanly into the `decision_features_v1` training view's columns. No BigInt,
 * no nested objects — DS reads this as one row.
 *
 * `featureSchemaVersion` is embedded so a row is self-describing once
 * exported to the warehouse (a Parquet/JSONL row carries its own version).
 */
export interface FeatureVector {
  featureSchemaVersion: number;

  // ── Credit signals (allow-listed CanonicalPrequal) ───────────────────────
  /** Soft-pull A–D tier (best → worst). */
  tier: CanonicalPrequal['tier'];
  /** Approx FICO (5-pt band); null on thin file. */
  ficoBand: number | null;
  /** Debt-to-income ratio [0,1]; null on insufficient data. */
  dti: number | null;
  /** Count of open revolving tradelines; null on thin file. */
  openTradelines: number | null;
  /** HighSale's own approvability estimate, whole percent [0,100]; null thin. */
  approvabilityPct: number | null;

  // ── Loan / context signals ───────────────────────────────────────────────
  /** Requested loan size, cents (JSON number — bounded ≪ 2^53, ADR-0012). */
  amountCents: number;
  /** Annual income, cents (0 when only the stub would apply). */
  annualIncomeCents: number;
  /** 2-letter US state (quasi-identifier; never a protected class). */
  state: string;
  /** Vertical brand the application came through. */
  brand: CanonicalPrequal['brand'];

  // ── HighSale model priors (carried as priors only, never a basis) ────────
  /** HighSale approval probability [0,1]; null thin file. */
  priorApprovalRate: number | null;
  /** HighSale qualified flag; null thin file. */
  priorIsQualified: boolean | null;
  /** HighSale confidence [0,1]; null thin file. */
  priorConfidenceScore: number | null;
}

/**
 * The exact key set the fair-lending guard allow-lists. Derived from the
 * FeatureVector type at one site so adding a field is a single, reviewed edit
 * here (and a FEATURE_SCHEMA_VERSION bump) — never an accidental leak.
 */
const ALLOWED_FEATURE_KEYS: ReadonlySet<keyof FeatureVector> = new Set([
  'featureSchemaVersion',
  'tier',
  'ficoBand',
  'dti',
  'openTradelines',
  'approvabilityPct',
  'amountCents',
  'annualIncomeCents',
  'state',
  'brand',
  'priorApprovalRate',
  'priorIsQualified',
  'priorConfidenceScore',
]);

/**
 * Build the ML FeatureVector from the engine's allow-listed inputs. Every
 * field is read BY NAME from `CanonicalPrequal` (never spread) + the priors
 * bag, so the demographic block has no path in. Priors default to null when
 * absent (the engine may run without HighSale priors at v1).
 */
export function buildFeatureVector(
  prequal: CanonicalPrequal,
  priors?: HighSalePriors,
): FeatureVector {
  return {
    featureSchemaVersion: FEATURE_SCHEMA_VERSION,
    tier: prequal.tier,
    ficoBand: prequal.ficoBand,
    dti: prequal.dti,
    openTradelines: prequal.openTradelines,
    approvabilityPct: prequal.approvabilityPct ?? null,
    amountCents: prequal.amountCents,
    annualIncomeCents: prequal.annualIncomeCents,
    state: prequal.state,
    brand: prequal.brand,
    priorApprovalRate: priors?.approvalRate ?? null,
    priorIsQualified: priors?.isQualified ?? null,
    priorConfidenceScore: priors?.confidenceScore ?? null,
  };
}

/**
 * Local mirror of the SEC-040 banned-key regex (kept byte-equal with
 * persistence.ts so the engine stays standalone-pure, ADR-0027). A feature
 * column whose NAME matches a direct-identifier pattern is a programmer error.
 */
const BANNED_FEATURE_KEY = /ssn|dob|name|address|phone|email|account|routing/i;

/**
 * Prohibited-basis NAME patterns (ECOA / Reg B 12 CFR 1002.6). The
 * FeatureVector type makes these structurally unreachable; this guard is the
 * durable-boundary backstop — if a future edit widened the type or a caller
 * hand-built a vector, a prohibited column name fails CLOSED here rather than
 * silently entering the training set.
 */
const PROHIBITED_BASIS_KEY =
  /gender|sex|ethnic|race|racial|marital|religion|national_origin|nationality|disab|pregnan|children|occupation|education|\bage\b|birth|language|net_worth|home_value|business_owner|estimated_(income|current)/i;

/**
 * Assert a FeatureVector carries ONLY allow-listed feature columns and no
 * direct-identifier / prohibited-basis key at any depth (ADR-0033
 * defense-in-depth). Throws a plain Error — a violation is a programmer error
 * and MUST stop the durable write before it reaches the training substrate.
 *
 * Two-sided: (1) every present key must be in ALLOWED_FEATURE_KEYS (no
 * surprise columns), and (2) no key may match the banned-identifier or
 * prohibited-basis regex (catches a renamed leak even if it were allow-listed
 * by mistake).
 */
export function assertFeatureVectorFairLending(vector: FeatureVector): void {
  for (const key of Object.keys(vector)) {
    if (!ALLOWED_FEATURE_KEYS.has(key as keyof FeatureVector)) {
      throw new Error(
        `feature_vector_unexpected_field: '${key}' is not in the allow-list; a feature column must be reviewed and added to ALLOWED_FEATURE_KEYS + FEATURE_SCHEMA_VERSION`,
      );
    }
    if (BANNED_FEATURE_KEY.test(key)) {
      throw new Error(
        `feature_vector_direct_identifier: '${key}' matches the SEC-040 banned-key regex; reference the subject by id, never store an identifier as a feature`,
      );
    }
    if (PROHIBITED_BASIS_KEY.test(key)) {
      throw new Error(
        `feature_vector_prohibited_basis: '${key}' matches an ECOA/Reg B prohibited-basis pattern; a protected class can never be a model feature (12 CFR 1002.6)`,
      );
    }
  }
}
