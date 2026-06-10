import { describe, expect, it, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import { middleware } from './middleware';
import { signDemoPreset, _resetDemoCookieKeyCache } from './lib/demo-cookie';
import {
  signAccountSession,
  _resetAccountCookieKeyCache,
  ACCOUNT_COOKIE,
} from './lib/account-cookie';

/**
 * Middleware fence smoke tests.
 *
 * The middleware has three fence jobs: inject `x-pathname` on the RSC
 * request headers, bounce unauthed requests to `/sign-in?from=<safe-path>`,
 * and confine brand-scoped sessions to their own `/v/<brand>` portal.
 * SEC-008 closed an open-redirect vector in `from`; SEC-103 added HMAC
 * signature verification on the demo cookie so a forged value fails
 * the auth fence; the tier fence closed the hole where any brand
 * session (demo or account) could browse the master/operator surface.
 *
 * Note: `NextRequest` in vitest doesn't emit a real 302 — the Response
 * object carries the redirect target in its `Location` header.
 */

function unauthedRequest(url: string): NextRequest {
  return new NextRequest(url);
}

function realAuthedRequest(url: string): NextRequest {
  return new NextRequest(url, {
    headers: { cookie: 'eazepay_at=fake-access-token' },
  });
}

async function demoAuthedRequest(url: string, preset = 'medpay'): Promise<NextRequest> {
  const signed = await signDemoPreset(preset, 60);
  return new NextRequest(url, {
    headers: { cookie: `eazepay_demo=${signed}` },
  });
}

async function accountAuthedRequest(
  url: string,
  brand: 'medpay' | 'tradepay' | 'coachpay' = 'medpay',
): Promise<NextRequest> {
  const signed = await signAccountSession(
    { userId: 'user-1', brand, partnerId: 'partner-1' },
    60,
  );
  return new NextRequest(url, {
    headers: { cookie: `${ACCOUNT_COOKIE.name}=${signed}` },
  });
}

function forgedDemoRequest(url: string, fakeValue = 'medpay'): NextRequest {
  // why: a bare preset (pre-SEC-103 cookie shape) is what an attacker
  // would set if they didn't have the HMAC secret.
  return new NextRequest(url, {
    headers: { cookie: `eazepay_demo=${fakeValue}` },
  });
}

describe('partner-portal middleware', () => {
  beforeEach(() => {
    _resetDemoCookieKeyCache();
    _resetAccountCookieKeyCache();
    // account-cookie falls back to DEMO_COOKIE_SECRET when no dedicated
    // ACCOUNT_COOKIE_SECRET is set — the one test secret signs both.
    process.env.DEMO_COOKIE_SECRET = 'unit-test-secret-x'.padEnd(40, '_');
  });

  it('redirects unauthed /control-panel to /sign-in with from=/control-panel', async () => {
    const res = await middleware(unauthedRequest('http://localhost:3004/control-panel'));
    expect(res.status).toBe(307);
    const location = res.headers.get('location');
    expect(location).toBeTruthy();
    const u = new URL(location!);
    expect(u.pathname).toBe('/sign-in');
    expect(u.searchParams.get('from')).toBe('/control-panel');
  });

  it('SEC-008 — scheme-relative path (//evil.com) is normalised to /', async () => {
    const res = await middleware(unauthedRequest('http://localhost:3004//evil.com'));
    const u = new URL(res.headers.get('location')!);
    expect(u.pathname).toBe('/sign-in');
    expect(u.searchParams.get('from')).toBe('/');
  });

  it('SEC-008 — absolute URL in pathname normalises to /', async () => {
    const res = await middleware(unauthedRequest('http://localhost:3004/https://evil.com/path'));
    const u = new URL(res.headers.get('location')!);
    expect(u.pathname).toBe('/sign-in');
    expect(u.searchParams.get('from')).toBe('/https://evil.com/path');
  });

  it('preserves the query string in the from parameter', async () => {
    const res = await middleware(
      unauthedRequest('http://localhost:3004/control-panel?tab=invites'),
    );
    const u = new URL(res.headers.get('location')!);
    expect(u.searchParams.get('from')).toBe('/control-panel?tab=invites');
  });

  it('authed request to /control-panel passes through (no redirect)', async () => {
    const res = await middleware(realAuthedRequest('http://localhost:3004/control-panel'));
    expect(res.headers.get('location')).toBeNull();
    expect(res.headers.get('x-middleware-request-x-pathname')).toBe('/control-panel');
  });

  it('public paths are not gated (no auth required)', async () => {
    const signIn = await middleware(unauthedRequest('http://localhost:3004/sign-in'));
    expect(signIn.headers.get('location')).toBeNull();
    const apply = await middleware(unauthedRequest('http://localhost:3004/apply/medpay'));
    expect(apply.headers.get('location')).toBeNull();
  });

  it('/api/* and /_next/* are public (cookie-less RPC works)', async () => {
    const api = await middleware(unauthedRequest('http://localhost:3004/api/onboarding/invite'));
    expect(api.headers.get('location')).toBeNull();
    const nextAsset = await middleware(
      unauthedRequest('http://localhost:3004/_next/static/chunk.js'),
    );
    expect(nextAsset.headers.get('location')).toBeNull();
  });

  describe('SEC-103 — signed demo cookie enforcement', () => {
    it('valid signed demo cookie passes through', async () => {
      // why /v/medpay: this case asserts SEC-103 (valid signature =
      // session). The default `medpay` preset is brand-tier, so the
      // tier fence would bounce it off /control-panel — its own
      // portal is the pass-through surface. Tier behaviour itself is
      // covered in the tier-fence describe block below.
      const req = await demoAuthedRequest('http://localhost:3004/v/medpay');
      const res = await middleware(req);
      expect(res.headers.get('location')).toBeNull();
    });

    it('forged (unsigned) demo cookie fails auth fence and redirects to /sign-in', async () => {
      const req = forgedDemoRequest('http://localhost:3004/control-panel', 'master');
      const res = await middleware(req);
      expect(res.status).toBe(307);
      const u = new URL(res.headers.get('location')!);
      expect(u.pathname).toBe('/sign-in');
    });

    it('demo cookie signed with a different secret fails auth fence', async () => {
      const signed = await signDemoPreset('master', 60);
      _resetDemoCookieKeyCache();
      process.env.DEMO_COOKIE_SECRET = 'rotated-different-secret'.padEnd(40, '_');
      const req = new NextRequest('http://localhost:3004/control-panel', {
        headers: { cookie: `eazepay_demo=${signed}` },
      });
      const res = await middleware(req);
      expect(res.status).toBe(307);
    });
  });

  describe('tier fence — brand sessions confined to /v/<brand>', () => {
    it('brand demo session requesting a master path redirects to its portal', async () => {
      const req = await demoAuthedRequest('http://localhost:3004/audit', 'medpay');
      const res = await middleware(req);
      expect(res.status).toBe(302);
      const u = new URL(res.headers.get('location')!);
      expect(u.pathname).toBe('/v/medpay');
    });

    it('brand account session requesting a master path redirects to its portal', async () => {
      const req = await accountAuthedRequest('http://localhost:3004/payouts', 'tradepay');
      const res = await middleware(req);
      expect(res.status).toBe(302);
      const u = new URL(res.headers.get('location')!);
      expect(u.pathname).toBe('/v/tradepay');
    });

    it("brand session requesting another brand's portal redirects to its own", async () => {
      const req = await demoAuthedRequest('http://localhost:3004/v/tradepay/billing', 'medpay');
      const res = await middleware(req);
      expect(res.status).toBe(302);
      const u = new URL(res.headers.get('location')!);
      expect(u.pathname).toBe('/v/medpay');
    });

    it('brand session requesting bare /v (no brand segment) redirects to its own portal', async () => {
      const req = await accountAuthedRequest('http://localhost:3004/v', 'coachpay');
      const res = await middleware(req);
      expect(res.status).toBe(302);
      const u = new URL(res.headers.get('location')!);
      expect(u.pathname).toBe('/v/coachpay');
    });

    it('brand session inside its own portal passes through', async () => {
      const req = await accountAuthedRequest('http://localhost:3004/v/medpay/billing', 'medpay');
      const res = await middleware(req);
      expect(res.headers.get('location')).toBeNull();
      expect(res.headers.get('x-middleware-request-x-pathname')).toBe('/v/medpay/billing');
    });

    it('brand session can still browse public paths (no portal bounce)', async () => {
      const req = await demoAuthedRequest('http://localhost:3004/help', 'medpay');
      const res = await middleware(req);
      expect(res.headers.get('location')).toBeNull();
    });

    it('master demo session requesting a master path passes through', async () => {
      const req = await demoAuthedRequest('http://localhost:3004/control-panel', 'master');
      const res = await middleware(req);
      expect(res.headers.get('location')).toBeNull();
      expect(res.headers.get('x-middleware-request-x-pathname')).toBe('/control-panel');
    });

    it('master session may inspect a brand portal (/v/medpay passes)', async () => {
      const real = await middleware(realAuthedRequest('http://localhost:3004/v/medpay'));
      expect(real.headers.get('location')).toBeNull();
      const demo = await middleware(
        await demoAuthedRequest('http://localhost:3004/v/medpay', 'master'),
      );
      expect(demo.headers.get('location')).toBeNull();
    });

    it('no session → unchanged behaviour: master path still bounces to /sign-in, not a portal', async () => {
      const res = await middleware(unauthedRequest('http://localhost:3004/audit'));
      expect(res.status).toBe(307);
      const u = new URL(res.headers.get('location')!);
      expect(u.pathname).toBe('/sign-in');
      expect(u.searchParams.get('from')).toBe('/audit');
    });

    it('fail-closed: a verified demo preset outside both allow-lists grants NO tier (signed-out)', async () => {
      // Simulates the latent drift case: a hypothetical 4th brand added
      // to the demo enum but not to BRAND_CODES/OPERATOR_PRESETS in
      // middleware.ts. The cookie's HMAC verifies, but resolveTier must
      // fail closed — bounce to /sign-in, never master.
      const req = await demoAuthedRequest('http://localhost:3004/audit', 'newbrand');
      const res = await middleware(req);
      expect(res.status).toBe(307);
      const u = new URL(res.headers.get('location')!);
      expect(u.pathname).toBe('/sign-in');
      expect(u.searchParams.get('from')).toBe('/audit');
    });
  });
});
