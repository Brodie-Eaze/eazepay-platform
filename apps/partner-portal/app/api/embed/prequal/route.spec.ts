import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import { NextRequest } from 'next/server';

/**
 * Merchant embed prequal API — contract tests.
 *
 * Mirrors the highsale route.shadow.spec pattern: mock the shared seams
 * (here, the decision engine + edge rate limit) so the route's embed-
 * specific behaviour is under test in isolation.
 *
 * Asserted contract:
 *   • POST-only (OPTIONS is preflight; GET is not exported).
 *   • missing / malformed merchant key fails closed (401 / 400).
 *   • a valid request returns offers in CONSUMER-BEST order (lowest APR
 *     first), regardless of the engine's internal propensity ordering.
 *   • production + unwired key store fails closed (503).
 *   • no-offers returns a clean, adverse-action-safe shape (no reason codes).
 */

// --- mock the decision engine so we control the ranked output ------------
// The engine ranks by descending propensity; the embed must RE-SORT to
// lowest-APR-first. We deliberately feed propensity order != APR order so
// the test proves the re-sort happens.
const evaluateDecisionMock = vi.fn();
vi.mock('@/lib/decision-engine', () => ({
  evaluateDecision: (...args: unknown[]) => evaluateDecisionMock(...args),
}));

// Keep the rate limiter real but reset between cases via its test hook.
import { POST, OPTIONS } from './route';
import * as routeModule from './route';
import { __resetEdgeRateLimitForTests } from '@/lib/edge-rate-limit';

const VALID_KEY = 'pk_abcdefghijklmnopqrstuvwx'; // pk_ + 24 base62 chars

/** Engine output where propensity order (Helia, Buzz, Summit) is NOT the
 * APR order. APR ascending = Summit (549) < Buzz (599) < Helia (690). */
function rankedFixture() {
  return {
    rankedLenders: [
      {
        included: true,
        lenderId: 'lp_helia',
        displayName: 'Helia',
        propensityScore: 95, // highest propensity → engine rank 1
        rank: 1,
        estimatedAprBps: 690,
        estimatedMaxCents: 1_000_000,
      },
      {
        included: true,
        lenderId: 'lp_buzz',
        displayName: 'BuzzPay',
        propensityScore: 90,
        rank: 2,
        estimatedAprBps: 599,
        estimatedMaxCents: 1_000_000,
      },
      {
        included: true,
        lenderId: 'lp_summit',
        displayName: 'Summit',
        propensityScore: 85,
        rank: 3,
        estimatedAprBps: 549, // lowest APR → must surface FIRST in the embed
        estimatedMaxCents: 1_000_000,
      },
      {
        included: false,
        lenderId: 'lp_excluded',
        displayName: 'Excluded Co',
        reasonCode: 'tier_mismatch:D',
        regBReasonCode: 'CREDIT_PROFILE_NEGATIVE',
        principalReasonText: 'Credit application incomplete',
      },
    ],
  };
}

function buildRequest(
  body: Record<string, unknown> | null,
  opts: { method?: string } = {},
): NextRequest {
  return new NextRequest('http://localhost/api/embed/prequal', {
    method: opts.method ?? 'POST',
    headers: { 'content-type': 'application/json', origin: 'http://localhost' },
    body: body == null ? undefined : JSON.stringify(body),
  });
}

function validBody(overrides: Record<string, unknown> = {}) {
  return {
    merchant: VALID_KEY,
    amountCents: 500_000,
    termMonths: 24,
    vertical: 'medpay',
    consent: true,
    requestId: 'embed_req_00000001',
    ...overrides,
  };
}

describe('POST /api/embed/prequal — merchant embed', () => {
  const ORIGINAL_NODE_ENV = process.env.NODE_ENV;

  beforeEach(() => {
    __resetEdgeRateLimitForTests();
    evaluateDecisionMock.mockReset();
    evaluateDecisionMock.mockResolvedValue(rankedFixture());
    delete process.env.EMBED_KEY_STORE_READY;
    // Tests run as non-production unless a case overrides it. Repo idiom:
    // direct assignment via a Record cast (vitest defines NODE_ENV non-
    // configurable, so Object.defineProperty is rejected).
    (process.env as Record<string, string>).NODE_ENV = 'test';
  });

  afterEach(() => {
    if (ORIGINAL_NODE_ENV === undefined) {
      delete (process.env as Record<string, string>).NODE_ENV;
    } else {
      (process.env as Record<string, string>).NODE_ENV = ORIGINAL_NODE_ENV;
    }
    vi.restoreAllMocks();
  });

  it('is POST-only — GET is not exported as a handler', () => {
    // The route exports POST + OPTIONS only; no GET handler exists.
    expect(typeof POST).toBe('function');
    expect((routeModule as Record<string, unknown>).GET).toBeUndefined();
  });

  it('OPTIONS preflight returns 204 with CORS headers', async () => {
    const res = await OPTIONS(buildRequest(null, { method: 'OPTIONS' }));
    expect(res.status).toBe(204);
    expect(res.headers.get('Access-Control-Allow-Methods')).toContain('POST');
    expect(res.headers.get('Access-Control-Allow-Origin')).toBeTruthy();
  });

  it('missing merchant key fails closed (401)', async () => {
    const res = await POST(buildRequest(validBody({ merchant: '' })));
    // Empty string fails Zod min(1) first → 400 invalid payload, still closed.
    expect([400, 401]).toContain(res.status);
    expect(evaluateDecisionMock).not.toHaveBeenCalled();
  });

  it('malformed merchant key fails closed (400) and never runs the engine', async () => {
    const res = await POST(buildRequest(validBody({ merchant: 'not_a_real_key' })));
    expect(res.status).toBe(400);
    const json = (await res.json()) as { code: string };
    expect(json.code).toBe('merchant_key_malformed');
    expect(evaluateDecisionMock).not.toHaveBeenCalled();
  });

  it('missing consent fails validation (400)', async () => {
    const res = await POST(buildRequest(validBody({ consent: false })));
    expect(res.status).toBe(400);
    expect(evaluateDecisionMock).not.toHaveBeenCalled();
  });

  it('valid request returns offers in CONSUMER-BEST order (lowest APR first)', async () => {
    const res = await POST(buildRequest(validBody()));
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      ok: boolean;
      status: string;
      offers: { lenderId: string; estimatedAprBps: number }[];
    };
    expect(json.ok).toBe(true);
    expect(json.status).toBe('offers');

    // Engine propensity order was Helia(690), Buzz(599), Summit(549).
    // Consumer-best (lowest APR first) MUST be Summit, Buzz, Helia.
    expect(json.offers.map((o) => o.lenderId)).toEqual(['lp_summit', 'lp_buzz', 'lp_helia']);
    // APRs are strictly ascending — the UDAAP-safe ordering.
    const aprs = json.offers.map((o) => o.estimatedAprBps);
    expect(aprs).toEqual([...aprs].sort((a, b) => a - b));
    // The excluded lender is NOT surfaced as an offer.
    expect(json.offers.find((o) => o.lenderId === 'lp_excluded')).toBeUndefined();
  });

  it('response contains no raw PII / no Reg B reason codes', async () => {
    const res = await POST(buildRequest(validBody()));
    const text = await res.text();
    expect(text).not.toContain('CREDIT_PROFILE_NEGATIVE');
    expect(text).not.toContain('tier_mismatch');
    expect(text).not.toContain('propensityScore');
  });

  it('no eligible offers → clean no_offers state, no reason codes leaked', async () => {
    evaluateDecisionMock.mockResolvedValue({
      rankedLenders: [
        {
          included: false,
          lenderId: 'lp_x',
          displayName: 'X',
          reasonCode: 'tier_mismatch:D',
          regBReasonCode: 'CREDIT_PROFILE_NEGATIVE',
          principalReasonText: 'Credit application incomplete',
        },
      ],
    });
    const res = await POST(buildRequest(validBody()));
    expect(res.status).toBe(200);
    const json = (await res.json()) as { status: string; offers: unknown[] };
    expect(json.status).toBe('no_offers');
    expect(json.offers).toEqual([]);
  });

  it('production + unwired key store fails CLOSED (503), engine never runs', async () => {
    (process.env as Record<string, string>).NODE_ENV = 'production';
    // EMBED_KEY_STORE_READY is unset → no authentic key source in prod.
    const res = await POST(buildRequest(validBody()));
    expect(res.status).toBe(503);
    const json = (await res.json()) as { code: string };
    expect(json.code).toBe('embed_unavailable');
    expect(evaluateDecisionMock).not.toHaveBeenCalled();
  });

  it('per-key rate limit returns 429 after the cap is exhausted', async () => {
    // The route caps 20 / key / hour. Exhaust the bucket, then assert 429.
    let last: Response | undefined;
    for (let i = 0; i < 21; i++) {
      last = await POST(
        buildRequest(validBody({ requestId: `embed_req_${String(i).padStart(8, '0')}` })),
      );
    }
    expect(last?.status).toBe(429);
    expect(last?.headers.get('Retry-After')).toBeTruthy();
  });
});
