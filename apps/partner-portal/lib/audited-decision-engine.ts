/**
 * Audited decision-engine PORT for the persisting consumer route
 * (`POST /api/v1/decision-engine`). ADR-0048.
 *
 * Background
 * ----------
 * ADR-0038 cut the EMBED surface onto the audited engine via a pure, no-persist
 * portal-local mirror, and DEFERRED the persisting consumer route — the one that
 * carries REAL tier/state/income AND writes a durable `decisions`/§615(a) basis
 * row. That route is this module's caller. Unlike the embed, the correct cutover
 * target here is the PERSISTING `POST /v1/decide` controller
 * (services/orchestration), because this route's audit contract depends on the
 * AUDITED writer producing the durable decision + basis (ADR-0033) — not a pure
 * mirror that persists nothing.
 *
 * Hard invariants (RAILS — non-negotiable)
 * ----------------------------------------
 *   1. APPS CANNOT IMPORT SERVICES. `apps/` must not depend on
 *      `@eazepay/service-orchestration` (it drags express/Prisma/BullMQ into the
 *      Next.js bundle; the boundary is deliberate — see `wire.ts:13` and
 *      `decision-engine-shadow.ts`). So the audited engine is reached through an
 *      injectable PORT, exactly like the shadow seam's `ShadowDecisionEngine`.
 *   2. NOT CONFIGURED BY DEFAULT. The production default binding is
 *      `notConfiguredAuditedEngine`, which returns `{ configured: false }` rather
 *      than guessing the JWT-guarded, PII-persisting `/v1/decide` HTTP
 *      integration. Wiring that binding (service token + S2S auth + the second
 *      §615(a) persistence path) is a control change requiring explicit human
 *      approval (Brodie's prod go). It is the documented next step; until then a
 *      flag-ON-but-unbound call FAILS SAFE to the legacy path with a loud log.
 *   3. FAIL TOWARD REVERSIBLE. The route keeps the legacy `evaluateDecision`
 *      path; this port only takes over persistence when the flag is ON AND the
 *      binding is configured. Either condition false ⇒ legacy serves (rollback).
 *
 * Why this is byte-faithful to the route's existing contract
 * ----------------------------------------------------------
 * The binding returns the route's existing `DecisionResult` shape so the route's
 * JSON response is unchanged whether the audited or legacy engine served — no
 * SDK/wire change, no downstream consumer change. The audited `/v1/decide`
 * controller already speaks the same `RankedLender` union (`wire.ts` mirrors
 * `lib/decision-engine.ts` field-for-field); the binding is responsible for
 * mapping its `DecideHttpResponse` into `DecisionResult` when it is wired.
 */

import type { DecisionResult, PrequalInputs } from './decision-engine';
import { safeLog } from './safe-log';

/**
 * Default-ON-in-non-prod / default-OFF-in-prod feature flag (ADR-0048).
 *
 * Truthy/ falsy parsed with the insecure-flag idiom from
 * `decision-engine-shadow.ts` / `env.ts` (`1|true|yes|on` truthy,
 * `0|false|no|off` falsy, case-insensitive). The DEFAULT differs by environment:
 *
 *   - NON-production: ON (audited) — CI + local dev exercise the converged path.
 *   - production: OFF (legacy) — the live consumer surface does not change until
 *     Brodie's explicit prod go (this branch is HELD pre-merge).
 *
 * An explicit env value ALWAYS wins over the env-derived default, so the prod
 * cutover is `DECISION_ROUTE_USE_AUDITED_ENGINE=1` and a non-prod opt-out is `=0`.
 */
export function isAuditedDecisionRouteEnabled(): boolean {
  const v = process.env.DECISION_ROUTE_USE_AUDITED_ENGINE;
  if (v != null && /^(1|true|yes|on)$/i.test(v)) return true;
  if (v != null && /^(0|false|no|off)$/i.test(v)) return false;
  // Unset (or an unrecognised value): default by environment.
  return process.env.NODE_ENV !== 'production';
}

/**
 * Port to the AUDITED persisting engine. A binding either resolves a persisted
 * decision (the §615(a) basis was written by the audited writer) or signals it
 * is not configured (so the route falls back to the legacy path rather than
 * fabricating a result). Implementations MUST NOT throw for the not-configured
 * case — they return `{ configured: false }`. A genuine engine error (the
 * binding IS configured but the call failed) SHOULD throw so the route surfaces
 * it as a 5xx, never a silent legacy serve.
 */
export interface AuditedDecisionEngine {
  decide(input: {
    applicationId: string;
    prequal: PrequalInputs;
  }): Promise<{ configured: true; result: DecisionResult } | { configured: false; reason: string }>;
}

/**
 * Production default binding: NOT configured. Records the skip and returns
 * `{ configured: false }` rather than guessing the JWT-guarded, PII-persisting
 * `/v1/decide` HTTP integration (a control change requiring human approval,
 * ADR-0048). Replace this with the real HTTP/JWT/service-token binding in the
 * human-approved cutover step; that is a one-file change to this binding, not to
 * the route.
 */
export const notConfiguredAuditedEngine: AuditedDecisionEngine = {
  async decide() {
    return { configured: false, reason: 'audited_engine_not_configured' };
  },
};

/**
 * Resolve the audited-engine binding for the route. Today this is always the
 * not-configured default; the human-approved cutover swaps in the real HTTP
 * binding here (keyed off env, e.g. a `DECIDE_SERVICE_URL` + minted service
 * token). Centralised so the route never names a concrete binding.
 */
export function resolveAuditedDecisionEngine(): AuditedDecisionEngine {
  return notConfiguredAuditedEngine;
}

/**
 * Run the audited engine for the route when the flag is ON. Returns the audited
 * `DecisionResult` when the binding is configured, or `null` when it is not (so
 * the caller falls back to the legacy path). A not-configured result is logged
 * so a flag-ON-but-unbound production is OBSERVABLE, never a silent legacy serve.
 *
 * The caller has ALREADY passed auth, ownership, and the FCRA consent gate; this
 * function does not re-check them. It is reached ONLY on the verified-consent
 * path.
 */
export async function runAuditedDecision(args: {
  applicationId: string;
  prequal: PrequalInputs;
  engine: AuditedDecisionEngine;
}): Promise<DecisionResult | null> {
  const outcome = await args.engine.decide({
    applicationId: args.applicationId,
    prequal: args.prequal,
  });

  if (!outcome.configured) {
    // No fabricated result — record the skip so flag-ON-but-unbound is
    // observable rather than silently falling back to legacy.
    safeLog.warn({
      event: 'decision_engine.audited.not_configured',
      applicationId: args.applicationId,
      reason: outcome.reason,
      // The route will fall back to the legacy engine on this path; surface
      // it so a premature prod flag-ON is caught.
      fallback: 'legacy',
    });
    return null;
  }

  safeLog.info({
    event: 'decision_engine.audited.served',
    applicationId: args.applicationId,
    decisionId: outcome.result.decisionId,
    engine: outcome.result.engine,
    decisionMode: outcome.result.decisionMode,
  });
  return outcome.result;
}
