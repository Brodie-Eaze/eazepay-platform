import { NextResponse, type NextRequest } from 'next/server';
import { mintCsrfToken, setCsrfCookie, CSRF_CONSTANTS } from './lib/csrf.js';
import { readSignedDemoPreset } from './lib/demo-cookie.js';
import { readSignedAccountSession, ACCOUNT_COOKIE } from './lib/account-cookie.js';
import { assertProdEnv } from './lib/env.js';

// Boot-time env validation. Runs once at module-load (when Next.js
// evaluates this module on worker start). In production, throws if any
// REQUIRED secret is missing — Railway's health check fails, the deploy
// stays unhealthy, and traffic continues hitting the previous revision.
// In dev, surfaces warnings but keeps the placeholder secrets working.
// See lib/env.ts for the failure-mode catalog.
assertProdEnv();

/**
 * Three jobs at the edge, before any route handler or React Server
 * Component runs:
 *
 *  1. Inject `x-pathname` on the request headers so server components
 *     can read it (used for nav highlighting). Setting headers on
 *     `request` inside `NextResponse.next` propagates them to the RSC
 *     request — that's what `headers()` in app/* reads.
 *
 *  2. Auth fence. Protected routes require either a real session
 *     (`eazepay_at`) or a demo session (`eazepay_demo`). No cookie →
 *     302 to `/sign-in?from=<encoded path>` so the form can bounce
 *     them back where they came from after authenticating.
 *
 *  3. CSRF cookie mint. On any GET to an authenticated path, set the
 *     `eazepay_csrf` cookie if missing so the page-side fetch helper
 *     can echo it into the `X-CSRF-Token` header on state-changing
 *     calls. See lib/csrf.ts for the threat model and the
 *     state-changing route wrappers that enforce verification.
 */

const PUBLIC_PATHS: ReadonlyArray<string> = [
  '/sign-in',
  '/welcome', // matches /welcome AND /welcome/<brand> — new-account password-set landing
  '/onboarding',
  '/forgot-password',
  '/create-account',
  '/help',
  '/apply', // consumer apply landing — external customers
  '/embed', // merchant embed: /embed docs page + /embed/prequal iframe page (no session; iframe is the PII boundary)
  '/lenders', // public lender developer hub — prospective lenders preview the marketplace + endpoints
  '/docs', // public lender integration docs
  '/landing', // public per-vertical marketing landing pages (MedPay / TradePay / CoachPay)
  '/invoices/confirm', // recipient confirm/dispute page — token IS the credential, no session needed
  '/accept', // team-invite accept landing (/accept/<brand>?token=...)
  '/sales', // sales-team pitch decks (sales reps share links with prospects)
  '/platform', // public platform overview pages (/platform/flow gallery, etc.)
  '/medpay', // MedPay flow pages (Landing/Website/Checkout/Success/Onboarding)
  '/tradepay', // TradePay flow pages (Checkout/Onboarding)
  '/coachpay', // CoachPay flow pages (Checkout/Onboarding)
  // Sprint E — trust signals. Four naked public surfaces that prospective
  // lenders / GMs land on before the demo. Status polls observability,
  // security spells out compliance posture, changelog proves shipping
  // cadence, api-docs renders integration surface. None require a cookie.
  '/status',
  '/security-overview', // public compliance posture (the authed /security 2FA page is unchanged)
  '/changelog',
  '/api-docs',
];

/**
 * `/api/*` allowlist — every other `/api/*` path flows through the
 * auth fence below. Task #41 / SEC-001: pre-fix this function returned
 * `true` for ALL `/api/*` paths, which let an anonymous attacker GET
 * `/api/admin/audit` and read the full platform audit log. The narrow
 * allowlist captures exactly the routes that legitimately must be
 * cookie-less:
 *
 *   - `/api/health` — Railway / load-balancer health probe; no cookies
 *   - `/api/integrations/<provider>/webhook` — partner-pushed events,
 *     authenticated via HMAC signature on the request body, not cookies
 *   - `/api/v1/applications` (POST only, root path) — public consumer
 *     intake; the BFF rate-limits + idempotency-keys this surface
 *   - `/api/auth/*` and `/api/account/*` — sign-in / sign-up endpoints;
 *     these need to work without an existing session by definition
 *   - `/api/onboarding/invite/[token]` — token IS the credential
 *   - `/api/onboarding/submit` — public new-business signup landing
 *   - `/api/applications/consent` — consumer FCRA consent capture
 *   - `/api/v/<brand>/consumer-invites/[token]` — token IS the credential
 *
 * Anything not on this list and starting with `/api/` falls through to
 * the session-required branch — same fence the page routes use.
 */
const API_PUBLIC_PREFIXES: ReadonlyArray<string> = [
  '/api/health',
  '/api/auth/',
  '/api/account/',
  '/api/applications/consent',
  '/api/onboarding/invite/',
  '/api/onboarding/submit',
  // Merchant embed soft-pull prequal. Authenticated by a merchant PUBLIC
  // key (pk_*) on the body + per-key rate limit, NOT a session cookie —
  // the consumer driving the embed iframe is not signed in. CORS is
  // handled in the route handler.
  '/api/embed/prequal',
];

function isPublicApi(pathname: string): boolean {
  if (API_PUBLIC_PREFIXES.some((p) => pathname === p || pathname.startsWith(p))) return true;
  // Webhook routes — `/api/integrations/<provider>/webhook` (HMAC-auth'd
  // on the body, not the cookie). Match exactly that shape, not any
  // path that happens to contain 'webhook'.
  if (/^\/api\/integrations\/[^/]+\/webhook(\/.*)?$/.test(pathname)) return true;
  // Public consumer intake — `POST /api/v1/applications` (no sub-paths).
  // The submit + offers sub-routes go through partner-session checks
  // in their own handlers.
  if (pathname === '/api/v1/applications') return true;
  // Brand consumer-invite token redemption — `/api/v/<brand>/consumer-invites/<token>`
  if (/^\/api\/v\/[^/]+\/consumer-invites\/[^/]+/.test(pathname)) return true;
  return false;
}

const isPublic = (pathname: string): boolean => {
  if (pathname.startsWith('/api/')) return isPublicApi(pathname);
  if (pathname.startsWith('/_next/')) return true;
  if (pathname === '/favicon.ico' || pathname === '/robots.txt') return true;
  /* Static asset extensions from /public are served by Next.js as
   * top-level paths (e.g. /flow-screenshots/01.png). The middleware
   * runs on every request, so without this bypass every PNG/SVG/JS
   * loaded from /public 307-redirects to /sign-in, which silently
   * breaks images on any public marketing page. */
  if (/\.(png|jpg|jpeg|gif|svg|webp|avif|ico|css|js|map|woff2?|ttf|otf|mp4|webm)$/i.test(pathname))
    return true;
  return PUBLIC_PATHS.some((p) => pathname === p || pathname.startsWith(p + '/'));
};

/**
 * Whether to honour an `eazepay_demo` cookie as a session. We default
 * to trusting demo cookies everywhere because the brand portal tiles
 * on the sign-in page are the primary way prospective MedPay /
 * TradePay / CoachPay partners explore the platform before formal
 * onboarding, and no live consumer money is flowing today. Operators
 * can hard-disable by setting `DEMO_MODE_ENABLED=false` — the cookie
 * setter in /app/api/auth/demo/route.ts honours the same flag, so a
 * forged cookie hitting a hardened deployment fails both layers.
 */
function demoCookieTrusted(): boolean {
  // P0-6 / P1-9: opt-in, not opt-out. Pre-fix this defaulted to ON when
  // DEMO_MODE_ENABLED was absent; a production deploy with no env var set
  // would honour demo cookies. Hard-block in production; require explicit
  // =true elsewhere so the default posture is always demo-off.
  if (process.env.NODE_ENV === 'production') return false;
  return process.env.DEMO_MODE_ENABLED === 'true';
}

export async function middleware(req: NextRequest) {
  const { pathname, search } = req.nextUrl;

  const hasRealSession = Boolean(req.cookies.get('eazepay_at')?.value);
  // SEC-103/109: verify the demo cookie's HMAC signature before
  // trusting it as a session. A forged/expired cookie returns null
  // and is treated as no session — the user is bounced to /sign-in.
  let hasDemoSession = false;
  if (demoCookieTrusted()) {
    const signed = req.cookies.get('eazepay_demo')?.value;
    if (signed) {
      const verified = await readSignedDemoPreset(signed);
      hasDemoSession = verified !== null;
    }
  }
  // Real account-session cookie (set after a business completes
  // onboarding + password setup, or a teammate accepts an invite).
  // Verified the same way as the demo cookie — HMAC + embedded expiry.
  let hasAccountSession = false;
  const accountCookie = req.cookies.get(ACCOUNT_COOKIE.name)?.value;
  if (accountCookie) {
    const verified = await readSignedAccountSession(accountCookie);
    hasAccountSession = verified !== null;
  }
  const hasSession = hasRealSession || hasDemoSession || hasAccountSession;

  if (!hasSession && !isPublic(pathname)) {
    // API callers want a JSON 401, not an HTML redirect. SEC-001:
    // anonymous hits on `/api/admin/*` previously returned 200 with the
    // full audit log; they now return a problem-details 401 here at
    // the edge so the route handler never runs.
    if (pathname.startsWith('/api/')) {
      return NextResponse.json(
        {
          type: 'about:blank',
          title: 'Unauthorized',
          status: 401,
          code: 'not_signed_in',
        },
        { status: 401 },
      );
    }
    const url = req.nextUrl.clone();
    url.pathname = '/sign-in';
    // Only round-trip relative paths through `from`. An absolute URL or
    // a scheme-relative path here would let a phishing site craft a
    // sign-in link that redirects to an attacker-controlled host after
    // login. We re-validate at the form layer too.
    const safeFrom =
      pathname.startsWith('/') && !pathname.startsWith('//') ? pathname + search : '/';
    url.search = `?from=${encodeURIComponent(safeFrom)}`;
    return NextResponse.redirect(url);
  }

  const requestHeaders = new Headers(req.headers);
  requestHeaders.set('x-pathname', pathname);
  const res = NextResponse.next({ request: { headers: requestHeaders } });

  // SEC-212 — sensitive paths must not be cached by intermediaries.
  // Session-bearing + per-tenant + admin routes carry identity-tied or
  // org-scoped payloads. A shared corporate proxy / mis-configured CDN
  // / browser back-button cache holding a 200 from these endpoints
  // would replay the cached body to a second viewer on the same hop.
  // `no-store` forbids storage entirely.
  const sensitivePathPrefixes = [
    '/api/account',
    '/api/admin',
    '/api/v/',
    '/api/auth',
    '/v/', // brand-portal pages render per-tenant data inside the brand path
  ];
  if (sensitivePathPrefixes.some((p) => pathname.startsWith(p))) {
    res.headers.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.headers.set('Pragma', 'no-cache');
    res.headers.set('Expires', '0');
  }

  // Mint a CSRF token cookie if missing. We do this on every GET
  // (public OR authenticated) so the cookie is already present when
  // the React tree renders a form. State-changing routes — including
  // the unauthenticated sign-in POST — verify the echoed
  // X-CSRF-Token header against this cookie.
  //
  // Skip non-GET/HEAD methods and internal Next prefetch requests so
  // the cookie isn't churned on every navigation. Skip /api/ routes
  // too because their responses are JSON; the cookie is meant to ride
  // along with HTML page loads.
  const isReadMethod = req.method === 'GET' || req.method === 'HEAD';
  const isApi = pathname.startsWith('/api/');
  const hasCsrfCookie = Boolean(req.cookies.get(CSRF_CONSTANTS.cookieName)?.value);
  if (isReadMethod && !isApi && !hasCsrfCookie) {
    setCsrfCookie(res, mintCsrfToken());
  }

  return res;
}

export const config = {
  matcher: ['/((?!_next/static|_next/image|favicon.ico).*)'],
};
