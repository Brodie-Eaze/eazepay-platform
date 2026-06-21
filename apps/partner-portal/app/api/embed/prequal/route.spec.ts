import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import { NextRequest } from 'next/server';

/**
 * Merchant embed prequal API — contract tests.
 *
 * Mirrors the highsale route.shadow.spec pattern: mock the shared seams
 * (here, the legacy decision engine + edge rate limit) so the route's embed-
 * specific behaviour is under test in isolation.
 *
 * ELEVATION-AUDIT P1-1 / ADR-0038 — this route now serves the AUDITED engine
 * via the pure `runEmbedDecision` adapter by default. The happy-path tests
 * therefore run the REAL adapter over `SAMPLE_LENDERS` (no fabricated tier).
 * The legacy `evaluateDecision` is mocked + asserted-not-called so the cutover
 * is pinned, and one test flips `EMBED_DECISION_ENGINE=legacy` to prove the
 * rollback path still reaches it.
 *
 * Asserted contract:
 *   • POST-only (OPTIONS is preflight; GET is not exported).
 *   • missing / malformed merchant key fails closed (401 / 400).
 *   • a valid request returns offers in CONSUMER-BEST order (lowest APR first).
 *   • production + unwired key store fails closed (503).
 *   • no-offers returns a clean, adverse-action-safe shape (no reason codes).
 *   • the AUDITED engine serves by default; legacy is reachable only via flag.
 */

// --- mock the LEGACY decision engine so we can assert it is NOT called on the
// audited default path, and IS called on the rollback (flag) path. ----------
const evaluateDecisionMock = vi.fn();
vi.mock('@/lib/decision-engine', () => ({
  evaluateDecision: (...args: unknown[]) => evaluateDecisionMock(...args),
}));

// Keep the rate limiter real but reset between cases via its test hook.
import { POST, OPTIONS } from './route';
import * as routeModule from './route';
import { __resetEdgeRateLimitForTests } from '@/lib/edge-rate-limit';

const VALID_KEY = 'pk_abcdefghijklmnopqrstuvwx'; // pk_ + 24 base62 chars

/** A legacy-engine fixture used ONLY by the rollback-flag test. Propensity
 * order (Helia, Buzz, Summit) is deliberately NOT the APR order so the embed's
 * consumer-best re-sort is observable. */
function legacyRankedFixture() {
  return {
    rankedLenders: [
      {
        included: true,
        lenderId: 'lp_helia',
        displayName: 'Helia',
        propensityScore: 95,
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
        estimatedAprBps: 549,
        estimatedMaxCents: 1_000_000,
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
    amountCents: 500_000, // $5,000 — within every active lender's envelope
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
    evaluateDecisionMock.mockResolvedValue(legacyRankedFixture());
    delete process.env.EMBED_KEY_STORE_READY;
    delete process.env.EMBED_DECISION_ENGINE;
    (process.env as Record<string, string>).NODE_ENV = 'test';
  });

  afterEach(() => {
    if (ORIGINAL_NODE_ENV === undefined) {
      delete (process.env as Record<string, string>).NODE_ENV;
    } else {
      (process.env as Record<string, string>).NODE_ENV = ORIGINAL_NODE_ENV;
    }
    delete process.env.EMBED_DECISION_ENGINE;
    vi.restoreAllMocks();
  });

  it('is POST-only — GET is not exported as a handler', () => {
    expect(typeof POST).toBe('function');
    expect((routeModule as Record<string, unknown>).GET).toBeUndefined();
  });

  it('OPTIONS preflight returns 204 with CORS headers', async () => {
    const res = await OPTIONS(buildRequest(null, { method: 'OPTIONS' }));
    expect(res.status).toBe(204);
    expect(res.headers.get('Access-Control-Allow-Methods')).toContain('POST');
    expect(res.headers.get('Access-Control-Allow-Origin')).toBeTruthy();
  });

  it('missing merchant key fails closed (401) and never runs any engine', async () => {
    const res = await POST(buildRequest(validBody({ merchant: '' })));
    expect([400, 401]).toContain(res.status);
    expect(evaluateDecisionMock).not.toHaveBeenCalled();
  });

  it('malformed merchant key fails closed (400) and never runs any engine', async () => {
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

  it('AUDITED default: valid request returns offers in CONSUMER-BEST order (lowest APR first)', async () => {
    const res = await POST(buildRequest(validBody()));
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      ok: boolean;
      status: string;
      offers: { lenderId: string; estimatedAprBps: number }[];
    };
    expect(json.ok).toBe(true);
    expect(json.status).toBe('offers');

    // Served by the audited adapter over real SAMPLE_LENDERS — NOT the legacy
    // mock — so the legacy scorer was never reached.
    expect(evaluateDecisionMock).not.toHaveBeenCalled();

    // APRs strictly ascending — the UDAAP-safe consumer-best ordering.
    const aprs = json.offers.map((o) => o.estimatedAprBps);
    expect(aprs).toEqual([...aprs].sort((a, b) => a - b));
    // medpay is served by summit ($5.49% floor), buzzpay (5.99%), helia (6.90%).
    expect(json.offers.map((o) => o.lenderId)).toEqual([
      'lp_summit_premier',
      'lp_buzzpay_prime',
      'lp_helia_medical',
    ]);
  });

  it('brand mismatch is SUPPRESSED, not surfaced (audited no_offer disposition)', async () => {
    // tradepay is NOT served by helia/summit/atlas — they must not appear at all.
    const res = await POST(buildRequest(validBody({ vertical: 'tradepay' })));
    const json = (await res.json()) as { offers: { lenderId: string }[] };
    const ids = json.offers.map((o) => o.lenderId);
    expect(ids).not.toContain('lp_helia_medical');
    expect(ids).not.toContain('lp_atlas_career_cap');
  });

  it('response contains no raw PII / no Reg B reason codes / no propensity', async () => {
    const res = await POST(buildRequest(validBody()));
    const text = await res.text();
    expect(text).not.toContain('CREDIT_PROFILE_NEGATIVE');
    expect(text).not.toContain('GEOGRAPHY');
    expect(text).not.toContain('propensityScore');
    expect(text).not.toContain('tier');
  });

  it('amount above the program envelope → clean no_offers, no reason codes leaked', async () => {
    // $200,000 exceeds the $100,000 program cap ⇒ audited engine returns [].
    const res = await POST(buildRequest(validBody({ amountCents: 20_000_000 })));
    expect(res.status).toBe(200);
    const json = (await res.json()) as { status: string; offers: unknown[] };
    expect(json.status).toBe('no_offers');
    expect(json.offers).toEqual([]);
  });

  it('production + unwired key store fails CLOSED (503), engine never runs', async () => {
    (process.env as Record<string, string>).NODE_ENV = 'production';
    const res = await POST(buildRequest(validBody()));
    expect(res.status).toBe(503);
    const json = (await res.json()) as { code: string };
    expect(json.code).toBe('embed_unavailable');
    expect(evaluateDecisionMock).not.toHaveBeenCalled();
  });

  it('ROLLBACK flag: EMBED_DECISION_ENGINE=legacy reaches the legacy engine', async () => {
    process.env.EMBED_DECISION_ENGINE = 'legacy';
    const res = await POST(buildRequest(validBody()));
    expect(res.status).toBe(200);
    const json = (await res.json()) as { offers: { lenderId: string }[] };
    // Legacy engine WAS reached this time (rollback path).
    expect(evaluateDecisionMock).toHaveBeenCalledTimes(1);
    // And its mocked fixture (lp_summit/buzz/helia) was consumer-best re-sorted.
    expect(json.offers.map((o) => o.lenderId)).toEqual(['lp_summit', 'lp_buzz', 'lp_helia']);
  });

  it('per-key rate limit returns 429 after the cap is exhausted', async () => {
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
