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

import { z } from 'zod';
import type { DecisionResult, PrequalInputs } from './decision-engine';
import { safeLog } from './safe-log';

/**
 * P1-2 (fail-loud seam) — runtime guard on the audited binding's result.
 *
 * The audited engine is reached through an injectable PORT whose configured
 * implementation will be a JWT/S2S HTTP call to `/v1/decide` returning JSON.
 * A misconfigured binding (wrong endpoint, schema drift, partial payload)
 * could hand back malformed JSON that TypeScript's compile-time `DecisionResult`
 * type cannot catch at runtime. Without this guard the route would serve that
 * malformed shape straight to the consumer. Parsing it against the
 * `DecisionResult` contract makes a bad binding fail LOUDLY (throw → 5xx)
 * instead of silently serving garbage.
 *
 * The schema mirrors `lib/decision-engine.ts`'s `DecisionResult` discriminated
 * union field-for-field; it is intentionally strict on the discriminants
 * (`decisionMode` / `status` / `included`) so an arm mismatch is rejected.
 */
const rankedLenderSchema = z.discriminatedUnion('included', [
  z.object({
    included: z.literal(true),
    lenderId: z.string(),
    displayName: z.string(),
    propensityScore: z.number(),
    rank: z.number(),
    estimatedAprBps: z.number(),
    estimatedMaxCents: z.number(),
  }),
  z.object({
    included: z.literal(false),
    lenderId: z.string(),
    displayName: z.string(),
    reasonCode: z.string(),
    regBReasonCode: z.string(),
    principalReasonText: z.string(),
  }),
]);

const decisionResultBaseShape = {
  decisionId: z.string(),
  engine: z.enum(['trutopia', 'internal', 'fallback']),
  engineVersion: z.string(),
  engineFallback: z.boolean(),
  latencyMs: z.number(),
  rankedLenders: z.array(rankedLenderSchema),
  eligibleCount: z.number(),
  excludedCount: z.number(),
  topPropensityScore: z.number().nullable(),
};

const decisionResultSchema: z.ZodType<DecisionResult> = z.discriminatedUnion('decisionMode', [
  z.object({
    ...decisionResultBaseShape,
    decisionMode: z.literal('normal'),
    status: z.literal('ok'),
    detail: z.null(),
  }),
  z.object({
    ...decisionResultBaseShape,
    decisionMode: z.literal('fallback_internal'),
    status: z.literal('ok'),
    detail: z.null(),
    engineFallback: z.literal(true),
  }),
  z.object({
    ...decisionResultBaseShape,
    decisionMode: z.literal('failed_persisted_to_dlq'),
    status: z.literal('failed'),
    detail: z.string(),
  }),
]) as z.ZodType<DecisionResult>;

/**
 * Default-OFF feature flag (ADR-0048). P0-3 (log/safety).
 *
 * Truthy/falsy parsed with the insecure-flag idiom from
 * `decision-engine-shadow.ts` / `env.ts` (`1|true|yes|on` truthy,
 * `0|false|no|off` falsy, case-insensitive); anything else — including unset —
 * is OFF, matching `isShadowEnabled()` in `decision-engine-shadow.ts`.
 *
 * P0-3: the previous default was ON in non-prod (NODE_ENV !== 'production').
 * But `resolveAuditedDecisionEngine()` is permanently `notConfigured` (the real
 * JWT/S2S binding is a control change HELD for human approval), so a default-ON
 * non-prod fired `decision_engine.audited.not_configured` (a warn) on EVERY
 * request — log noise that drowns real signal and masks a premature prod flag.
 * The converged path is exercised by the unit + route specs that set the flag
 * explicitly, so it does not need to default ON. Enabling it anywhere is now an
 * explicit opt-in: `DECISION_ROUTE_USE_AUDITED_ENGINE=1`.
 */
export function isAuditedDecisionRouteEnabled(): boolean {
  const v = process.env.DECISION_ROUTE_USE_AUDITED_ENGINE;
  return v != null && /^(1|true|yes|on)$/i.test(v);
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

  // P1-2 (fail-loud seam): validate the binding's result against the
  // DecisionResult contract BEFORE serving it. A misconfigured binding that
  // returns malformed JSON now throws here (→ route 5xx) instead of serving a
  // bad shape to the consumer.
  const parsed = decisionResultSchema.safeParse(outcome.result);
  if (!parsed.success) {
    safeLog.error({
      event: 'decision_engine.audited.malformed_result',
      applicationId: args.applicationId,
      // Zod issue paths/messages are schema metadata, never consumer PII.
      issues: parsed.error.issues.map((i) => ({ path: i.path.join('.'), code: i.code })),
    });
    throw new Error('audited_engine_malformed_result');
  }

  safeLog.info({
    event: 'decision_engine.audited.served',
    applicationId: args.applicationId,
    decisionId: parsed.data.decisionId,
    engine: parsed.data.engine,
    decisionMode: parsed.data.decisionMode,
  });
  return parsed.data;
}
