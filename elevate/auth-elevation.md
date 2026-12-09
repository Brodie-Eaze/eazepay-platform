## Auth + Developer Experience — ELEVATE

---

### 1. Scores (Now)

| Dimension | Score | Rationale |
|---|---|---|
| Correctness | 28 | C-1 through C-4 are show-stoppers: CSRF-free demo escalation, non-functional MFA, cosmetic KYB, client-only key rotation — none of these pass a security review |
| Robustness | 32 | `eazepay_at` checked by existence only; all `/api/` routes are unconditionally public; open redirect guard has encoded-char bypass; legacy auth path has no rate limit |
| Speed | 61 | Sign-in flow is fast; no unnecessary round trips; onboarding multi-step is client-state so snappy — but no optimistic updates on key generation |
| Clarity | 55 | Form layout is clean; error states are visible; but MFA toggle does nothing, KYB button label "Run KYB checks" implies work that never happens, demo tiles have no visual distinction from real auth |
| Delight | 42 | Brand picker tiles are a genuinely clever pattern; stats panel is strong; but no passkey prompt, no magic link fallback, no inline key-copy with one-click, no webhook tester, no scoped key builder |
| Elite bar | 22 | Stripe-level: passkeys for primary auth, scoped keys with fine-grained permissions UI, inline webhook signature tester, real-time audit log stream, key-usage sparklines. None present. |
| **OVERALL** | **38** | Strong visual shell, critically broken security core, developer tooling is mockup-only |

---

### 2. Ranked Recommendations

---

#### R-1 — Fix the four Critical security holes before any DX work ships
**The Leap:** The demo/onboarding surface goes from "attackable toy" to "actually deployable."

**Current State:** `startDemo()` sends no CSRF header. The MFA input has no `value` binding. KYB/Agreement `next()` are pure client state increments with no server round-trip. `rotate()` and `revoke()` mutate React state only — the old key lives forever on the server.

**Impact:** Without fixing these, every DX improvement ships on a compromised foundation. A prospective lender running Burp Suite during due diligence will kill the deal.

**Effort:** Low-Medium (2–3 days). The CSRF fix is a three-line addition to `startDemo()` and `finish()`. MFA fix is wiring `useState` + including the code in the POST body. KYB/Agreement gates require adding a `POST /api/onboarding/step` server call in `next()`. Key rotation/revocation requires adding `fetch('/api/partner/keys/{id}/rotate', ...)` before the state mutation.

**Files to change:**
- `apps/partner-portal/app/(auth)/sign-in/page.tsx` — add CSRF header to `startDemo()`
- `apps/partner-portal/app/(auth)/onboarding/page.tsx` — add CSRF header to `finish()`, add server call in `next()` for kyb/agreement steps
- `apps/partner-portal/app/(portal)/api-keys/page.tsx` — wire `fetch` in `rotate()` and `revoke()`
- `apps/partner-portal/middleware.ts` — replace `if (pathname.startsWith('/api/')) return true` with an explicit allowlist
- New: `apps/partner-portal/app/api/onboarding/step/route.ts`
- New: `apps/partner-portal/app/api/partner/keys/[id]/rotate/route.ts`
- New: `apps/partner-portal/app/api/partner/keys/[id]/revoke/route.ts`

---

#### R-2 — Passkey-first auth with magic link fallback (replace password as primary)
**The Leap:** A fintech partner portal authenticating with username + password in 2026 signals low security maturity to every lender doing due diligence. Passkeys remove the credential-stuffing surface entirely and ship as the sign-in default — password becomes the legacy fallback.

**Current State:** Password-only. MFA is rendered but non-functional (C-2). No SSO. No magic link.

**What Stripe does:** Passkey prompt on every device that supports it, with silent fallback to email magic link, then SMS OTP as last resort. Password is hidden behind "sign in another way." Hardware key (YubiKey) support for admin roles.

**Impact:** Eliminates C-2, H-5, M-4, L-4 in one move. The credential-stuffing surface for both auth paths disappears. Lender trust signal is immediate — "we use passkeys" is a one-line compliance talking point.

**Effort:** Medium (3–5 days). Use `@simplewebauthn/browser` + `@simplewebauthn/server`. The sign-in form adds a "Sign in with passkey" primary button; the email+password form moves below a "Use password instead" link. Magic link is a `POST /api/auth/magic-link` that emails a signed, one-use, 15-minute token.

**Files to change:**
- `apps/partner-portal/app/(auth)/sign-in/page.tsx` — passkey button + magic link CTA
- New: `apps/partner-portal/app/api/auth/passkey/register/route.ts`
- New: `apps/partner-portal/app/api/auth/passkey/authenticate/route.ts`
- New: `apps/partner-portal/app/api/auth/magic-link/route.ts`
- `apps/partner-portal/lib/account-cookie.ts` — extend session to carry auth method (`passkey` | `magic_link` | `password`) for audit log

---

#### R-3 — Scoped key builder with permission matrix UI
**The Leap:** "API key" becomes a first-class security primitive that partners understand, not a string they copy and forget. Stripe's key UX is the bar: you name the key, check the scopes you need, and the key is issued with exactly that blast radius.

**Current State:** `generate()` creates a key client-side with `Date.now().toString(36)` as the ID (M-5), no scope selection UI, no environment confirmation modal, no secret reveal flow.

**What Stripe does:**
1. Click "Create restricted key"
2. Name the key (required)
3. Permission matrix — resource rows (Applications, Offers, Webhooks, Audit Log, Invoices) × permission columns (None / Read / Write)
4. Modal with the raw secret shown once, copy button with "I've saved this" confirmation before dismiss
5. Key card shows: name, prefix, scopes as pills, environment badge, created-at, last-used-at with sparkline of daily call volume, created-by user

**Impact:** Eliminates M-5. Gives partners the minimum-privilege posture that compliance teams require. Transforms the API keys page from a mock into a real DX surface.

**Effort:** Medium (3–4 days for UI + server wires).

**Files to change:**
- `apps/partner-portal/app/(portal)/api-keys/page.tsx` — replace `generate()` stub with modal + permission matrix + one-time reveal flow
- New: `apps/partner-portal/components/api-keys/CreateKeyModal.tsx` — scope matrix, name field, env selector
- New: `apps/partner-portal/components/api-keys/KeyRevealModal.tsx` — one-time secret display with copy + confirmation gate
- `apps/partner-portal/app/api/partner/keys/route.ts` (POST) — server generates ID + secret, hashes secret, persists with scopes
- `packages/shared-types/src/api-key-scopes.ts` — canonical scope enum (`applications:read`, `applications:write`, `offers:read`, `webhooks:manage`, `audit:read`)

---

#### R-4 — Inline webhook tester + signature verifier
**The Leap:** The verification code snippet is already shown (good). The leap is making it interactive — partners paste their endpoint URL, click "Send test event," see the raw request/response and whether the signature verified, without leaving the portal.

**Current State:** Static `CodeBlock` showing the verify function. Replay button in the deliveries table is an unwired `<Button>` with no `onClick` (M-3).

**What Stripe does:** "Send test webhook" drawer — pick event type, pick API version, send to any URL or the registered endpoint, see full request headers + body + response + timing + signature pass/fail inline. CLI equivalent: `stripe listen --forward-to localhost:3000`.

**Implementation path:**
- Wire the Replay button: `onClick={() => handleReplay(d.id)}` → `POST /api/partner/webhooks/replay` with the delivery ID and idempotency key
- Add "Send test event" button on the endpoint card → drawer with event type picker + destination URL
- Add a signature verification sandbox: paste the three headers + body + your secret → shows computed vs received HMAC, pass/fail, decoded timestamp, nonce uniqueness check

**Impact:** Resolves M-3. Reduces partner integration time by a day (no need to set up ngrok + local server just to see a real payload). Directly increases activation rate for partners who self-serve.

**Effort:** Low-Medium (2 days).

**Files to change:**
- `apps/partner-portal/app/(portal)/webhooks/page.tsx` — wire Replay onClick, add test drawer
- New: `apps/partner-portal/components/webhooks/TestEventDrawer.tsx`
- New: `apps/partner-portal/components/webhooks/SignatureVerifierSandbox.tsx`
- New: `apps/partner-portal/app/api/partner/webhooks/replay/route.ts`
- New: `apps/partner-portal/app/api/partner/webhooks/test/route.ts`

---

#### R-5 — Real-time API key audit log with filter + export
**The Leap:** Every key call becomes visible in the portal. Partners can answer "which key made that bad call at 2am?" in 10 seconds instead of filing a support ticket.

**Current State:** `revoke()` flashes "audit logged" but no log exists. `rotate()` flashes "old key disabled in 60s grace window" but nothing is sent. No audit log page exists.

**What Stripe does:** Request log under Developers → Logs. Filter by key, endpoint, status, date range. Click any request to see: key prefix, IP, user-agent, request headers/body (redacted), response, duration, whether it matched an idempotency key. CSV export. Webhook attempt log is a sub-view of the same surface.

**Implementation path:**
- Every API key request writes to an append-only `api_key_audit_log` table: `(id, key_id, endpoint, method, status, ip, user_agent, duration_ms, idempotency_key, ts)`
- Audit log page in the portal: infinite scroll table, filter bar (key, status 2xx/4xx/5xx, date range), expandable row for full request detail
- CSV export: `GET /api/partner/audit-log?format=csv`
- Key cards on the API keys page get a "View log" link that pre-filters to that key

**Impact:** Eliminates the "audit logged" lie in the toast. Gives partners the observability signal that security-conscious lenders require. Converts "support ticket to EazePay" into "self-serve in portal."

**Effort:** Medium-High (4–5 days, mostly the log ingestion pipeline and the query/filter UI).

**Files to change:**
- New: `apps/partner-portal/app/(portal)/audit-log/page.tsx`
- New: `apps/partner-portal/components/audit-log/AuditLogTable.tsx`
- New: `apps/partner-portal/app/api/partner/audit-log/route.ts`
- `apps/partner-portal/app/(portal)/api-keys/page.tsx` — add "View log" link on each key card, wire actual `fetch` calls in `rotate()` / `revoke()` (extends R-1)
- New: `packages/db/migrations/003_api_key_audit_log.sql`

---

#### R-6 — Fix `safeRedirect()` open redirect with URL-normalization approach
**The Leap:** Replace the denylist string-matching guard (which has encoded-char bypass paths per H-1) with a construction-based approach that is correct by definition.

**Current State:**
```typescript
if (!raw.startsWith('/')) return '/';
if (raw.startsWith('//')) return '/';
if (raw.includes('://')) return '/';
return raw;
```

**The fix:**
```typescript
function safeRedirect(raw: string | null | undefined): string {
  if (!raw || typeof raw !== 'string') return '/';
  try {
    // Construct a full URL using the current origin as base.
    // If raw is an absolute URL (https://evil.com), new URL() succeeds
    // with origin = evil.com — we reject it.
    // If raw is a relative path (/dashboard), new URL() uses window.location.origin
    // and the resulting origin matches — we keep only the pathname + search + hash.
    const base = typeof window !== 'undefined' ? window.location.origin : 'https://placeholder.invalid';
    const url = new URL(raw, base);
    if (url.origin !== base) return '/';
    return url.pathname + url.search + url.hash;
  } catch {
    return '/';
  }
}
```
Apply the same logic server-side in middleware using `new URL(raw, req.nextUrl.origin)`.

**Impact:** Closes H-1 including all encoded-character variants. One-time fix, no ongoing maintenance.

**Effort:** Low (30 minutes).

**Files to change:**
- `apps/partner-portal/app/(auth)/sign-in/page.tsx` — replace `safeRedirect()`
- `apps/partner-portal/middleware.ts` — apply same construction in the `safeFrom` block

---

#### R-7 — Security headers in middleware (CSP, HSTS, X-Frame-Options)
**The Leap:** The portal goes from "clickjackable credential harvest target" to passing a basic security header scan.

**Current State:** `middleware.ts` constructs `res` with `NextResponse.next()` and returns it with no security headers (L-3).

**Minimum set to add to `res` before return:**
```typescript
res.headers.set('X-Frame-Options', 'DENY');
res.headers.set('X-Content-Type-Options', 'nosniff');
res.headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
res.headers.set('Strict-Transport-Security', 'max-age=63072000; includeSubDomains; preload');
res.headers.set(
  'Content-Security-Policy',
  "default-src 'self'; script-src 'self' 'nonce-{nonce}'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; connect-src 'self' https://api.eazepay.com; frame-ancestors 'none';"
);
```
The nonce for inline scripts requires threading through Next.js middleware → RSC — use `next/headers` `nonce()` helper or a custom header.

**Impact:** Closes L-3. Passes Mozilla Observatory B+ or better. Removes the clickjacking attack surface.

**Effort:** Low (2–3 hours for headers, 1 day to wire CSP nonce through RSC if strict mode needed).

**Files to change:**
- `apps/partner-portal/middleware.ts` — add header block before `return res`
- `apps/partner-portal/next.config.ts` — add `headers()` export as belt-and-suspenders for static routes

---

### 3. The One Thing

**Ship R-1 (the four Critical fixes) before any other feature lands.**

The scoped key builder, passkeys, webhook tester, and audit log are the right direction — but every one of them is undermined if the demo endpoint has no CSRF protection, key rotation is a lie, and a sanctioned entity can complete onboarding in the browser. The DX surface is compelling enough to attract lender due diligence; that due diligence will find C-1 through C-4 in an afternoon. Fix the core, then build up.
