/**
 * Decision-engine SHADOW caller (P0 #6, DECISION-ENGINE-GAP-AUDIT §5.6).
 *
 * Production decisioning still runs the OLD `evaluateDecision`
 * (`lib/decision-engine.ts`). The NEW catalog-only engine lives in
 * `services/orchestration` and is exposed only as the JWT-guarded HTTP
 * endpoint `POST /v1/decide` on apps/api. This module wires a SHADOW run
 * of the new engine alongside the live prequal path so we can validate
 * the two agree BEFORE any human-approved cutover.
 *
 * Hard invariants (RAILS — non-negotiable):
 *   1. DEFAULT OFF. `isShadowEnabled()` reads `DECISION_ENGINE_SHADOW_ENABLED`
 *      and returns false unless explicitly set truthy. Flag OFF ⇒ this
 *      module is never reached and served behaviour is byte-identical.
 *   2. SHADOW NEVER SERVES. The caller still serves the OLD result. This
 *      function returns the comparison for recording only; it never
 *      influences the consumer-facing response.
 *   3. NON-BLOCKING + FAIL-OPEN. Any error inside the shadow run is
 *      swallowed and recorded — a shadow failure must never degrade the
 *      live prequal. The consumer flow is independent of this code path.
 *   4. NO NEW PII PERSISTENCE. The shadow run does not persist consumer
 *      PII from here. Only non-PII set-math (lender ids, Reg B reason
 *      codes) is recorded. The new engine's own durable basis (encrypted,
 *      AAD-bound) is written by apps/api when/if the real binding lands —
 *      it is NOT triggered by this shadow seam.
 *
 * Why a PORT, not a direct call: services cannot be imported into apps/
 * (see services/orchestration/.../wire.ts:13), and the persisting,
 * JWT-guarded `/v1/decide` endpoint cannot be invoked from here without
 * minting an internal service token and opening a second PII-persistence
 * path — both control changes that require explicit human approval. So
 * the new engine is reached through an injectable `ShadowDecisionEngine`
 * port. The production default is `notConfiguredShadowEngine`, which
 * records `shadow_skipped` rather than guessing that integration. The
 * real HTTP/JWT binding is the documented, human-approved next step.
 */

import type {
  RankedLender,
  IncludedLender,
  ExcludedLender,
  PrequalInputs,
} from './decision-engine';
import { safeLog } from './safe-log';

/**
 * Default-OFF feature flag. Truthy only for `1|true|yes|on` (case-
 * insensitive); anything else — including unset — is OFF. Mirrors the
 * insecure-flag parsing idiom in `lib/env.ts`.
 */
export function isShadowEnabled(): boolean {
  const v = process.env.DECISION_ENGINE_SHADOW_ENABLED;
  return v != null && /^(1|true|yes|on)$/i.test(v);
}

/**
 * The new engine's wire response, mirrored here because services/ cannot
 * be imported into apps/. Field names + JSON shapes are the canonical
 * `DecideResponse` (services/orchestration/.../wire.ts) — they MUST stay
 * byte-identical so a future swap to the real HTTP binding is a drop-in.
 */
export interface ShadowDecideResponse {
  rankedLenders: RankedLender[];
}

/**
 * Port to the new engine. A binding either resolves a decision or signals
 * it is not configured (so the caller records `shadow_skipped` instead of
 * fabricating a comparison). Implementations MUST NOT throw for the
 * not-configured case — they return `{ configured: false }`.
 */
export interface ShadowDecisionEngine {
  decide(input: {
    applicationId: string;
    prequal: PrequalInputs;
  }): Promise<
    { configured: true; response: ShadowDecideResponse } | { configured: false; reason: string }
  >;
}

/**
 * Production default binding: NOT configured. Records `shadow_skipped`
 * rather than guessing the JWT-guarded, PII-persisting `/v1/decide`
 * integration (a control change requiring human approval). Replace this
 * with the real HTTP binding in the human-approved cutover step.
 */
export const notConfiguredShadowEngine: ShadowDecisionEngine = {
  async decide() {
    return { configured: false, reason: 'shadow_engine_not_configured' };
  },
};

/** The legacy decision, normalised to the facts the comparator diffs. */
export interface LegacyDecisionView {
  /** Lender ids the legacy engine offered (compared as a set; order irrelevant). */
  includedLenderIds: readonly string[];
  /** Reg B reason codes the legacy engine surfaced across excluded lenders. */
  reasonCodes: readonly string[];
}

/** The consumer-visible diff between the legacy and shadow decisions. */
export interface ShadowComparison {
  /** True iff included sets agree (modulo suppressions) and reasons agree. */
  matches: boolean;
  /** Legacy offered, shadow did not — after removing known suppressions. */
  missingFromEngine: string[];
  /** Shadow offered, legacy did not. */
  extraInEngine: string[];
  /** Reg B reason codes on exactly one side. */
  reasonCodeDivergence: string[];
  /** Suppressed lenders deliberately excluded from the diff (brand / MLA). */
  suppressed: string[];
}

/**
 * Adapt the legacy `RankedLender[]` (from `evaluateDecision`) into the
 * normalised view the comparator diffs — consumer-visible facts only.
 */
export function toLegacyView(rankedLenders: readonly RankedLender[]): LegacyDecisionView {
  const includedLenderIds = rankedLenders
    .filter((r): r is IncludedLender => r.included)
    .map((r) => r.lenderId);
  const reasonCodes = [
    ...new Set(
      rankedLenders.filter((r): r is ExcludedLender => !r.included).map((r) => r.regBReasonCode),
    ),
  ];
  return { includedLenderIds, reasonCodes };
}

/**
 * Diff the shadow engine's response against the legacy view — a faithful
 * portal-local mirror of services/orchestration/.../shadow-comparator.ts
 * (set math over consumer-visible facts only, never propensity/rank,
 * which are expected to differ). `suppressedLenderIds` are lenders the
 * new policy intentionally drops (brand-mismatch / MLA cap, ADR-0029);
 * they are removed from the legacy side so a deliberate suppression never
 * masquerades as a missing offer.
 */
export function compareToLegacy(args: {
  legacy: LegacyDecisionView;
  engine: ShadowDecideResponse;
  suppressedLenderIds?: readonly string[];
}): ShadowComparison {
  const suppressed = new Set(args.suppressedLenderIds ?? []);

  const legacyIncluded = new Set(args.legacy.includedLenderIds);
  for (const id of suppressed) legacyIncluded.delete(id);

  const engineIncluded = new Set(
    args.engine.rankedLenders.filter((l): l is IncludedLender => l.included).map((l) => l.lenderId),
  );

  const engineReasonCodes = new Set(
    args.engine.rankedLenders
      .filter((l): l is ExcludedLender => !l.included)
      .map((l) => l.regBReasonCode),
  );

  const missingFromEngine = difference(legacyIncluded, engineIncluded);
  const extraInEngine = difference(engineIncluded, legacyIncluded);
  const reasonCodeDivergence = symmetricDifference(
    new Set(args.legacy.reasonCodes),
    engineReasonCodes,
  );

  return {
    matches:
      missingFromEngine.length === 0 &&
      extraInEngine.length === 0 &&
      reasonCodeDivergence.length === 0,
    missingFromEngine,
    extraInEngine,
    reasonCodeDivergence,
    suppressed: [...suppressed].sort(),
  };
}

/** Sorted a \ b — deterministic for a stable diff. */
function difference(a: ReadonlySet<string>, b: ReadonlySet<string>): string[] {
  return [...a].filter((x) => !b.has(x)).sort();
}

/** Sorted symmetric difference — elements in exactly one set. */
function symmetricDifference(a: ReadonlySet<string>, b: ReadonlySet<string>): string[] {
  const out: string[] = [];
  for (const x of a) if (!b.has(x)) out.push(x);
  for (const x of b) if (!a.has(x)) out.push(x);
  return out.sort();
}

/**
 * Run the new engine in SHADOW mode alongside the live prequal and record
 * the comparison. The caller has ALREADY computed + served the legacy
 * decision; this function neither serves nor blocks.
 *
 * @returns the recorded comparison, or null when the shadow did not run
 *   (engine not configured, or an internal shadow error). The return
 *   value is for the caller's tests/observability only — it MUST NOT
 *   influence the served response.
 */
export async function runShadowComparison(args: {
  applicationId: string;
  prequal: PrequalInputs;
  legacy: LegacyDecisionView;
  /** Lenders the new policy intentionally suppresses (brand / MLA). */
  suppressedLenderIds?: readonly string[];
  engine: ShadowDecisionEngine;
}): Promise<ShadowComparison | null> {
  try {
    const result = await args.engine.decide({
      applicationId: args.applicationId,
      prequal: args.prequal,
    });

    if (!result.configured) {
      // No fabricated comparison — record the skip so flag-ON-but-
      // unbound is observable rather than silently passing.
      safeLog.info({
        event: 'decision_engine.shadow.skipped',
        applicationId: args.applicationId,
        reason: result.reason,
      });
      return null;
    }

    const comparison = compareToLegacy({
      legacy: args.legacy,
      engine: result.response,
      suppressedLenderIds: args.suppressedLenderIds,
    });

    // Recorded as the validation artifact. Only non-PII set-math is
    // logged (lender ids + Reg B reason codes); no consumer financials.
    // A mismatch is a pre-cutover regression signal — surfaced loudly.
    const payload = {
      event: 'decision_engine.shadow.compared',
      applicationId: args.applicationId,
      matches: comparison.matches,
      missingFromEngine: comparison.missingFromEngine,
      extraInEngine: comparison.extraInEngine,
      reasonCodeDivergence: comparison.reasonCodeDivergence,
      suppressed: comparison.suppressed,
    };
    if (comparison.matches) {
      safeLog.info(payload);
    } else {
      safeLog.warn({
        ...payload,
        severity: 'warning',
        alert: true,
        control: 'decision-engine-cutover',
      });
    }

    return comparison;
  } catch (err) {
    // FAIL-OPEN: a shadow error must never degrade the live prequal.
    safeLog.error({
      event: 'decision_engine.shadow.error',
      applicationId: args.applicationId,
      msg: err instanceof Error ? err.message : 'unknown',
    });
    return null;
  }
}
