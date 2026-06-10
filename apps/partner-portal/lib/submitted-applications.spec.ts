import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { submitApplicationToApi } from './submitted-applications';

/**
 * Application identity-join regression suite.
 *
 * The load-bearing invariant: `submitApplicationToApi` must AWAIT the
 * POST to /api/v/<brand>/applications and hand back the DB-minted
 * `applications.id` (UUID). Before the fix the call was fire-and-forget
 * and the UUID was discarded, so a lender webhook keyed on that UUID had
 * nothing on the client to attach to — the application loop was severed.
 *
 * These tests pin: (1) the UUID is returned on 201, (2) the request body
 * still carries the `requestId` idempotency key, (3) a duplicate POST is
 * reported, (4) 503 degrades (localStorage fallback) without surfacing an
 * error, and (5) hard failures return an `error` the apply page surfaces.
 */

const BASE_INPUT = {
  brand: 'medpay' as const,
  partnerId: 'p_helio',
  refQuery: 'p_helio',
  consumerFirst: 'Jane',
  consumerLast: 'Doe',
  consumerEmail: 'jane@example.com',
  consumerPhone: '5551234567',
  amountCents: 2_000_000,
  tier: 'prime' as const,
  selectedLender: 'U.S. Bank',
  requestId: 'app_local_deadbeefcafef00d',
};

const REAL_UUID = '8f1d2e3a-4b5c-6d7e-8f90-a1b2c3d4e5f6';

function mockFetch(impl: (url: string, init: RequestInit) => Response): typeof fetch {
  return vi.fn(async (url: unknown, init?: unknown) =>
    impl(String(url), (init ?? {}) as RequestInit),
  ) as unknown as typeof fetch;
}

describe('submitApplicationToApi — application identity join', () => {
  beforeEach(() => {
    // The function early-returns when `window` is absent (SSR guard); the
    // browser path is what we exercise here.
    (globalThis as { window?: unknown }).window = {};
  });

  afterEach(() => {
    delete (globalThis as { window?: unknown }).window;
    vi.restoreAllMocks();
  });

  it('returns the DB-minted UUID on a 201 insert', async () => {
    globalThis.fetch = mockFetch(
      () =>
        new Response(JSON.stringify({ id: REAL_UUID, duplicate: false }), {
          status: 201,
          headers: { 'content-type': 'application/json' },
        }),
    );

    const result = await submitApplicationToApi(BASE_INPUT);

    expect(result).toEqual({ status: 'ok', applicationId: REAL_UUID, duplicate: false });
  });

  it('preserves the requestId idempotency key in the POST body', async () => {
    let sentBody: unknown;
    globalThis.fetch = mockFetch((_url, init) => {
      sentBody = JSON.parse(String(init.body));
      return new Response(JSON.stringify({ id: REAL_UUID }), { status: 201 });
    });

    await submitApplicationToApi(BASE_INPUT);

    expect(sentBody).toMatchObject({ requestId: 'app_local_deadbeefcafef00d', brand: 'medpay' });
  });

  it('posts to the brand-scoped write endpoint', async () => {
    let calledUrl = '';
    globalThis.fetch = mockFetch((url) => {
      calledUrl = url;
      return new Response(JSON.stringify({ id: REAL_UUID }), { status: 201 });
    });

    await submitApplicationToApi({ ...BASE_INPUT, brand: 'tradepay' });

    expect(calledUrl).toBe('/api/v/tradepay/applications');
  });

  it('reports a duplicate when the idempotency key matched a prior POST', async () => {
    globalThis.fetch = mockFetch(
      () => new Response(JSON.stringify({ id: REAL_UUID, duplicate: true }), { status: 201 }),
    );

    const result = await submitApplicationToApi(BASE_INPUT);

    expect(result).toEqual({ status: 'ok', applicationId: REAL_UUID, duplicate: true });
  });

  it('degrades (no error) when the DB is unprovisioned (503)', async () => {
    globalThis.fetch = mockFetch(
      () =>
        new Response(JSON.stringify({ code: 'db_unavailable' }), {
          status: 503,
        }),
    );

    const result = await submitApplicationToApi(BASE_INPUT);

    expect(result).toEqual({ status: 'degraded', reason: 'db_unavailable' });
  });

  it('returns an error on a non-2xx that is not 503', async () => {
    globalThis.fetch = mockFetch(
      () => new Response('bad request', { status: 400 }),
    );

    const result = await submitApplicationToApi(BASE_INPUT);

    expect(result.status).toBe('error');
    if (result.status === 'error') {
      expect(result.httpStatus).toBe(400);
    }
  });

  it('returns an error on a network failure', async () => {
    globalThis.fetch = vi.fn(async () => {
      throw new Error('offline');
    }) as unknown as typeof fetch;

    const result = await submitApplicationToApi(BASE_INPUT);

    expect(result).toEqual({ status: 'error', httpStatus: null, detail: 'network_error' });
  });

  it('returns an error when the server omits the application id', async () => {
    globalThis.fetch = mockFetch(
      () => new Response(JSON.stringify({ duplicate: false }), { status: 201 }),
    );

    const result = await submitApplicationToApi(BASE_INPUT);

    expect(result.status).toBe('error');
    if (result.status === 'error') {
      expect(result.detail).toBe('missing_application_id');
    }
  });
});
