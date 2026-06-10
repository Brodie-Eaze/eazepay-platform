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
 * Four jobs at the edge, before any route handler or React Server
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
 *
 *  4. Tier fence. Job 2 only proves *a* session exists; this job reads
 *     WHICH session. Brand-scoped sessions — a brand demo preset
 *     (medpay/tradepay/coachpay) or a signed account cookie (always
 *     brand-scoped by construction) — are confined to their own
 *     `/v/<brand>` portal. Requests for any other authed path (the
 *     master/operator surface: /, /audit, /payouts, …) or a sibling
 *     brand's portal 302 home to `/v/<their brand>` — a useful landing,
 *     never operator chrome, never a 403 page. Master-tier sessions
 *     (real `eazepay_at`, or an operator-family demo preset) pass
 *     everywhere, including brand portals. The tier is derived from the
 *     HMAC-verified cookie payloads job 2 already checks — never from
 *     anything the client could forge.
 */

const PUBLIC_PATHS: ReadonlyArray<string> = [
  '/sign-in',
  '/welcome', // matches /welcome AND /welcome/<brand> — new-account password-set landing
  '/onboarding',
  '/forgot-password',
  '/create-account',
  '/help',
  '/apply', // consumer apply landing — external customers
  '/lenders', // public lender developer hub — prospective lenders preview the marketplace + endpoints
  '/docs', // public lender integration docs
  '/landing', // public per-vertical marketing landing pages (MedPay / TradePay / CoachPay)
  '/invoices/confirm', // recipient confirm/dispute page — token IS the credential, no session needed
  '/accept', // team-invite accept landing (/accept/<brand>?token=...)
  '/sales', // sales-team pitch decks (sales reps share links with prospects)
  '/medpay', // MedPay flow pages (Landing/Website/Checkout/Success/Onboarding)
  '/tradepay', // TradePay flow pages (Checkout/Onboarding)
  '/coachpay', // CoachPay flow pages (Checkout/Onboarding)
];

const isPublic = (pathname: string): boolean => {
  if (pathname.startsWith('/api/')) return true;
  if (pathname.startsWith('/_next/')) return true;
  if (pathname === '/favicon.ico' || pathname === '/robots.txt') return true;
  return PUBLIC_PATHS.some((p) => pathname === p || pathname.startsWith(p + '/'));
};

/**
 * Brand codes that have a `/v/<brand>` portal. Must stay aligned with
 * the allow-list in lib/account-cookie.ts (`readSignedAccountSession`
 * rejects any other brand at verify time) and the brand demo presets
 * minted by /app/api/auth/demo/route.ts.
 */
const BRAND_CODES = ['medpay', 'tradepay', 'coachpay'] as const;
type BrandCode = (typeof BRAND_CODES)[number];

function isBrandCode(value: string): value is BrandCode {
  return (BRAND_CODES as readonly string[]).includes(value);
}

/**
 * Operator-family demo presets — the full set our server will sign
 * that is NOT brand-scoped (see BodySchema in /app/api/auth/demo).
 * The tier fence fails CLOSED on anything outside this list and
 * BRAND_CODES: a verified preset we don't recognise is treated as no
 * session at all (307 to /sign-in), never as master. This removes the
 * latent escalation where a 4th brand added to the demo enum but
 * forgotten here would silently resolve to the full operator surface.
 */
const OPERATOR_PRESETS: ReadonlyArray<string> = [
  'master',
  'all',
  'admin',
  'operator',
  'viewer',
  'investor',
];

/**
 * Extract the `<brand>` segment from a brand-portal path
 * (`/v/<brand>` or `/v/<brand>/...`). Returns null for anything else —
 * including bare `/v` and `/v/` — so those fall through to the master
 * surface and get fenced like any other operator route.
 */
function brandPortalSegment(pathname: string): string | null {
  if (pathname !== '/v' && !pathname.startsWith('/v/')) return null;
  const segment = pathname.split('/')[2] ?? '';
  return segment.length > 0 ? segment : null;
}

type SessionTier = { kind: 'master' } | { kind: 'brand'; brand: BrandCode };

/**
 * Derive the session's tier from the cookie payloads the auth fence
 * already verified. Inputs are trusted by construction: the demo
 * preset and account brand only arrive here after HMAC verification,
 * and `eazepay_at` is only minted by the real backend login flow.
 *
 *  - Real session (`eazepay_at`): opaque backend access token with no
 *    edge-decodable scoping — treated as master-capable. Server-side
 *    actor resolution (`GET /v1/me`) remains the authority for
 *    fine-grained roles behind this fence.
 *  - Demo preset: the three brand presets are brand-scoped; the
 *    operator-family presets (OPERATOR_PRESETS) are master tier. A
 *    verified preset outside BOTH lists fails closed — it grants no
 *    tier at all, so the session check treats it as signed-out. That
 *    can only happen if the demo enum grows without this file being
 *    updated; the safe failure is a bounce to /sign-in, never the
 *    operator surface.
 *  - Account session: brand-scoped by construction (the cookie's brand
 *    field is allow-list validated at verify time) — never master.
 */
function resolveTier(input: {
  hasRealSession: boolean;
  demoPreset: string | null;
  accountBrand: BrandCode | null;
}): SessionTier | null {
  if (input.hasRealSession) return { kind: 'master' };
  if (input.demoPreset !== null && isBrandCode(input.demoPreset)) {
    return { kind: 'brand', brand: input.demoPreset };
  }
  if (input.demoPreset !== null && OPERATOR_PRESETS.includes(input.demoPreset)) {
    return { kind: 'master' };
  }
  // Unknown demo preset: fail closed — fall through to the account
  // cookie (if present) rather than granting master.
  if (input.accountBrand !== null) return { kind: 'brand', brand: input.accountBrand };
  return null;
}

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
  return process.env.DEMO_MODE_ENABLED !== 'false';
}

export async function middleware(req: NextRequest) {
  const { pathname, search } = req.nextUrl;

  const hasRealSession = Boolean(req.cookies.get('eazepay_at')?.value);
  // SEC-103/109: verify the demo cookie's HMAC signature before
  // trusting it as a session. A forged/expired cookie returns null
  // and is treated as no session — the user is bounced to /sign-in.
  // The verified preset is kept (not just its presence) because the
  // tier fence below needs to know brand preset vs operator-family.
  let demoPreset: string | null = null;
  if (demoCookieTrusted()) {
    const signed = req.cookies.get('eazepay_demo')?.value;
    if (signed) {
      const verified = await readSignedDemoPreset(signed);
      demoPreset = verified?.preset ?? null;
    }
  }
  // Real account-session cookie (set after a business completes
  // onboarding + password setup, or a teammate accepts an invite).
  // Verified the same way as the demo cookie — HMAC + embedded expiry.
  // The verified brand is kept for the tier fence: account sessions
  // are always brand-scoped, so the brand IS the tier.
  let accountBrand: BrandCode | null = null;
  const accountCookie = req.cookies.get(ACCOUNT_COOKIE.name)?.value;
  if (accountCookie) {
    const verified = await readSignedAccountSession(accountCookie);
    accountBrand = verified?.brand ?? null;
  }
  // Tier is resolved up-front and IS the session check: a cookie that
  // verifies but resolves to no tier (fail-closed unknown preset) is
  // treated as signed-out, not as a master-capable mystery session.
  const tier = resolveTier({ hasRealSession, demoPreset, accountBrand });
  const hasSession = tier !== null;

  if (!hasSession && !isPublic(pathname)) {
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

  // Tier fence (job 4). The fence above only asked "is there a
  // session?" — this asks "which one?". Brand-scoped sessions are
  // confined to their own portal: any authed path that is not
  // /v/<their brand> (the master surface, bare /v, or a sibling
  // brand's portal) bounces 302 to their portal home. Redirect, not
  // 403 — a partner who types /audit into the URL bar should land
  // somewhere useful, never on operator chrome or an error page.
  // Public paths are exempt so a brand session can still browse
  // /help, /docs and the marketing pages; /api/* stays exempt too —
  // route handlers own their own auth.
  if (hasSession && !isPublic(pathname)) {
    if (tier?.kind === 'brand' && brandPortalSegment(pathname) !== tier.brand) {
      const url = req.nextUrl.clone();
      url.pathname = `/v/${tier.brand}`;
      url.search = '';
      return NextResponse.redirect(url, 302);
    }
  }

  const requestHeaders = new Headers(req.headers);
  requestHeaders.set('x-pathname', pathname);
  const res = NextResponse.next({ request: { headers: requestHeaders } });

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
