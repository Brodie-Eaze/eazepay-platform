import { NextResponse, type NextRequest } from 'next/server';
import { z } from 'zod';
import { evaluateDecision } from '@/lib/decision-engine';
import { runEmbedDecision } from '@/lib/embed/decision-engine-adapter';
import { toConsumerBestOffers } from '@/lib/embed/offers';
import { validateMerchantKey, type MerchantKeyVerdict } from '@/lib/embed/merchant-key';
import { enforce as enforceEdgeRateLimit } from '@/lib/edge-rate-limit';
import { safeLog } from '@/lib/safe-log';
import { safeErrorResponse } from '@/lib/safe-error';

/**
 * POST /api/embed/prequal — the merchant embed SDK's soft-pull endpoint.
 *
 * Called by the hosted iframe page (`/embed/prequal`) the merchant SDK
 * (`/embed/eazepay.js`) opens. The iframe is the PII boundary: this route
 * never sees SSN / DOB / address. It receives only what a soft-pull prequal
 * needs to rank lenders — amount, term, vertical/brand, and a consent flag —
 * plus the merchant PUBLIC key.
 *
 * Decision engine (ELEVATION-AUDIT P1-1, ADR-0038):
 *   This route serves the AUDITED catalog engine via the pure server-side
 *   adapter `runEmbedDecision` (a faithful portal-local mirror of
 *   `services/orchestration/.../decide.ts`). It NO LONGER runs the legacy,
 *   un-audited `scoreLender` on a fabricated `tier:'B'` / `state:'US'` /
 *   `income:0`. The cutover is gated by `EMBED_DECISION_ENGINE` (default
 *   `audited`); `legacy` restores `evaluateDecision` for instant rollback.
 *   The embed-specific shaping is unchanged:
 *   • merchant-key auth (public key, fails closed in prod) and per-key rate
 *     limit, instead of a session cookie;
 *   • offers projected into CONSUMER-BEST order (lowest APR first) — the
 *     embed never re-orders by EazePay/merchant economics (UDAAP);
 *   • no raw PII in the response.
 *
 * CORS:
 *   The hosted iframe is served from the SAME origin as this route, so the
 *   browser fetch is same-origin and needs no CORS. We still emit permissive
 *   preflight handling + Vary: Origin so a future cross-origin caller (e.g. a
 *   merchant calling the JSON API directly) degrades predictably. A real
 *   per-merchant origin allowlist (keyed off the merchant-key store) is a
 *   follow-up — see merchant-key.ts.
 */

const BodySchema = z.object({
  /** Merchant PUBLIC key (pk_*). Visible in page source by design. */
  merchant: z.string().min(1),
  /** Loan size requested, in cents. */
  amountCents: z.number().int().positive(),
  /** Requested term in months. Bounded so a junk value can't skew scoring. */
  termMonths: z.number().int().min(3).max(120),
  /** Vertical brand. Mirrors the decision engine's Brand union. */
  vertical: z.enum(['medpay', 'tradepay', 'coachpay', 'direct']),
  /**
   * Soft-pull consent. Must be true. This is the embed-stage consent for a
   * SOFT pull only; the full FCRA consent receipt is captured later in the
   * lender booking flow where real PII is collected.
   */
  consent: z.literal(true),
  /** Client-minted dedupe / correlation id. */
  requestId: z.string().min(8).max(128),
});

type EmbedPrequalBody = z.infer<typeof BodySchema>;

/**
 * Per-merchant-key rate limit. The public key is visible in page source, so
 * a single key can be scraped and replayed. We cap prequal volume per key to
 * bound abuse of the wholesale soft-pull budget. In-memory token bucket
 * (sliding window) — single-replica only; production multi-replica MUST swap
 * to Redis (Upstash), same as edge-rate-limit.ts notes.
 */
const EMBED_RATE_LIMIT_PER_KEY = 20;
const EMBED_RATE_WINDOW_MS = 60 * 60 * 1000; // 1 hour

function pickClientIp(req: NextRequest): string {
  const xff = req.headers.get('x-forwarded-for') ?? '';
  return xff.split(',')[0]?.trim() || req.headers.get('x-real-ip') || 'unknown';
}

/**
 * Engine selection (ADR-0038). Default is the AUDITED engine on this branch;
 * `EMBED_DECISION_ENGINE=legacy` flips back to the un-audited `scoreLender`
 * for instant rollback. Any value other than `legacy` (including unset) is
 * `audited`, so a misconfiguration fails toward the audited path.
 */
function isLegacyEngineSelected(): boolean {
  return process.env.EMBED_DECISION_ENGINE?.toLowerCase() === 'legacy';
}

/** Permissive-but-explicit CORS headers. Echo the caller's Origin (the
 * embed is same-origin in practice; cross-origin callers get a predictable
 * response while the per-key origin allowlist is a follow-up). */
function corsHeaders(req: NextRequest): Record<string, string> {
  const origin = req.headers.get('origin');
  return {
    'Access-Control-Allow-Origin': origin ?? '*',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'content-type',
    'Access-Control-Max-Age': '600',
    Vary: 'Origin',
  };
}

function problem(
  req: NextRequest,
  status: number,
  code: string,
  detail: string,
  extraHeaders: Record<string, string> = {},
): NextResponse {
  return NextResponse.json(
    { type: 'about:blank', title: titleFor(status), status, code, detail },
    { status, headers: { ...corsHeaders(req), ...extraHeaders } },
  );
}

function titleFor(status: number): string {
  switch (status) {
    case 400:
      return 'Bad Request';
    case 401:
      return 'Unauthorized';
    case 429:
      return 'Too Many Requests';
    case 503:
      return 'Service Unavailable';
    default:
      return 'Error';
  }
}

/** Map a merchant-key failure verdict to a consumer-safe Problem Details. */
function keyFailureResponse(req: NextRequest, verdict: Extract<MerchantKeyVerdict, { ok: false }>) {
  switch (verdict.reason) {
    case 'missing_key':
      return problem(req, 401, 'merchant_key_missing', 'A merchant key is required.');
    case 'malformed_key':
      return problem(req, 400, 'merchant_key_malformed', 'The merchant key is not valid.');
    case 'key_store_unconfigured':
      // FAIL CLOSED in production: shape-only validation is not authentication.
      return problem(
        req,
        503,
        'embed_unavailable',
        'Financing pre-qualification is temporarily unavailable.',
      );
    case 'unknown_key':
      return problem(req, 401, 'merchant_key_unknown', 'The merchant key is not recognised.');
    default:
      return problem(req, 401, 'merchant_key_invalid', 'The merchant key is not valid.');
  }
}

export async function OPTIONS(req: NextRequest) {
  // CORS preflight — no body, just the allow headers.
  return new NextResponse(null, { status: 204, headers: corsHeaders(req) });
}

export async function POST(req: NextRequest) {
  const ip = pickClientIp(req);

  const raw = await req.json().catch(() => null);
  const parsed = BodySchema.safeParse(raw);
  if (!parsed.success) {
    return problem(req, 400, 'invalid_embed_payload', 'The request body is invalid.');
  }
  const body: EmbedPrequalBody = parsed.data;

  // Merchant PUBLIC key auth — fails CLOSED in production until the key
  // store is wired (see merchant-key.ts). No session cookie here.
  const keyVerdict = validateMerchantKey(body.merchant);
  if (!keyVerdict.ok) {
    safeLog.warn({
      event: 'embed.prequal.key_rejected',
      reason: keyVerdict.reason,
      vertical: body.vertical,
      ip,
    });
    return keyFailureResponse(req, keyVerdict);
  }

  // Per-key rate limit. The key is public, so this — not secrecy — is the
  // primary abuse control on the wholesale soft-pull budget.
  const rl = enforceEdgeRateLimit(
    `embed:${keyVerdict.merchantKey}`,
    EMBED_RATE_LIMIT_PER_KEY,
    EMBED_RATE_WINDOW_MS,
  );
  if (!rl.allowed) {
    return problem(req, 429, 'rate_limited', 'Too many pre-qualifications. Please retry shortly.', {
      'Retry-After': Math.ceil((rl.retryAfterMs ?? 60_000) / 1000).toString(),
    });
  }

  try {
    // AUDITED engine via the pure adapter (ADR-0038). We do NOT persist from
    // the embed stage: no PII is collected here, so there is no canonical
    // application row to attach a decision to (and no §615(a) basis to write).
    // The adapter is pure + always available, so the embed demo loop closes
    // without external dependencies.
    //
    // REAL inputs only: the embed has just amount + vertical. We pass exactly
    // those — no fabricated tier/state/income. The adapter runs the audited
    // brand+amount projection and skips tier/state knockouts (no bureau data
    // at the embed stage; a thin file is NOT an adverse action). The
    // authoritative tier/state/income decision happens later in the booking
    // flow with a real soft pull.
    let rankedLenders;
    if (isLegacyEngineSelected()) {
      // Rollback path (EMBED_DECISION_ENGINE=legacy). Retained so the audited
      // cutover is instantly reversible; see ADR-0038. Mirrors the pre-cutover
      // call exactly (persist=false; embed-stage placeholders).
      const decision = await evaluateDecision({
        applicationId: `embed_${body.requestId}`,
        engine: 'internal',
        persist: false,
        prequal: {
          tier: 'B',
          ficoBand: null,
          dti: null,
          openTradelines: null,
          amountCents: body.amountCents,
          annualIncomeCents: 0,
          state: 'US',
          brand: body.vertical,
        },
      });
      rankedLenders = decision.rankedLenders;
    } else {
      const decision = runEmbedDecision({
        amountCents: body.amountCents,
        brand: body.vertical,
      });
      rankedLenders = decision.rankedLenders;
    }

    // CONSUMER-BEST ORDER ONLY: lowest APR first. Never re-ordered by
    // EazePay / merchant economics (UDAAP).
    const offers = toConsumerBestOffers(rankedLenders);

    safeLog.info({
      event: 'embed.prequal.completed',
      vertical: body.vertical,
      requestId: body.requestId,
      offerCount: offers.length,
      // Which engine served — so the cutover is observable in prod (ADR-0038).
      engine: isLegacyEngineSelected() ? 'legacy' : 'audited',
      // No PII, no merchant key in the log line.
    });

    if (offers.length === 0) {
      // Adverse-action-safe: no offers does NOT echo internal reason codes
      // to the merchant-visible surface. The full adverse-action notice is
      // produced in the booking flow against a real application + soft pull.
      return NextResponse.json(
        { ok: true, status: 'no_offers', offers: [] },
        { status: 200, headers: corsHeaders(req) },
      );
    }

    return NextResponse.json(
      { ok: true, status: 'offers', requestId: body.requestId, offers },
      { status: 200, headers: corsHeaders(req) },
    );
  } catch (err) {
    safeLog.error({
      event: 'embed.prequal.failed',
      vertical: body.vertical,
      requestId: body.requestId,
      msg: err instanceof Error ? err.message : 'unknown',
    });
    // 'internal_error' is the generic safe code; the embed route does not
    // own the shared SafeErrorCode union, so we reuse the catch-all rather
    // than widening a cross-cutting type.
    return safeErrorResponse(err, 'internal_error', 502, '/api/embed/prequal');
  }
}
