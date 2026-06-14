import type { CanonicalPrequal } from './financials.js';
import type { HighSalePriors } from './feature-assembler.js';
import type { DecisionDisposition, IncompleteField } from './aggregate.js';
import type { RegBReasonCode } from './reason-codes.js';
import type { EngineVersionPins } from './decision-engine.port.js';
import type { RunDecisionResult } from './decide.js';
import type { ScoreContribution } from './scorer.js';
import { scorePropensity } from './scorer.js';
import type { ProjectedAggregate } from './persistence.js';
import type { DecideRequest } from './wire.js';
import {
  FEATURE_SCHEMA_VERSION,
  assertFeatureVectorFairLending,
  buildFeatureVector,
  type FeatureVector,
} from './feature-vector.js';

/**
 * DecisionEvent — the immutable, append-only DS/ML data-capture row (Wave 1).
 *
 * ONE row per /v1/decide call. This is the training substrate: it captures
 * EVERYTHING a data scientist / ML engineer needs to later tighten the
 * engine — the allow-listed feature vector, the eligibility results, the
 * propensity score + its signed contributions, the disposition + offers +
 * reason codes, the version pins the decision ran under, a REFERENCE to the
 * encrypted HighsaleSnapshot (never a re-store of raw PII), and a NULLABLE
 * outcome-label block to be filled later by funding/repayment events.
 *
 * Relationship to the EXISTING capture (do not duplicate):
 *   • DecisionRecord/DecisionBasis (persistence.ts) is the COMPLIANCE spine
 *     — PII-free queryable record + an ENCRYPTED §615(a) basis. That basis is
 *     sealed at rest, so DS cannot train on it directly.
 *   • DecisionEvent is the ANALYTICS/ML surface — a QUERYABLE, allow-listed,
 *     PII-key-free feature row + a label hook. It carries NO direct
 *     identifiers and NO prohibited basis; the encrypted PII stays in
 *     HighsaleSnapshot, referenced by id.
 *
 * Best-effort by design: the writer is invoked inside the decision write but
 * a capture failure MUST NOT fail the decision (the decision is
 * authoritative; capture is a downstream analytics convenience). The caller
 * logs + continues — see persistDecision's capture hook.
 *
 * Append-only / immutable: there is no update path for the captured columns.
 * The outcome label is the ONE later-mutable block, written by a SEPARATE
 * labelling job keyed on decisionId — never by the decide path.
 */

/** Bump when the captured DecisionEvent column set changes (migration signal). */
export const DECISION_EVENT_SCHEMA_VERSION = 1;

/**
 * Per-eligibility-rail result, flattened for DS. Mirrors the wire
 * rankedLenders but keyed for analytics: one entry per evaluated lender with
 * whether it was included and (if excluded) the honest internal + Reg B code.
 * No consumer data — lender ids + outcome codes only.
 */
export interface EligibilityResult {
  lenderId: string;
  included: boolean;
  /** Internal knockout code when excluded; null when included. */
  reasonCode: string | null;
  /** Reg B adverse-action code when excluded AND adverse; null otherwise. */
  regBReasonCode: RegBReasonCode | null;
}

/** The signed per-factor score breakdown, copied verbatim for DS reproducibility. */
export type ScoreContributionRow = ScoreContribution;

/**
 * The later-filled outcome label (the supervised-learning target). NULL at
 * decide time; populated by the funding/repayment labelling job keyed on
 * decisionId. `fundedAmountCents` is a JSON-safe number (bounded ≪ 2^53,
 * ADR-0012) — the authoritative money lives in the funding ledger, this is a
 * denormalised training label.
 */
export interface DecisionOutcomeLabel {
  /** e.g. 'funded' | 'declined_post_offer' | 'abandoned' | 'charged_off' | 'repaid'. */
  outcomeStatus: string;
  /** ISO-8601 UTC instant the outcome was observed. */
  outcomeAt: string;
  /** Funded principal in cents, or null when not funded. */
  fundedAmountCents: number | null;
}

/**
 * The append-only DecisionEvent row the repository persists. JSON-safe
 * throughout (numbers/strings/bools/null + the JSON blobs) so it maps to
 * Postgres columns + JSONB and flattens into the training view.
 */
export interface DecisionEventRow {
  /** The owning decisionId (FK → DecisionRecord.id) — the join key. */
  decisionId: string;
  applicationId: string;
  /** Denormalised tenant for RLS + DS partitioning; null when none applies. */
  merchantId: string | null;
  /**
   * FK → the EXISTING encrypted HighsaleSnapshot.id. The raw bureau PII stays
   * sealed there; DecisionEvent only references it. Null when the decision ran
   * on portal-supplied prequal signals (no soft-pull snapshot, World A v1).
   */
  highsaleSnapshotId: string | null;

  /** The allow-listed, fair-lending-asserted feature vector (→ JSONB). */
  featureVector: FeatureVector;
  featureSchemaVersion: number;

  // Version pins — same input + these reproduce the decision (SR 11-7).
  configVersion: string;
  engineVersion: EngineVersionPins;

  /** Per-lender eligibility results (→ JSONB array). */
  eligibilityResults: EligibilityResult[];

  // Scoring (the propensity + its explainable contributions).
  propensityScore: number;
  scoreContributions: ScoreContributionRow[];

  // Decision outcome (the mechanical/aggregated result).
  disposition: DecisionDisposition;
  /** Included-offer summary (lenderId + rank + estimate); no consumer data. */
  offers: DecisionEventOffer[];
  reasonCodes: RegBReasonCode[];
  incompleteFields: IncompleteField[];

  /** The supervised label — NULL until the labelling job fills it. */
  outcome: DecisionOutcomeLabel | null;

  /** This capture row's own schema version (self-describing on export). */
  eventSchemaVersion: number;
}

/** A captured offer summary — lender + rank + the displayed estimate. No PII. */
export interface DecisionEventOffer {
  lenderId: string;
  rank: number;
  estimatedAprBps: number;
  estimatedMaxCents: number;
  propensityScore: number;
}

/** Inputs the DecisionEvent builder needs beyond the decision itself. */
export interface BuildDecisionEventInput {
  decisionId: string;
  request: DecideRequest;
  runResult: RunDecisionResult;
  projected: ProjectedAggregate;
  /** Denormalised tenant; null when no merchant context applies. */
  merchantId: string | null;
  /** FK to the encrypted HighsaleSnapshot, or null on a portal-signal run. */
  highsaleSnapshotId: string | null;
  /** HighSale model priors, when a soft-pull supplied them. */
  priors?: HighSalePriors;
}

/**
 * Build the append-only DecisionEvent row from a completed decision.
 *
 * Re-runs `scorePropensity` to capture the SIGNED contributions (the wire
 * response only carries the scalar propensityScore); this is the same pure,
 * deterministic call the basis uses, so the captured contributions are
 * byte-identical to what the decision reasoned over (ADR-0028).
 *
 * The feature vector is built from the allow-listed prequal + priors and
 * passed through `assertFeatureVectorFairLending` HERE — so a prohibited
 * basis can never reach the DecisionEvent, and a violation throws before any
 * durable write (the caller treats capture failure as best-effort).
 */
export function buildDecisionEvent(input: BuildDecisionEventInput): DecisionEventRow {
  const { request, runResult, projected } = input;

  const prequal: CanonicalPrequal = {
    tier: request.tier,
    ficoBand: request.ficoBand,
    dti: request.dti,
    openTradelines: request.openTradelines,
    amountCents: request.amountCents,
    annualIncomeCents: request.annualIncomeCents,
    state: request.state,
    brand: request.brand,
    approvabilityPct: request.approvabilityPct,
  };

  const featureVector = buildFeatureVector(prequal, input.priors);
  // Fair-lending backstop at the durable boundary (mirrors assertAuditSafe).
  assertFeatureVectorFairLending(featureVector);

  const score = scorePropensity(prequal, runResult.snapshot.config);

  return {
    decisionId: input.decisionId,
    applicationId: request.applicationId,
    merchantId: input.merchantId,
    highsaleSnapshotId: input.highsaleSnapshotId,
    featureVector,
    featureSchemaVersion: FEATURE_SCHEMA_VERSION,
    configVersion: runResult.snapshot.configDigest,
    engineVersion: runResult.snapshot.versions,
    eligibilityResults: projectEligibility(runResult),
    propensityScore: score.propensityScore,
    scoreContributions: score.contributions,
    disposition: projected.disposition,
    offers: projected.offers.map((o) => ({
      lenderId: o.lenderId,
      rank: o.rank,
      estimatedAprBps: o.estimatedAprBps,
      estimatedMaxCents: o.estimatedMaxCents,
      propensityScore: o.propensityScore,
    })),
    reasonCodes: projected.reasonCodes,
    incompleteFields: projected.incompleteFields,
    outcome: null,
    eventSchemaVersion: DECISION_EVENT_SCHEMA_VERSION,
  };
}

/** Flatten the wire rankedLenders into per-lender eligibility rows for DS. */
function projectEligibility(runResult: RunDecisionResult): EligibilityResult[] {
  return runResult.response.rankedLenders.map((lender) =>
    lender.included
      ? { lenderId: lender.lenderId, included: true, reasonCode: null, regBReasonCode: null }
      : {
          lenderId: lender.lenderId,
          included: false,
          reasonCode: lender.reasonCode,
          regBReasonCode: lender.regBReasonCode,
        },
  );
}
