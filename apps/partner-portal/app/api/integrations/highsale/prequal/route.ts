import { NextResponse, type NextRequest } from 'next/server';
import { z } from 'zod';
import { type PrequalRequest } from '@/lib/highsale/client';
import { getSoftPullProvider } from '@/lib/integrations/registry';
import { assertResourceOwnership, requirePartnerSession } from '@/lib/server-guards';
import { verifyFCRAConsent } from '@/lib/consumer-consent-server';
/* SEC-RLS-2 — the FCRA audit_log insert is wrapped in
 * `withTenantContext` so the RLS GUC on audit_log binds to the session
 * partner. The route already runs behind `requirePartnerSession`, so
 * the session resolves to either role='partner' + the partner's id (a
 * real account session) or role='operator' (a demo / admin override).
 * Either way the audit row's target_id-based policy passes. Skipping
 * the wrap would make the FCRA evidence write silently fail-CLOSED. */
import { hasDb, schema, withTenantContext } from '@/lib/db';
import { getSessionContext } from '@/lib/session';
import { safeLog } from '@/lib/safe-log';
import { safeErrorResponse } from '@/lib/safe-error';
import { enforceOrigin } from '@/lib/origin-guard';
import { enforce as enforceEdgeRateLimit } from '@/lib/edge-rate-limit';
import { evaluateDecision, type PrequalInputs } from '@/lib/decision-engine';
import {
  isShadowEnabled,
  notConfiguredShadowEngine,
  runShadowComparison,
  toLegacyView,
  type ShadowDecisionEngine,
} from '@/lib/decision-engine-shadow';

/**
 * POST /api/integrations/highsale/prequal
 *
 * Run a soft-pull pre-qualification through the partner's HighSale
 * sub-account. Called by the consumer apply flow after the customer
 * submits the intake form. The response feeds the decision engine:
 *
 *   intake form → [this route] → HighSale snapshot
 *                                       ↓
 *                              decision engine (filter + propensity)
 *                                       ↓
 *                              offers landing page
 *
 * Idempotency: `requestId` is the client-minted dedupe key. Replay
 * of the same requestId returns the same pullId without consuming
 * a second wholesale pull.
 *
 * SEC-006 / Task #45 — FCRA permissible purpose gate.
 * --------------------------------------------------
 * FCRA §604(a)(2) [15 U.S.C. § 1681b] requires a documented consumer
 * authorization for every soft credit pull. The CFPB has issued
 * 7-figure penalties for soft pulls run without a defensible
 * authorization on file. Pre-SEC-006 this route accepted SSN-last-4,
 * DOB, full address, and annual income and immediately called
 * `runPrequal()` — zero verification that consent was ever captured.
 *
 * Hardening:
 *   1. Body must carry `consentReceiptId` + `applicationId` (Zod-required).
 *   2. `verifyFCRAConsent` looks up the receipt by id, confirms it
 *      matches the applicationId, is fresh (<= 30 days), and pinned to
 *      the CURRENT disclosure version.
 *   3. On any verifier failure: 412 Problem Details, NO HighSale call.
 *   4. On success: forward the receipt id to HighSale as
 *      `clientReference`, write an audit_log row with action
 *      `credit_pull.soft` as the permissible-purpose evidence trail.
 *
 * SEC-001 (Builder B) — partner session is enforced upstream of the
 * consent check. We deliberately order the checks 401 → 400 (Zod) →
 * 412 (FCRA) so a malformed body cannot probe the FCRA store.
 */

const BodySchema = z.object({
  subAccountId: z.string().min(1),
  /** Application this pull belongs to. Cross-referenced against the
   *  consent receipt to block replay of a captured consent across apps. */
  applicationId: z.string().min(1),
  /** SEC-006 — opaque receipt id minted by POST /api/applications/consent. */
  consentReceiptId: z.string().min(1),
  consumer: z.object({
    firstName: z.string().min(1),
    lastName: z.string().min(1),
    email: z.string().email(),
    phone: z.string().min(7),
    ssnLast4: z.string().regex(/^\d{4}$/),
    dob: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    address: z.object({
      street: z.string().min(1),
      city: z.string().min(1),
      state: z.string().length(2),
      zip: z.string().regex(/^\d{5}(-\d{4})?$/),
    }),
    annualIncomeCents: z.number().int().nonnegative(),
    employmentType: z.enum(['w2', 'self_employed', '1099', 'retired', 'unemployed', 'other']),
  }),
  requestedAmountCents: z.number().int().positive(),
  requestId: z.string().min(8),
  /**
   * Vertical brand this application belongs to. Optional + only consumed
   * by the DEFAULT-OFF decision-engine shadow path (P0 #6) to build the
   * canonical prequal for comparison; absent ⇒ shadow records a skip,
   * never blocks. The served HighSale snapshot is unaffected either way.
   */
  brand: z.enum(['medpay', 'tradepay', 'coachpay', 'direct']).optional(),
});

type PrequalBody = z.infer<typeof BodySchema>;

/**
 * Audit log writer — FCRA permissible-purpose evidence trail.
 *
 * Every soft pull gets exactly one row with the consent receipt id +
 * disclosure version + pull id + tier. This is the artifact a CFPB
 * examiner asks for during a 1681b audit. Failure to write the row
 * is NOT fatal to the consumer flow (the pull still happened, the
 * consent still exists) — we log loudly so the audit gap is visible
 * in the BFF logs while the consumer sees their offers.
 *
 * TODO(builder-a): once Builder A's typed audit-log writer lands,
 * swap the raw drizzle insert for that helper so the actor/action
 * vocabulary is centralised.
 */
async function writeFcraAuditLog(
  session: Awaited<ReturnType<typeof getSessionContext>>,
  input: {
    applicationId: string;
    consentReceiptId: string;
    disclosureVersion: string;
    pullId: string;
    bureau: string;
    tier: string;
    ip: string;
    userAgent: string;
  },
): Promise<void> {
  if (!hasDb()) {
    // P0 fix — a missing FCRA audit row is a regulatory violation,
    // not "log and continue". Throw so the caller returns 503.
    safeLog.error({
      event: 'audit_log.fcra.soft_pull.db_unavailable',
      applicationId: input.applicationId,
      consentReceiptId: input.consentReceiptId,
      pullId: input.pullId,
      tier: input.tier,
    });
    throw new Error('fcra_audit_log_unavailable');
  }
  try {
    // SEC-RLS-2: insert runs inside `withTenantContext` so the RLS
    // GUCs on `audit_log` are bound to this session's partner.
    await withTenantContext(session, (tx) =>
      tx.insert(schema.auditLog).values({
        actor: 'consumer:prequal',
        action: 'credit_pull.soft',
        targetType: 'application',
        targetId: input.applicationId,
        payloadJson: JSON.stringify({
          consentReceiptId: input.consentReceiptId,
          disclosureVersion: input.disclosureVersion,
          bureau: input.bureau,
          tier: input.tier,
          pullId: input.pullId,
        }),
        ipAddress: input.ip || null,
        userAgent: input.userAgent || null,
      }),
    );
  } catch (err) {
    /* ISO-03 — FAIL LOUD on a dropped FCRA permissible-purpose row.
     * This is the §1681b evidence trail; a silently-swallowed failure
     * here is exactly the gap ISO-02 created (RLS WITH CHECK rejecting
     * target_type='application'). We keep this non-fatal to the
     * consumer (the pull + the consent already exist) but emit a
     * control-tagged, critical, alertable signal so a missing FCRA
     * row trips monitoring rather than vanishing into routine logs. */
    safeLog.error({
      event: 'audit_log.fcra.soft_pull.write_dropped',
      severity: 'critical',
      alert: true,
      control: 'FCRA-1681b',
      compliance_gap: 'fcra_audit_write_dropped',
      applicationId: input.applicationId,
      consentReceiptId: input.consentReceiptId,
      pullId: input.pullId,
      msg: err instanceof Error ? err.message : 'unknown',
    });
  }
}

/**
 * Decision-engine shadow binding (P0 #6). The prequal route runs the new
 * engine in SHADOW MODE — behind `DECISION_ENGINE_SHADOW_ENABLED`
 * (default OFF) — to validate it against the still-serving legacy engine
 * before any human-approved cutover. Production default is the
 * not-configured binding (records a skip; no JWT/PII-persistence path is
 * opened from here). Tests inject a fake via `_setShadowEngineForTest`.
 */
let shadowEngine: ShadowDecisionEngine = notConfiguredShadowEngine;

/** Test-only: inject a shadow-engine binding. */
export function _setShadowEngineForTest(engine: ShadowDecisionEngine | null): void {
  shadowEngine = engine ?? notConfiguredShadowEngine;
}

/**
 * Build the canonical prequal the shadow engine reasons over, from the
 * served HighSale snapshot + the request body. Returns null when the
 * brand is absent (shadow then records a skip rather than guessing it).
 * Pure: no IO, no PII persistence.
 */
function buildShadowPrequal(
  body: PrequalBody,
  result: {
    tier: 'A' | 'B' | 'C' | 'D';
    ficoBand: number | null;
    dti: number | null;
    openTradelines: number | null;
  },
): PrequalInputs | null {
  if (!body.brand) return null;
  return {
    tier: result.tier,
    ficoBand: result.ficoBand,
    dti: result.dti,
    openTradelines: result.openTradelines,
    amountCents: body.requestedAmountCents,
    annualIncomeCents: body.consumer.annualIncomeCents,
    state: body.consumer.address.state.toUpperCase(),
    brand: body.brand,
  };
}

function pickClientIp(req: NextRequest): string {
  const xff = req.headers.get('x-forwarded-for') ?? '';
  return xff.split(',')[0]?.trim() || req.headers.get('x-real-ip') || 'unknown';
}

/**
 * Rate-limit settings for prequal (SEC-006 follow-up).
 *
 * Two independent buckets, applied with whichever-runs-out-first wins:
 *   • 30 / hour / IP — bounds botnet / single-IP scraping.
 *   • 10 / hour / partner — bounds a stolen consent-receipt loop on
 *     one partner's wholesale pull budget.
 *
 * HighSale pulls are wholesale-billed to EazePay; each pull burns a
 * unit of the monthly cap. A single attacker with one valid consent
 * receipt could otherwise empty the cap before the partner notices.
 */
const PREQUAL_RATE_LIMIT_IP = 30;
const PREQUAL_RATE_LIMIT_PARTNER = 10;
const PREQUAL_RATE_WINDOW_MS = 60 * 60 * 1000;

export async function POST(req: NextRequest) {
  // SEC-010: origin allowlist before any expensive verification.
  // Consumer prequal is initiated from the partner-portal apply flow
  // (same origin); cross-origin POSTs to this endpoint are rejected
  // even when the caller has a valid session cookie.
  const originFail = enforceOrigin(req);
  if (originFail) return originFail;

  // SEC-001 (Builder B): partner session required. The body carries
  // `subAccountId` which maps to a specific partner's HighSale account;
  // pre-fix the route trusted whatever id the caller sent.
  const guard = await requirePartnerSession(req);
  if (guard instanceof NextResponse) return guard;

  // SEC-006 follow-up: bound prequal volume per IP first (constant-cost
  // rejection before we touch the receipt store). Partner-bucket check
  // runs AFTER body parse so we have a partnerId to key on.
  const ip = pickClientIp(req);
  const ipRl = enforceEdgeRateLimit(ip, PREQUAL_RATE_LIMIT_IP, PREQUAL_RATE_WINDOW_MS);
  if (!ipRl.allowed) {
    return NextResponse.json(
      {
        type: 'about:blank',
        title: 'Too Many Requests',
        status: 429,
        code: 'rate_limited',
        detail: 'Too many pre-qualifications from this network. Retry shortly.',
      },
      {
        status: 429,
        headers: {
          'Retry-After': Math.ceil((ipRl.retryAfterMs ?? 60_000) / 1000).toString(),
        },
      },
    );
  }

  const raw = await req.json().catch(() => null);
  const parsed = BodySchema.safeParse(raw);
  if (!parsed.success) {
    return NextResponse.json(
      {
        type: 'about:blank',
        title: 'Bad Request',
        status: 400,
        code: 'invalid_prequal_payload',
        errors: parsed.error.flatten().fieldErrors,
      },
      { status: 400 },
    );
  }

  const body: PrequalBody = parsed.data;

  // Per-partner rate bucket — keyed on the session's partnerId (or the
  // synthetic operator override token). Stops a stolen consent receipt
  // from draining ONE partner's wholesale quota even when the attacker
  // rotates source IPs.
  const partnerKey = `partner:${guard.partnerId || 'admin_override'}`;
  const partnerRl = enforceEdgeRateLimit(
    partnerKey,
    PREQUAL_RATE_LIMIT_PARTNER,
    PREQUAL_RATE_WINDOW_MS,
  );
  if (!partnerRl.allowed) {
    return NextResponse.json(
      {
        type: 'about:blank',
        title: 'Too Many Requests',
        status: 429,
        code: 'rate_limited',
        detail: 'Too many pre-qualifications for this partner. Retry shortly.',
      },
      {
        status: 429,
        headers: {
          'Retry-After': Math.ceil((partnerRl.retryAfterMs ?? 60_000) / 1000).toString(),
        },
      },
    );
  }

  // SEC-001 follow-up: real sub-account → partner ownership check.
  // Returns 404 (not 403) on mismatch / not-found to avoid leaking
  // existence of another partner's `hs_*` sub-account ids.
  const ownership = await assertResourceOwnership(guard, body.subAccountId, 'subaccount');
  if (ownership) return ownership;

  // P0 fix — FAIL CLOSED when the durable audit store is unavailable.
  // Pre-fix this route silently logged
  // `audit_log.fcra.soft_pull.skipped_no_db` and ran the pull anyway.
  // A soft pull without a persisted audit row is an FCRA §604(a)(2)
  // violation.
  if (!hasDb()) {
    safeLog.error({
      event: 'highsale.prequal.db_unavailable',
      applicationId: body.applicationId,
    });
    return NextResponse.json(
      {
        type: 'about:blank',
        title: 'Service Unavailable',
        status: 503,
        code: 'fcra_audit_unavailable',
        detail: 'Pre-qualification is temporarily unavailable. Please retry shortly.',
      },
      { status: 503 },
    );
  }

  // SEC-006: verify FCRA consent BEFORE any state-changing call.
  let verdict;
  try {
    verdict = await verifyFCRAConsent(body.consentReceiptId, body.applicationId);
  } catch (err) {
    safeLog.error({
      event: 'highsale.prequal.consent_verify_threw',
      applicationId: body.applicationId,
      consentReceiptId: body.consentReceiptId,
      msg: err instanceof Error ? err.message : 'unknown',
    });
    return NextResponse.json(
      {
        type: 'about:blank',
        title: 'Service Unavailable',
        status: 503,
        code: 'fcra_audit_unavailable',
        detail: 'Pre-qualification is temporarily unavailable. Please retry shortly.',
      },
      { status: 503 },
    );
  }
  if (!verdict.valid) {
    safeLog.warn({
      event: 'highsale.prequal.consent_verify_failed',
      applicationId: body.applicationId,
      consentReceiptId: body.consentReceiptId,
      reason: verdict.reason,
    });
    return NextResponse.json(
      {
        type: 'about:blank',
        title: 'Precondition Failed',
        status: 412,
        code: 'fcra_consent_missing',
        detail: verdict.reason,
      },
      { status: 412 },
    );
  }

  try {
    // SEC-006: pipe the verified receipt id through to HighSale so
    // their pull row carries our consent-chain pointer. The receipt
    // id is opaque (UUID) so it's safe to leave on their side.
    const upstream: PrequalRequest = {
      subAccountId: body.subAccountId,
      consumer: body.consumer,
      requestedAmountCents: body.requestedAmountCents,
      requestId: body.requestId,
      clientReference: verdict.receiptId,
    };
    const provider = getSoftPullProvider(guard.partnerId);
    const result = await provider.runPrequal(upstream);

    // Audit row is the FCRA "permissible purpose" evidence. Downstream
    // regulators read this table to verify every soft pull had a
    // captured authorization on file.
    const session = await getSessionContext(req);
    await writeFcraAuditLog(session, {
      applicationId: body.applicationId,
      consentReceiptId: verdict.receiptId,
      disclosureVersion: verdict.disclosureVersion,
      pullId: result.pullId,
      bureau: result.bureau,
      tier: result.tier,
      ip: pickClientIp(req),
      userAgent: req.headers.get('user-agent') ?? '',
    });

    safeLog.info({
      event: 'highsale.prequal.completed',
      applicationId: body.applicationId,
      consentReceiptId: verdict.receiptId,
      pullId: result.pullId,
      tier: result.tier,
      bureau: result.bureau,
    });

    // P0 #6 — DECISION-ENGINE SHADOW (default OFF). When the flag is OFF
    // this branch is never entered: the OLD engine (here, the served
    // HighSale snapshot) is the only decision path and behaviour is
    // byte-identical. When ON we ALSO run the legacy decision engine +
    // the new engine (via the shadow port) on the same inputs and record
    // the comparison. We DO NOT serve the new result — the cutover flip
    // is a separate, human-approved step. Fail-open: the shadow can never
    // degrade the live prequal.
    if (isShadowEnabled()) {
      const shadowPrequal = buildShadowPrequal(body, result);
      if (shadowPrequal === null) {
        safeLog.info({
          event: 'decision_engine.shadow.skipped',
          applicationId: body.applicationId,
          reason: 'brand_absent',
        });
      } else {
        try {
          // Run the OLD engine for the comparison baseline. persist=false:
          // the shadow comparison must not write a second decisions row.
          const legacy = await evaluateDecision({
            applicationId: body.applicationId,
            prequal: shadowPrequal,
            engine: 'internal',
            persist: false,
          });
          await runShadowComparison({
            applicationId: body.applicationId,
            prequal: shadowPrequal,
            legacy: toLegacyView(legacy.rankedLenders),
            engine: shadowEngine,
          });
        } catch (err) {
          // Fail-open — a shadow error never touches the served response.
          safeLog.error({
            event: 'decision_engine.shadow.error',
            applicationId: body.applicationId,
            msg: err instanceof Error ? err.message : 'unknown',
          });
        }
      }
    }

    return NextResponse.json(result, { status: 200 });
  } catch (err) {
    safeLog.error({
      event: 'highsale.prequal.failed',
      applicationId: body.applicationId,
      consentReceiptId: verdict.receiptId,
      msg: err instanceof Error ? err.message : 'unknown',
    });
    // SEC-007: never echo upstream error text — HighSale's 5xx bodies
    // can include internal endpoint paths + raw upstream error strings.
    return safeErrorResponse(
      err,
      'highsale_prequal_failed',
      502,
      '/api/integrations/highsale/prequal',
    );
  }
}
