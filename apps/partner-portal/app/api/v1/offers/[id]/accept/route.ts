import { NextResponse, type NextRequest } from 'next/server';
import { idFor, withMeta } from '../../../../../../lib/api-v1/shared';
import {
  assertResourceOwnership,
  requirePartnerSession,
} from '../../../../../../lib/server-guards';
import { enforceCsrf } from '../../../../../../lib/csrf';
import { safeLog } from '../../../../../../lib/safe-log';

/**
 * Accept offer — `POST /api/v1/offers/[id]/accept`.
 *
 * SEC-C2: previously zero-auth — any internet request triggered the
 * hard-pull + e-sign flow. Fixed:
 *   1. `requirePartnerSession` gates unauthenticated callers (401).
 *   2. `enforceCsrf` blocks cross-site form-POST forgery (403).
 *   3. `assertResourceOwnership` verifies the offer belongs to the
 *      session partner — returns 404 on mismatch (no existence leak).
 *   4. Module-level idempotency cache (Map, 24h TTL) keyed on
 *      `Idempotency-Key` header prevents double-binds on network retry.
 *
 * The applicant binds the chosen offer. EazePay drives the e-sign +
 * pre-contract TILA disclosure flow, then calls the lender's
 * `bind` endpoint. Once funded the lender posts back via webhook.
 */

/** 24h in milliseconds. */
const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;

interface CacheEntry {
  body: string;
  status: number;
  expiresAt: number;
}

/**
 * Module-level idempotency store. Process-scoped; sufficient for a
 * single-process Railway deployment. For multi-replica setups this
 * should be replaced with a Redis-backed store keyed on partner +
 * idempotency-key to avoid replay windows across replicas.
 *
 * Key: `${partnerId}:${idempotencyKey}` — namespaced per partner so
 * Partner A cannot replay Partner B's response by guessing the key.
 */
const idempotencyCache = new Map<string, CacheEntry>();

/** Evict expired entries. Called on each request to avoid unbounded growth. */
function evictExpired(): void {
  const now = Date.now();
  for (const [k, v] of idempotencyCache) {
    if (v.expiresAt <= now) idempotencyCache.delete(k);
  }
}

export async function POST(req: NextRequest, ctx: { params: { id: string } }) {
  // SEC-C2-1: session gate — 401 if not authenticated.
  const guard = await requirePartnerSession(req);
  if (guard instanceof NextResponse) return guard;

  // SEC-C2-2: CSRF double-submit check — 403 on mismatch.
  const csrfFail = enforceCsrf(req);
  if (csrfFail) return csrfFail;

  // SEC-C2-3: ownership — offer must belong to this partner.
  // `offers` resolves via the `application` resource kind because
  // offer IDs in this BFF are scoped to applications. When a
  // first-class `offer` table ships, add 'offer' to ResourceKind.
  const ownership = await assertResourceOwnership(guard, ctx.params.id, 'application');
  if (ownership) return ownership;

  // SEC-C2-4: idempotency — replay cached response within 24h TTL.
  const idempotencyKey = req.headers.get('Idempotency-Key');

  if (!idempotencyKey) {
    safeLog.warn({
      event: 'offers_accept.idempotency_key_absent',
      offerId: ctx.params.id,
      partnerId: guard.partnerId,
    });
  }

  evictExpired();

  if (idempotencyKey) {
    const cacheKey = `${guard.partnerId}:${idempotencyKey}`;
    const cached = idempotencyCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      safeLog.info({
        event: 'offers_accept.idempotency_replay',
        offerId: ctx.params.id,
        partnerId: guard.partnerId,
      });
      return new NextResponse(cached.body, {
        status: cached.status,
        headers: { 'Content-Type': 'application/json' },
      });
    }
  }

  const responseBody = withMeta(
    {
      offer_id: ctx.params.id,
      status: 'binding',
      loan_id: idFor('loan', ctx.params.id),
      tila_pre_contract_disclosure_url: `/disclosures/tila/${ctx.params.id}.pdf`,
      esign_envelope_id: idFor('esign', ctx.params.id),
      bind_step: {
        server_to_server: {
          url: 'https://api.eazepay.com/v1/partner/offers/{offer_id}/bind',
          method: 'POST',
          timeout_ms: 8000,
        },
      },
      funding_step: {
        expected_rail: 'rtp',
        fallback_rail: 'ach_same_day',
        window: '24-48h',
      },
    },
    { endpoint: `POST /api/v1/offers/${ctx.params.id}/accept` },
  );

  const serialised = JSON.stringify(responseBody);

  if (idempotencyKey) {
    const cacheKey = `${guard.partnerId}:${idempotencyKey}`;
    idempotencyCache.set(cacheKey, {
      body: serialised,
      status: 202,
      expiresAt: Date.now() + IDEMPOTENCY_TTL_MS,
    });
  }

  return new NextResponse(serialised, {
    status: 202,
    headers: { 'Content-Type': 'application/json' },
  });
}
