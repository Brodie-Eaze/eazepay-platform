/**
 * Decision Engine — propensity scoring + persistence.
 *
 * Sits between HighSale (pre-qual data in) and the lender marketplace
 * (offers fan-out). For each application it:
 *
 *   1. Filters out lenders the consumer FAILS a hard rule on
 *      (brand mismatch, tier mismatch, amount envelope, eligibility
 *      rules — FICO floor, DTI cap, geography, etc.).
 *   2. Computes a propensity score per remaining lender (likelihood
 *      of approval, 0–100). Higher = more likely.
 *   3. Ranks the eligible set: propensity × lender priority × fee
 *      economics.
 *   4. Persists the full decision (inputs + ranked output) to the
 *      `decisions` table for audit, replay, and the offers page.
 *
 * Engine choice (Block 3 in the strategy doc):
 *   • `engine: 'trutopia'` — calls Tim's cloud engine (set
 *     TRUTOPIA_ENGINE_URL + TRUTOPIA_ENGINE_KEY)
 *   • `engine: 'internal'` — runs the rule-based scorer in this file
 *   • `engine: 'fallback'` — synthetic, deterministic. Always available.
 *
 * Without env vars configured the engine returns the internal scorer
 * output so the platform demo loop closes without external dependencies.
 *
 * Reg B / FCRA notes
 * ------------------
 * Every excluded lender row carries an internal `reasonCode` AND a
 * Reg B reason code (CFPB Model Form C-1). The internal code preserves
 * engineering context (which envelope, which tier); the Reg B code is
 * what shows up on the consumer's adverse-action notice. The mapper
 * lives at `internalReasonToRegB()` below — keep it pure and exported
 * so the adverse-action notice generator can call it directly.
 *
 * Persistence integrity
 * ---------------------
 * The DB write of the `decisions` row + the `application_events` audit
 * row is wrapped in a single transaction (Task #44a). On transaction
 * failure we do NOT swallow — the payload is written to a file-backed
 * DLQ at `${cwd}/dlq/decisions/<decisionId>.json` and a metric counter
 * is bumped so the runbook alert fires. The decision still returns to
 * the consumer; replay reads the DLQ on Postgres recovery.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { hasDb, getDb, schema } from './db';
import { safeLog } from './safe-log';
import { withSpan } from './observability/tracing';
import { SAMPLE_LENDERS, type Brand, type LenderTier } from './api-v1/shared';
import { incrementMetric } from './observability/metrics';

/* ---------- types ---------- */

export interface PrequalInputs {
  /** A | B | C | D — derived by HighSale soft pull. */
  tier: 'A' | 'B' | 'C' | 'D';
  /** Approx FICO (5-point band). NULL on thin file. */
  ficoBand: number | null;
  /** Debt-to-income ratio (0..1). NULL on insufficient data. */
  dti: number | null;
  openTradelines: number | null;
  /** Loan size requested by the consumer, in cents. */
  amountCents: number;
  /** Annual income in cents (self-reported, validated by bureau). */
  annualIncomeCents: number;
  /** 2-letter US state. */
  state: string;
  brand: Brand;
}

/**
 * CFPB Reg B / Model Form C-1 adverse-action reason codes. These are
 * the only labels acceptable on a 12 CFR 1002.9(a)(2) notice — internal
 * engineering codes like `tier_mismatch:C` cannot be shown to consumers.
 */
export type RegBReasonCode =
  | 'INCOME_INSUFFICIENT'
  | 'CREDIT_HISTORY_INSUFFICIENT'
  | 'CREDIT_PROFILE_NEGATIVE'
  | 'DTI_EXCESSIVE'
  | 'RESIDENCE_DURATION'
  | 'EMPLOYMENT_DURATION'
  | 'GEOGRAPHY'
  | 'LOAN_AMOUNT_TOO_SMALL'
  | 'LOAN_AMOUNT_TOO_LARGE';

/**
 * RankedLender — discriminated union on `included`.
 *
 * The previous shape was a wide object with nullable Reg B fields. Every
 * consumer had to remember `if (!r.included)` before reading the
 * adverse-action fields, and the invariant was enforced only by
 * convention (see `excludedLender()` below). The union makes the
 * invariant a type-system property: an `IncludedLender` cannot carry a
 * `regBReasonCode`, an `ExcludedLender` cannot carry a propensity score,
 * and TypeScript will refuse to compile any consumer that tries.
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
  /** Estimated max approval amount, in cents. */
  estimatedMaxCents: number;
}

export interface ExcludedLender {
  included: false;
  lenderId: string;
  displayName: string;
  /** Internal rule code that knocked the lender out. */
  reasonCode: string;
  /** CFPB Reg B code suitable for an adverse-action notice. */
  regBReasonCode: RegBReasonCode;
  /** Human-readable principal-reason text from CFPB Model Form C-1. */
  principalReasonText: string;
}

export type RankedLender = IncludedLender | ExcludedLender;

/**
 * Decision mode — the contract the orchestrator branches on.
 *
 *   normal
 *     A decision was computed and persisted. Caller proceeds to offers.
 *
 *   fallback_internal
 *     Trutopia upstream failed, but the consumer's profile carried
 *     enough signal that the internal rule-based scorer can produce a
 *     defensible offer-ranking result. Caller proceeds to offers; the
 *     persisted row is labelled engine='internal' with engineFallback=true.
 *     Acceptable for offer-ranking (which is not sanctions-blocking).
 *
 *   failed_persisted_to_dlq
 *     Either:
 *       (a) Trutopia upstream failed AND the consumer profile was too
 *           thin for the internal scorer to produce a meaningful
 *           ranking (no FICO, no DTI, no tradelines), OR
 *       (b) The decision was computed but the DB transaction failed —
 *           payload was written to the file-backed DLQ, caller MUST NOT
 *           proceed to offers because there is no canonical decision row.
 *     The application's status is moved to 'failed_decisioning' (case a)
 *     or 'failed_persisted_to_dlq' (case b) so an operator can pick it
 *     up from the queue. Fail-CLOSED is the correct posture here:
 *     under FCRA we cannot synthesise a decline reason without ranking
 *     evidence, and we cannot synthesise an approval without identity
 *     verification.
 */
export type DecisionMode = 'normal' | 'fallback_internal' | 'failed_persisted_to_dlq';

/** Top-level status surfaced to the orchestrator. `failed` is paired
 *  with decisionMode='failed_persisted_to_dlq' on every error path. */
export type DecisionStatus = 'ok' | 'failed';

/** Fields common to every decision-result arm. */
interface DecisionResultBase {
  decisionId: string;
  engine: 'trutopia' | 'internal' | 'fallback';
  engineVersion: string;
  /** True when the persisted `engine` reflects a fallback from another
   * engine (e.g. Trutopia upstream failed → internal scorer ran). */
  engineFallback: boolean;
  latencyMs: number;
}

/** Clean decision — Trutopia (or the selected engine) computed a ranked
 * list and persistence succeeded (or was disabled). Orchestrator
 * proceeds to offers. */
export interface NormalDecisionResult extends DecisionResultBase {
  decisionMode: 'normal';
  status: 'ok';
  detail: null;
  rankedLenders: RankedLender[];
  eligibleCount: number;
  excludedCount: number;
  topPropensityScore: number | null;
}

/** Trutopia upstream failed but the consumer profile was rich enough
 * that the internal rule-based scorer produced a defensible offer-
 * ranking. Orchestrator proceeds to offers. */
export interface FallbackDecisionResult extends DecisionResultBase {
  decisionMode: 'fallback_internal';
  status: 'ok';
  detail: null;
  engineFallback: true;
  rankedLenders: RankedLender[];
  eligibleCount: number;
  excludedCount: number;
  topPropensityScore: number | null;
}

/** Fail-CLOSED arm. Either Trutopia was down + profile was too thin to
 * score internally, or the DB transaction failed and the payload landed
 * in the file-backed DLQ. Orchestrator MUST NOT proceed to offers — the
 * application is marked `failed_decisioning` or `failed_persisted_to_dlq`
 * and an operator picks it up from the queue. */
export interface FailedDecisionResult extends DecisionResultBase {
  decisionMode: 'failed_persisted_to_dlq';
  status: 'failed';
  /** Machine code describing the failure. Examples:
   *  'thin_file_no_fallback', 'persist_failed'. */
  detail: string;
  /** May be non-empty in the `persist_failed` sub-case (we computed a
   * ranking but couldn't persist it) and empty in the
   * `thin_file_no_fallback` sub-case. Either way the orchestrator MUST
   * NOT proceed to offers. */
  rankedLenders: RankedLender[];
  eligibleCount: number;
  excludedCount: number;
  topPropensityScore: number | null;
}

/** Discriminated union on `decisionMode`. Consumers narrow via
 *  `switch (result.decisionMode)`; the `failed_persisted_to_dlq` arm
 *  carries a non-null `detail` enforced by the type. */
export type DecisionResult = NormalDecisionResult | FallbackDecisionResult | FailedDecisionResult;

/* ---------- Reg B reason-code mapping (Task #47) ---------- */

const REG_B_PRINCIPAL_TEXT: Record<RegBReasonCode, string> = {
  INCOME_INSUFFICIENT: 'Income insufficient for amount of credit requested',
  CREDIT_HISTORY_INSUFFICIENT: 'Insufficient number of credit references provided',
  CREDIT_PROFILE_NEGATIVE: 'Credit application incomplete',
  DTI_EXCESSIVE: 'Excessive obligations in relation to income',
  RESIDENCE_DURATION: 'Length of residence',
  EMPLOYMENT_DURATION: 'Length of employment',
  GEOGRAPHY: 'We do not grant credit in your state at this time',
  LOAN_AMOUNT_TOO_SMALL: 'Loan amount below minimum',
  LOAN_AMOUNT_TOO_LARGE: 'Loan amount above maximum',
};

/**
 * Translate an internal engine reason code into a CFPB Reg B reason
 * code + principal-reason text. The engine's internal codes encode
 * engineering context (which envelope, which tier) and are NOT
 * compliant adverse-action language under 12 CFR 1002.9.
 *
 * Mappings:
 *   • `brand_mismatch:*`                → GEOGRAPHY (we treat brand
 *     verticals like geographic markets — we don't extend credit in
 *     this vertical at this time)
 *   • `tier_mismatch:*`                 → CREDIT_PROFILE_NEGATIVE
 *   • `amount_outside_envelope:MIN-MAX` → LOAN_AMOUNT_TOO_SMALL or
 *     LOAN_AMOUNT_TOO_LARGE, picked by comparing the requested amount
 *     against the envelope bounds embedded in the code
 *   • Unknown                            → CREDIT_PROFILE_NEGATIVE
 *     (conservative default; TODO add an explicit mapping if a new
 *     internal code lands)
 *
 * `requestedAmountCents` is only consulted for envelope codes — if
 * omitted on an envelope code, defaults to LOAN_AMOUNT_TOO_SMALL.
 *
 * @deprecated ADR-0038. Carries the legacy DEFECT this audit corrects:
 * `brand_mismatch:*` → GEOGRAPHY ("we do not grant credit in this vertical").
 * The audited engine treats brand mismatch as a `no_offer` SUPPRESSION
 * (ADR-0029) — a lender that doesn't serve a vertical is a routing fact, never
 * an adverse action about the consumer. The audited mapping lives in
 * `services/orchestration/.../knockouts.ts` (`KNOCKOUT_META`). This mapper is
 * reachable only via the deprecated `evaluateDecision` rollback/shadow path.
 */
export function internalReasonToRegB(
  code: string,
  requestedAmountCents?: number,
): { regBReasonCode: RegBReasonCode; principalReasonText: string } {
  if (code.startsWith('brand_mismatch:')) {
    return {
      regBReasonCode: 'GEOGRAPHY',
      // Tailored variant of GEOGRAPHY for vertical-locked lenders.
      // CFPB allows the principal reason to be reworded so long as it
      // reflects the same factor (1002.9(b)(2)).
      principalReasonText: 'We do not extend credit in this vertical at this time',
    };
  }
  if (code.startsWith('tier_mismatch:')) {
    return {
      regBReasonCode: 'CREDIT_PROFILE_NEGATIVE',
      principalReasonText: REG_B_PRINCIPAL_TEXT.CREDIT_PROFILE_NEGATIVE,
    };
  }
  if (code.startsWith('amount_outside_envelope:')) {
    // Code shape: `amount_outside_envelope:<min>-<max>` in cents.
    const bounds = code.slice('amount_outside_envelope:'.length).split('-');
    const min = Number(bounds[0]);
    const max = Number(bounds[1]);
    if (
      requestedAmountCents != null &&
      Number.isFinite(min) &&
      Number.isFinite(max) &&
      requestedAmountCents > max
    ) {
      return {
        regBReasonCode: 'LOAN_AMOUNT_TOO_LARGE',
        principalReasonText: REG_B_PRINCIPAL_TEXT.LOAN_AMOUNT_TOO_LARGE,
      };
    }
    return {
      regBReasonCode: 'LOAN_AMOUNT_TOO_SMALL',
      principalReasonText: REG_B_PRINCIPAL_TEXT.LOAN_AMOUNT_TOO_SMALL,
    };
  }
  // TODO add an explicit mapping when a new internal reason code is
  // introduced; the default lands on a generic Reg B code that's safe
  // to send but is less precise than it should be.
  return {
    regBReasonCode: 'CREDIT_PROFILE_NEGATIVE',
    principalReasonText: REG_B_PRINCIPAL_TEXT.CREDIT_PROFILE_NEGATIVE,
  };
}

/* ---------- metrics (in-memory; surfaced via getMetricsSnapshot) ---------- */

interface MetricsCounters {
  /** DB transaction failures that landed in the DLQ. P0-1: bumped ONLY on
   * a genuine persist failure (a DB write was attempted and threw), never
   * on the thin-file fail-CLOSED short-circuit where no DB write is tried. */
  decisionPersistDlq: number;
  /** P0-1: Trutopia down AND profile too thin to score internally — the
   * fail-CLOSED short-circuit. No DB persist is attempted on this path, so
   * it gets its own counter instead of inflating `decisionPersistDlq` (which
   * fronts the runbook's persistence-outage alert). */
  trutopiaNoFallback: number;
  /** Trutopia fetch timeouts (AbortError) that triggered fallback. */
  trutopiaTimeout: number;
  /** Trutopia non-timeout failures (network / non-2xx). */
  trutopiaFailure: number;
}

const metrics: MetricsCounters = {
  decisionPersistDlq: 0,
  trutopiaNoFallback: 0,
  trutopiaTimeout: 0,
  trutopiaFailure: 0,
};

/** Snapshot of the in-memory metric counters. Cleared on process restart. */
export function getMetricsSnapshot(): Readonly<MetricsCounters> {
  return { ...metrics };
}

/** Test-only: reset counters between specs. */
export function _resetMetricsForTest(): void {
  metrics.decisionPersistDlq = 0;
  metrics.trutopiaNoFallback = 0;
  metrics.trutopiaTimeout = 0;
  metrics.trutopiaFailure = 0;
}

/* ---------- scorer (internal engine) ---------- */

const TIER_BASE_SCORE: Record<PrequalInputs['tier'], number> = {
  A: 88,
  B: 72,
  C: 56,
  D: 38,
};

const APR_BY_TIER_BPS: Record<PrequalInputs['tier'], number> = {
  A: 999,
  B: 1499,
  C: 2199,
  D: 2999,
};

/** Build an excluded `RankedLender` row from an internal reason code,
 * filling the Reg B fields by way of the mapper. Centralises the
 * Reg B-population invariant: no excluded row leaves this module
 * without `regBReasonCode` populated (Task #47). */
function excludedLender(
  lender: (typeof SAMPLE_LENDERS)[number],
  reasonCode: string,
  requestedAmountCents: number,
): ExcludedLender {
  const regB = internalReasonToRegB(reasonCode, requestedAmountCents);
  return {
    included: false,
    lenderId: lender.id,
    displayName: lender.display_name,
    reasonCode,
    regBReasonCode: regB.regBReasonCode,
    principalReasonText: regB.principalReasonText,
  };
}

/** Heuristic eligibility check + propensity score for one lender. */
function scoreLender(lender: (typeof SAMPLE_LENDERS)[number], inputs: PrequalInputs): RankedLender {
  // Hard rule: brand allowlist.
  if (!lender.brands.includes(inputs.brand)) {
    return excludedLender(lender, `brand_mismatch:${inputs.brand}`, inputs.amountCents);
  }

  // Hard rule: tier match. Map our A/B/C/D to the lender's serves_tiers.
  const tierMap: Record<PrequalInputs['tier'], LenderTier> = {
    A: 'prime_plus',
    B: 'prime',
    C: 'near_prime',
    D: 'sub_prime',
  };
  const requiredTier = tierMap[inputs.tier];
  if (!lender.serves_tiers.includes(requiredTier)) {
    return excludedLender(lender, `tier_mismatch:${inputs.tier}`, inputs.amountCents);
  }

  // Hard rule: amount envelope.
  if (
    inputs.amountCents < lender.min_amount_cents ||
    inputs.amountCents > lender.max_amount_cents
  ) {
    return excludedLender(
      lender,
      `amount_outside_envelope:${lender.min_amount_cents}-${lender.max_amount_cents}`,
      inputs.amountCents,
    );
  }

  // Propensity scoring: start from tier base, apply heuristic adjustments.
  let score = TIER_BASE_SCORE[inputs.tier];

  // DTI penalty: > 0.43 starts to hurt.
  if (inputs.dti != null) {
    if (inputs.dti > 0.5) score -= 15;
    else if (inputs.dti > 0.43) score -= 7;
    else if (inputs.dti < 0.3) score += 4;
  }

  // Open tradelines: 4–10 ideal range.
  if (inputs.openTradelines != null) {
    if (inputs.openTradelines === 0) score -= 12;
    else if (inputs.openTradelines >= 4 && inputs.openTradelines <= 10) score += 3;
    else if (inputs.openTradelines > 15) score -= 4;
  }

  // FICO band fine adjustment.
  if (inputs.ficoBand != null) {
    if (inputs.ficoBand >= 760) score += 5;
    else if (inputs.ficoBand >= 700) score += 2;
    else if (inputs.ficoBand < 620) score -= 8;
  }

  // Clamp to 0..100.
  score = Math.max(0, Math.min(100, score));

  return {
    included: true,
    lenderId: lender.id,
    displayName: lender.display_name,
    propensityScore: Math.round(score),
    rank: 0, // assigned after sorting
    estimatedAprBps: APR_BY_TIER_BPS[inputs.tier],
    estimatedMaxCents: Math.min(inputs.amountCents, lender.max_amount_cents),
  };
}

/** Run the internal engine against the full SAMPLE_LENDERS catalogue. */
function runInternalEngine(inputs: PrequalInputs): RankedLender[] {
  const scored = SAMPLE_LENDERS.map((l) => scoreLender(l, inputs));
  // Sort: included first by descending propensity, then excluded by alpha.
  // The `.filter((s): s is IncludedLender => s.included)` predicate
  // narrows the array element type so the subsequent `propensityScore`
  // read is type-safe — under the old wide shape it was a runtime check.
  const included: IncludedLender[] = scored
    .filter((s): s is IncludedLender => s.included)
    .sort((a, b) => b.propensityScore - a.propensityScore)
    .map((s, idx) => ({ ...s, rank: idx + 1 }));
  const excluded: ExcludedLender[] = scored.filter((s): s is ExcludedLender => !s.included);
  return [...included, ...excluded];
}

/* ---------- public API ---------- */

export interface EvaluateOpts {
  applicationId: string;
  prequal: PrequalInputs;
  /** Force a specific engine. Defaults to env-driven selection. */
  engine?: 'trutopia' | 'internal' | 'fallback';
  /** Persist the decision to the `decisions` table. Defaults to true
   * when `hasDb()` is true. */
  persist?: boolean;
}

function selectEngine(opts: EvaluateOpts): 'trutopia' | 'internal' | 'fallback' {
  if (opts.engine) return opts.engine;
  if (process.env.TRUTOPIA_ENGINE_URL && process.env.TRUTOPIA_ENGINE_KEY) return 'trutopia';
  return 'internal';
}

/** Trutopia fetch timeout. Consumer-facing apply flow blocks on this
 * call, so an 800ms ceiling keeps the worst-case under the 1s budget
 * before the user perceives a hang. Trutopia's published p99 is 612ms. */
const TRUTOPIA_TIMEOUT_MS = 800;

/**
 * Heuristic for "consumer wholly unknown" — used by the fail-CLOSED
 * branch when Trutopia is unreachable. If the prequal profile carries
 * no FICO band, no DTI, AND no tradeline count, the internal rule-based
 * scorer's output is little more than a coin flip dressed up as a
 * propensity score. Returning it as an offer-ranking decision would
 * mislead the consumer; better to mark the application as
 * `failed_decisioning` and route it to an operator queue.
 *
 * Exported so the orchestrator and tests can call it directly.
 */
export function isProfileTooThinForInternalScorer(p: PrequalInputs): boolean {
  return p.ficoBand == null && p.dti == null && p.openTradelines == null;
}

/**
 * @deprecated ELEVATION-AUDIT P1-1 / ADR-0038. This is the LEGACY, un-audited
 * scorer (`scoreLender` + the band-based propensity + the brand→GEOGRAPHY
 * `internalReasonToRegB` mapping). Live embed traffic has been cut over to the
 * AUDITED engine via `lib/embed/decision-engine-adapter.ts#runEmbedDecision`.
 * This function is retained ONLY as (a) the `EMBED_DECISION_ENGINE=legacy`
 * rollback path and (b) the baseline the decision-engine shadow comparator
 * diffs (`lib/decision-engine-shadow.ts`). Do NOT wire new traffic to it; the
 * end-state is the persisting `/v1/decide` engine (one engine, one basis
 * writer) once the embed stage gains a real consented soft pull.
 */
export async function evaluateDecision(opts: EvaluateOpts): Promise<DecisionResult> {
  return withSpan(
    'decision.evaluate',
    {
      'business.application_id': opts.applicationId,
      'business.engine': selectEngine(opts),
    },
    () => evaluateDecisionInner(opts),
  );
}

async function evaluateDecisionInner(opts: EvaluateOpts): Promise<DecisionResult> {
  const t0 = Date.now();
  // `let` (Task #44b) so the catch block can reassign on fallback.
  let engine: 'trutopia' | 'internal' | 'fallback' = selectEngine(opts);
  let engineVersion = engine === 'trutopia' ? 'trutopia_cloud_v1' : 'internal_v1';
  let engineFallback = false;

  // Task #44b (fail-CLOSED rewrite): the catch block no longer
  // unconditionally falls back to the internal scorer. If Trutopia
  // fails AND the consumer profile is too thin to score, we short-
  // circuit to the failed_persisted_to_dlq branch — the orchestrator
  // moves the application to `failed_decisioning` and the consumer
  // never sees a synthetic decline or a synthetic approve.
  let rankedLenders: RankedLender[] = [];
  let trutopiaFailed = false;
  let trutopiaFailureDetail: string | null = null;

  if (engine === 'trutopia') {
    try {
      const res = await fetch(`${process.env.TRUTOPIA_ENGINE_URL}/v1/decide`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${process.env.TRUTOPIA_ENGINE_KEY}`,
        },
        body: JSON.stringify({ applicationId: opts.applicationId, ...opts.prequal }),
        // Task #49 — bound the upstream call. AbortSignal.timeout
        // surfaces as an AbortError, which we classify separately
        // from network failures below.
        signal: AbortSignal.timeout(TRUTOPIA_TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`Trutopia engine ${res.status}`);
      const body = (await res.json()) as { rankedLenders: RankedLender[] };
      rankedLenders = body.rankedLenders;
    } catch (err) {
      trutopiaFailed = true;
      // Task #49 — distinguish timeouts from other failures for the
      // monitoring dashboard. An AbortError is a SLA-breach signal;
      // other errors are typically network/5xx noise.
      const isTimeout =
        err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError');
      if (isTimeout) {
        metrics.trutopiaTimeout += 1;
        trutopiaFailureDetail = 'upstream_timeout';
        safeLog.warn({
          event: 'trutopia.timeout',
          applicationId: opts.applicationId,
          timeoutMs: TRUTOPIA_TIMEOUT_MS,
        });
      } else {
        metrics.trutopiaFailure += 1;
        trutopiaFailureDetail = 'upstream_unavailable';
        safeLog.warn({
          event: 'trutopia.failure',
          applicationId: opts.applicationId,
          error: err instanceof Error ? err.message : String(err),
        });
      }

      if (isProfileTooThinForInternalScorer(opts.prequal)) {
        // Fail-CLOSED: no meaningful internal-scorer result is
        // possible. Skip the offer-ranking fallback entirely.
        return await failClosed({
          opts,
          t0,
          decisionId: randomUUID(),
          detail: 'thin_file_no_fallback',
          underlyingDetail: trutopiaFailureDetail,
          applicationStatus: 'failed_decisioning',
        });
      }

      // Profile is rich enough that the internal rule-based scorer
      // produces a defensible offer-ranking. This is the legacy
      // `engineFallback=true` path, now explicitly labelled
      // decisionMode='fallback_internal'.
      engine = 'internal';
      engineVersion = 'internal_v1_fallback_from_trutopia';
      engineFallback = true;
      rankedLenders = runInternalEngine(opts.prequal);
    }
  } else {
    rankedLenders = runInternalEngine(opts.prequal);
  }

  // Narrowing predicates so the union arms are statically known —
  // reading `propensityScore` off `included[0]` is now type-safe.
  const included = rankedLenders.filter((r): r is IncludedLender => r.included);
  const excluded = rankedLenders.filter((r): r is ExcludedLender => !r.included);
  const topScore = included.length > 0 && included[0] ? included[0].propensityScore : null;
  const latencyMs = Date.now() - t0;

  const shouldPersist = opts.persist ?? hasDb();
  // Pre-allocate a UUID so the DLQ entry and the eventual DB row share
  // the same id — operators can reconcile on replay. Widened to `string`
  // so the DB-returned id (also a UUID, but typed as plain text by
  // Drizzle) can be reassigned without a template-literal mismatch.
  let decisionId: string = randomUUID();

  // Default to the fallback-internal decisionMode when Trutopia failed
  // but we still computed a ranked list; default to normal otherwise.
  // The persist branch may override to 'failed_persisted_to_dlq'.
  let decisionMode: DecisionMode = trutopiaFailed ? 'fallback_internal' : 'normal';
  let persistFailed = false;

  if (shouldPersist) {
    try {
      const db = getDb();
      // Task #44a — atomic write of decision + audit event. If either
      // insert fails, both roll back and we land in the DLQ branch.
      const insertedId = await db.transaction(async (tx) => {
        const [row] = await tx
          .insert(schema.decisions)
          .values({
            applicationId: opts.applicationId,
            engine,
            engineVersion,
            engineFallback,
            // P0-2 (PII at rest, GLBA/FCRA): `decisions.inputs_json` is a
            // PLAINTEXT text column. The legacy engine used to serialize the
            // consumer prequal (ficoBand / dti / openTradelines /
            // annualIncomeCents / state) into it — unencrypted consumer
            // financial data at rest. The audited writer (persistence.ts)
            // keeps the prequal echo ONLY as ciphertext in the encrypted
            // §615(a) basis; apps/ cannot import that cipher, so the legacy
            // row no longer stores the prequal at all. It is recoverable
            // from the encrypted basis keyed by applicationId. Nothing in
            // the portal reads inputs_json (verified), and replay re-renders
            // from ranked_lenders_json, so dropping the plaintext is safe.
            inputsJson: null,
            rankedLendersJson: JSON.stringify(rankedLenders),
            eligibleLenderCount: included.length,
            excludedLenderCount: excluded.length,
            topPropensityScore: topScore,
            latencyMs,
          })
          .returning({ id: schema.decisions.id });
        if (!row) throw new Error('decisions insert returned no row');

        await tx.insert(schema.applicationEvents).values({
          applicationId: opts.applicationId,
          type: 'lender_quoted',
          payload: JSON.stringify({
            decisionId: row.id,
            engine,
            engineFallback,
            decisionMode,
            eligibleCount: included.length,
            topPropensityScore: topScore,
          }),
          actor: 'decision_engine',
        });
        return row.id;
      });
      decisionId = insertedId;
    } catch (err) {
      // Task #44a — DO NOT swallow. A regulator replay must be able to
      // reconstruct every decision; if Postgres is down the payload
      // goes to a file-backed DLQ so an operator can replay on recovery.
      persistFailed = true;
      decisionMode = 'failed_persisted_to_dlq';
      metrics.decisionPersistDlq += 1;
      const errMessage = err instanceof Error ? err.message : String(err);
      const errName = err instanceof Error ? err.name : 'UnknownError';

      safeLog.error({
        event: 'decision.persist.dlq',
        decisionId,
        applicationId: opts.applicationId,
        engine,
        engineFallback,
        decisionMode,
        error: errMessage,
        errorName: errName,
      });

      try {
        // P0-2 (PII at rest, GLBA/FCRA): the file-backed DLQ is an
        // UNENCRYPTED recovery artifact written when Postgres is down. It
        // MUST NOT carry consumer prequal PII (ficoBand / dti /
        // openTradelines / annualIncomeCents / state) or the ranked
        // lender list (which echoes the requested amount). We write only
        // the applicationId + non-PII routing metadata; on Postgres
        // recovery the replay worker re-fetches the prequal from the
        // encrypted basis keyed by applicationId and re-runs persistence.
        // The audited engine's persistence.ts encrypts-before-write for
        // the same reason; apps/ cannot import that cipher, so here we
        // keep plaintext consumer financial data off disk entirely.
        writeDlqMetadata({
          decisionId,
          applicationId: opts.applicationId,
          engine,
          engineVersion,
          engineFallback,
          decisionMode,
          eligibleLenderCount: included.length,
          excludedLenderCount: excluded.length,
          topPropensityScore: topScore,
          latencyMs,
          error: { name: errName, message: errMessage },
        });
      } catch (dlqErr) {
        // DLQ write itself failed — disk full, perms, etc. Log loudly;
        // there is no further fallback. The structured log line is the
        // last-resort audit trail.
        safeLog.error({
          event: 'decision.persist.dlq.write_failed',
          decisionId,
          applicationId: opts.applicationId,
          error: dlqErr instanceof Error ? dlqErr.message : String(dlqErr),
        });
      }

      // Mark the parent application as failed_persisted_to_dlq so the
      // operator queue surfaces it. Best-effort: the same DB outage that
      // triggered the persist failure may take this write down too;
      // when it does, the DLQ file still carries the applicationId so
      // the replay worker can drive the status transition on recovery.
      await tryMarkApplicationStatus(
        opts.applicationId,
        'failed_persisted_to_dlq',
        'persist_failed',
      );
    }
  }

  // Platform-wide decision counter for /admin/observability. Bumped on
  // every completed evaluation regardless of engine — the dashboard's
  // "decisions computed" tile counts work done, not engine selection.
  incrementMetric('decisions.computed');
  // decision.mode.* — per-mode breakdown for the new fail-closed
  // contract. The orchestrator branches on the same field.
  incrementMetric(`decision.mode.${decisionMode}` as const);

  const base: DecisionResultBase = {
    decisionId,
    engine,
    engineVersion,
    engineFallback,
    latencyMs,
  };
  // Build the right arm of the DecisionResult union so the type
  // discriminant matches the runtime state. Each arm's invariants
  // (e.g. `detail: string` on the failed arm, `engineFallback: true`
  // on the fallback arm) are enforced by the type system.
  if (persistFailed) {
    const failed: FailedDecisionResult = {
      ...base,
      decisionMode: 'failed_persisted_to_dlq',
      status: 'failed',
      detail: 'persist_failed',
      rankedLenders,
      eligibleCount: included.length,
      excludedCount: excluded.length,
      topPropensityScore: topScore,
    };
    return failed;
  }
  if (trutopiaFailed) {
    const fallback: FallbackDecisionResult = {
      ...base,
      engineFallback: true,
      decisionMode: 'fallback_internal',
      status: 'ok',
      detail: null,
      rankedLenders,
      eligibleCount: included.length,
      excludedCount: excluded.length,
      topPropensityScore: topScore,
    };
    return fallback;
  }
  const normal: NormalDecisionResult = {
    ...base,
    decisionMode: 'normal',
    status: 'ok',
    detail: null,
    rankedLenders,
    eligibleCount: included.length,
    excludedCount: excluded.length,
    topPropensityScore: topScore,
  };
  return normal;
}

/* ---------- DLQ writer (PII-safe) ---------- */

/**
 * P0-2 (PII at rest, GLBA/FCRA) — banned-key guard for the file-backed DLQ.
 *
 * The DLQ file is an UNENCRYPTED on-disk recovery artifact. Mirrors the
 * audited engine's `assertAuditSafe` (services/.../persistence.ts) and the
 * SEC-040 banned-key idiom: any consumer-financial / identity field name at
 * any depth is a programmer error here, because the only PII-safe DLQ payload
 * is ids + non-PII routing metadata. The replay worker re-fetches the prequal
 * from the encrypted basis on Postgres recovery.
 *
 * Keys are matched as WHOLE field names (anchored). The banned set is the
 * consumer prequal's classified fields (the PII the audit names) plus any
 * container that would carry them (`prequal`, `inputsJson`) and the obvious
 * direct-identity keys. It is deliberately scoped to the prequal shape so a
 * diagnostic envelope key like `error.name`/`error.message` is not a false
 * positive — the prequal has no name/address/phone/email/ssn/dob field, so
 * those identity keys are caught by the `prequal`/`inputsJson` container guard
 * even though they aren't enumerated individually here.
 */
const BANNED_DLQ_KEY = new RegExp(
  '^(?:' +
    [
      'ficoBand',
      'dti',
      'openTradelines',
      'annualIncome\\w*',
      'income\\w*',
      'state',
      'ssn',
      'prequal',
      'inputsJson',
    ].join('|') +
    ')$',
  'i',
);

export function assertDlqPiiSafe(payload: unknown, path = ''): void {
  if (payload === null || typeof payload !== 'object') return;
  if (Array.isArray(payload)) {
    payload.forEach((v, i) => assertDlqPiiSafe(v, `${path}[${i}]`));
    return;
  }
  for (const [key, value] of Object.entries(payload as Record<string, unknown>)) {
    if (BANNED_DLQ_KEY.test(key)) {
      throw new Error(
        `dlq_forbidden_pii_field: '${path ? `${path}.${key}` : key}' is consumer PII and must not be written to the unencrypted DLQ; reference the application by id and re-fetch from the encrypted basis on recovery`,
      );
    }
    assertDlqPiiSafe(value, path ? `${path}.${key}` : key);
  }
}

/**
 * Write a PII-safe DLQ recovery record to `${cwd}/dlq/decisions/<id>.json`.
 *
 * P0-2: NEVER serializes consumer prequal PII or the ranked-lender list
 * (which echoes the requested amount). The record carries only the
 * applicationId + non-PII routing/diagnostic metadata; the `assertDlqPiiSafe`
 * guard fails loudly if a future caller tries to add a PII field. On Postgres
 * recovery the replay worker re-fetches the prequal from the encrypted basis
 * keyed by applicationId and re-runs persistence.
 *
 * `decisionId` keys the filename; a `timestamp` is stamped here so callers
 * don't have to.
 */
function writeDlqMetadata(
  record: { decisionId: string; applicationId: string } & Record<string, unknown>,
): void {
  const payload = { ...record, timestamp: new Date().toISOString() };
  assertDlqPiiSafe(payload);
  const dlqDir = join(process.cwd(), 'dlq', 'decisions');
  mkdirSync(dlqDir, { recursive: true });
  const dlqPath = join(dlqDir, `${record.decisionId}.json`);
  writeFileSync(dlqPath, JSON.stringify(payload, null, 2));
}

/* ---------- fail-CLOSED helpers ---------- */

/**
 * Return the failed_persisted_to_dlq result for the "Trutopia down +
 * profile too thin to score internally" branch. Writes the DLQ entry
 * and marks the application status `failed_decisioning`, then returns
 * a DecisionResult that tells the orchestrator NOT to proceed to
 * offers. No synthetic decline, no synthetic approve.
 */
async function failClosed(input: {
  opts: EvaluateOpts;
  t0: number;
  decisionId: string;
  detail: string;
  underlyingDetail: string | null;
  applicationStatus: 'failed_decisioning' | 'failed_persisted_to_dlq';
}): Promise<FailedDecisionResult> {
  const { opts, t0, decisionId, detail, underlyingDetail, applicationStatus } = input;
  const latencyMs = Date.now() - t0;

  // P0-1 (metric integrity): this is the Trutopia-down + thin-file branch.
  // NO DB persist is attempted here, so bumping `decisionPersistDlq` (which
  // backs the persistence-outage runbook alert) would page on-call for a
  // non-event. Use the distinct `trutopiaNoFallback` counter instead.
  metrics.trutopiaNoFallback += 1;
  safeLog.error({
    event: 'decision.fail_closed',
    decisionId,
    applicationId: opts.applicationId,
    detail,
    underlyingDetail,
    applicationStatus,
  });

  try {
    // P0-2 (PII at rest, GLBA/FCRA): same posture as the persist-failure
    // path — no plaintext consumer financial data (prequal) on disk. This
    // is the thin-file fail-CLOSED branch, so there is no ranked list to
    // retain anyway; we write only the applicationId + non-PII metadata so
    // the replay worker can drive the status transition on recovery.
    writeDlqMetadata({
      decisionId,
      applicationId: opts.applicationId,
      engine: 'trutopia',
      engineVersion: 'trutopia_cloud_v1',
      engineFallback: false,
      decisionMode: 'failed_persisted_to_dlq',
      status: 'failed',
      detail,
      underlyingDetail,
      applicationStatus,
      eligibleLenderCount: 0,
      excludedLenderCount: 0,
      topPropensityScore: null,
      latencyMs,
    });
  } catch (dlqErr) {
    safeLog.error({
      event: 'decision.fail_closed.dlq_write_failed',
      decisionId,
      applicationId: opts.applicationId,
      error: dlqErr instanceof Error ? dlqErr.message : String(dlqErr),
    });
  }

  await tryMarkApplicationStatus(opts.applicationId, applicationStatus, detail);

  incrementMetric('decisions.computed');
  incrementMetric('decision.mode.failed_persisted_to_dlq');

  const result: FailedDecisionResult = {
    decisionId,
    engine: 'trutopia',
    engineVersion: 'trutopia_cloud_v1',
    engineFallback: false,
    decisionMode: 'failed_persisted_to_dlq',
    status: 'failed',
    detail,
    rankedLenders: [],
    eligibleCount: 0,
    excludedCount: 0,
    topPropensityScore: null,
    latencyMs,
  };
  return result;
}

/**
 * Best-effort UPDATE of `applications.status`. Swallows errors — the
 * caller has already routed the payload to the DLQ, which carries the
 * applicationId so a replay worker can complete the status transition
 * on Postgres recovery.
 */
async function tryMarkApplicationStatus(
  applicationId: string,
  status: 'failed_decisioning' | 'failed_persisted_to_dlq',
  reason: string,
): Promise<void> {
  if (!hasDb()) return;
  try {
    const db = getDb();
    await db.transaction(async (tx) => {
      await tx
        .update(schema.applications)
        .set({ status })
        .where(eq(schema.applications.id, applicationId));
      await tx.insert(schema.applicationEvents).values({
        applicationId,
        type: 'status_changed',
        toStatus: status,
        payload: JSON.stringify({ reason, source: 'decision_engine.fail_closed' }),
        actor: 'decision_engine',
      });
    });
  } catch (err) {
    safeLog.error({
      event: 'decision.fail_closed.status_update_failed',
      applicationId,
      status,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}
