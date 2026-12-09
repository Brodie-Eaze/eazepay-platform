# EazePay Platform — Elevate Gate Report
## Date: 2026-06-09 | Mode: DRY RUN (no changes made)

---

## Executive Summary

The EazePay Partner Portal has a genuinely strong design system and a well-structured feature surface across all five clusters — but every cluster is pre-production in the same way: real data has been replaced with compile-time constants, authentication is either absent or cosmetic, and PII (including Brodie's own email) is baked into the JS bundle. The single biggest opportunity is the partner-scoped home screen: the moment Alex or Jordan logs in and sees their own numbers in three seconds, the portal becomes a retention asset. The single biggest risk is shipping this surface to a lender doing due diligence before fixing the four auth/security gaps — CSRF-free demo escalation, client-side tenant isolation, open redirect bypass, and hardcoded audit actor — any one of which would kill a deal in an afternoon.

---

## Cluster Scorecards

| Cluster | Correctness | Robustness | Speed | Clarity | Delight | Elite Bar | OVERALL |
|---|---|---|---|---|---|---|---|
| Intelligence (Command Center + Insights) | 8 | 12 | 22 | 31 | 28 | 4 | 17 |
| Application Flow (Onboarding + Apply) | 18 | 22 | 55 | 35 | 42 | 14 | 28 |
| Brand Portal (/v/[brand]/*) | 38 | 42 | 61 | 55 | 32 | 25 | 42 |
| Money Ops (Invoices + Payouts + Settlements) | 12 | 8 | 38 | 41 | 22 | 9 | 22 |
| Auth + Developer Experience | 28 | 32 | 61 | 55 | 42 | 22 | 38 |
| Admin + Control Panel | 72 | 61 | 68 | 74 | 58 | 52 | 64 |
| **Platform Average** | **29** | **30** | **51** | **49** | **37** | **21** | **35** |

---

## Top 10 Recommendations (ranked by impact / effort)

**1 | Auth + DX | Fix the four Critical security holes (CSRF, MFA wire, KYB server gate, key rotation)**
The Leap: Three-line CSRF fix in `startDemo()` and `finish()`, MFA `useState` wire, `POST /api/onboarding/step` server call in `next()`, real `fetch` in `rotate()` and `revoke()` before state mutation. Demo goes from "attackable toy" to "deployable."
Impact: HIGH | Effort: LOW-MEDIUM (2-3 days)
Files: `sign-in/page.tsx`, `onboarding/page.tsx`, `api-keys/page.tsx`, `middleware.ts`, new `api/onboarding/step/route.ts`, new `api/partner/keys/[id]/rotate/route.ts`

---

**2 | Application Flow | Fix the silent catch block in `OnboardingWizard.submit()`**
The Leap: A single `router.push('/welcome/submitted')` inside a bare `catch {}` is creating ghost partners — enrolled in their own minds, absent from every database. Replace with an error state, a retry button, and a server-side idempotency key.
Impact: HIGH | Effort: LOW (45 minutes)
Files: `apps/portal/src/app/welcome/onboarding/index.tsx`

---

**3 | Intelligence | Role-aware portal bifurcation: partner home vs. operator intelligence**
The Leap: Middleware reads session role and routes partner sessions to `/v/[brand]` exclusively. `/master/*` routes require `tier === 'master'` — unreachable from a partner session, not just hidden. Alex's first screen is his own KPIs.
Impact: HIGH | Effort: MEDIUM (2-3 days)
Files: `middleware.ts`, `app/v/[brand]/page.tsx`, `app/master/` route guards, `lib/master-data.ts` (FK join replaces string match)

---

**4 | Money Ops | Label all synthetic data + add Demo Mode banner**
The Leap: Every page rendering synthesised data shows a persistent amber banner. Export buttons are disabled in demo mode or produce a watermarked file. Audit Trail is hidden until a real log endpoint exists. Stops fabricated data from reaching a lender or regulator.
Impact: HIGH (compliance) | Effort: LOW (30 minutes to 1 day)
Files: new `components/DemoBanner.tsx`, `reports/page.tsx`, `settlements/page.tsx`

---

**5 | Brand Portal | Move partner identity server-side**
The Leap: `currentPartnerForBrand()` reads from `getServerSession().merchantId`, not a hardcoded demo map. Every BFF route under `/api/v/[brand]/` gets an `assertOwnership(session, brand, partnerId)` guard. Eliminates CRITICAL-1, CRITICAL-4, and three HIGH findings simultaneously.
Impact: CRITICAL | Effort: HIGH (non-negotiable before production)
Files: `lib/partner-profile.ts`, `middleware.ts`, `lib/submitted-applications.ts` (delete cookie reader), every `app/api/v/[brand]/` route

---

**6 | Application Flow | Disambiguate provider vs. patient before any consent step**
The Leap: A two-card "Who are you?" gate before the disclaimer step routes dental practices to `/welcome/signup` before they ever see a personal soft-pull consent. Converts Maria's category of abandonment — misidentified user — into a completed partner onboarding.
Impact: HIGH | Effort: LOW
Files: `LandingStep` in all three apply pages, new `WhoAreYouGate` component

---

**7 | Intelligence | Wire real data: TanStack Query + BFF streaming**
The Leap: Every KPI card and chart subscribes to a real endpoint. Critical KPIs use 10-second `refetchInterval`. Skeleton states on first load. Error banner ("showing last cached values") on BFF failure rather than white screen.
Impact: HIGH | Effort: HIGH (3-5 days)
Files: `lib/api-client.ts`, `master/command-center/page.tsx`, `master/insights/page.tsx`, new `components/ErrorBoundary.tsx`, `master/layout.tsx`

---

**8 | Money Ops | Real persistence layer: replace localStorage with Postgres + authenticated API**
The Leap: Every invoice mutation hits `POST /v1/admin/invoices/generate`, `PATCH /v1/admin/invoices/:id`, `POST /v1/admin/invoices/:id/payments`. ACTOR comes from the auth session token, never from a compile-time constant. No audit trail is possible until this lands.
Impact: HIGH | Effort: HIGH (4-6 days) — blocks R3 through R12 in Money Ops
Files: `app/(master)/invoices/page.tsx`, `lib/billing-generator.ts`, `lib/invoicing.ts` — full rewrite to async API clients. New `apps/api/src/invoices/` module.

---

**9 | Brand Portal | Settlement drill-down: date, gross, fee rate, net, per-practice breakdown**
The Leap: Replace `BrandSettlementsRedirect` (which silently drops users on Applications) with a real settlements page. Timeline: date | gross | fee rate | fee amount | net | bank reference. "Next settlement" tile becomes "Jun 15 · $24,800 gross · -$868 fee (3.5%) · $23,932 net."
Impact: HIGH | Effort: MEDIUM (2-3 days)
Files: `app/v/[brand]/settlements/page.tsx`, new `lib/settlement-schedule.ts`, `app/v/[brand]/page.tsx`

---

**10 | Admin | Partner Health Score**
The Leap: Every partner row shows a 0-100 health score with a coloured ring and a one-line reason: "Score 43 — high chargeback rate, 2 overdue invoices, last login 18d ago." Pure derived computation from existing fields. One afternoon of work that reframes the Control Panel from a directory into a triage surface.
Impact: HIGH | Effort: LOW (one afternoon)
Files: new `lib/partner-health.ts`, `app/control-panel/page.tsx`, `app/control-panel/[partnerId]/page.tsx`

---

## Critical Findings (BREAK Phase — Things Broken Right Now)

**SEVERITY: CRITICAL**

| Severity | Finding | Where | Fix |
|---|---|---|---|
| CRITICAL | PII baked into JS bundle — `brodie@amalafinance.com.au`, `sarah.park@partner.test`, real public IPs (`64.207.4.12`, `108.171.130.45`) will ship in the Next.js client bundle | `lib/master-data.ts` | Replace all real emails with `operator_001@internal` pattern; replace IPs with RFC 5737 TEST-NET ranges (`192.0.2.x`, `198.51.100.x`); add CI grep that fails on `@` in lib files |
| CRITICAL | No server-side auth gate on `/master/*` routes — any partner who guesses the URL sees aggregate lender win rates and fair-lending compliance tables | `middleware.ts` | Add `matcher: ['/master/:path*']` with `requireRole('master')` check; `NextResponse.redirect('/403')` on failure |
| CRITICAL | CSRF-free demo escalation — `startDemo()` sends no CSRF header; sanctioned entity completes onboarding in browser | `sign-in/page.tsx`, `onboarding/page.tsx` | Add `X-CSRF-Token` header to `startDemo()` and `finish()`; CSRF token must not silently pass as empty string |
| CRITICAL | Client-side tenant isolation — `currentPartnerForBrand()` returns a hardcoded demo map; `BrandApplicationsPage` reads partner ID from a forgeable cookie in `useEffect` | `lib/partner-profile.ts`, `lib/submitted-applications.ts` | Session-bound `merchantId` server-side; delete `readCurrentPartnerIdFromDemoCookie()` |
| CRITICAL | Ghost applications — `catch {}` block routes to `/welcome/submitted` on any network error, including complete submission failure | `OnboardingWizard.submit()` | Error state + retry button + idempotency key on POST; never route to success on catch |
| CRITICAL | Fabricated FCRA consent — `score = charCode sum % 4` labels itself "Soft credit pull · FCRA permissible purpose." No pull occurs. Consent records are legally invalid. | `apply/medpay/page.tsx`, `tradepay`, `coachpay` | Replace hash engine with CRS Credit API call; wire real consent record schema; add `/api/prequal/soft-pull` server route |
| CRITICAL | Hardcoded ACTOR in financial audit trail — `brodie@amalafinance.com.au` is a compile-time constant in the invoice generator; no audit trail is possible | `lib/billing-generator.ts` | ACTOR must come from `getServerSession()` at call time, never from a constant |
| CRITICAL | Key rotation is a lie — `rotate()` and `revoke()` mutate React state only; old key lives forever on the server | `api-keys/page.tsx` | Wire `fetch('/api/partner/keys/{id}/rotate', ...)` before state mutation; server must invalidate the old key |

**SEVERITY: HIGH**

| Severity | Finding | Where | Fix |
|---|---|---|---|
| HIGH | Open redirect bypass — `safeRedirect()` string-matching guard has encoded-character bypass paths | `sign-in/page.tsx`, `middleware.ts` | Replace with construction-based approach: `new URL(raw, origin)` — reject if `url.origin !== base` |
| HIGH | Cross-tenant IDOR — `applicationsForPartner()` matches on free-text legal name string, not FK | `lib/master-data.ts` | Replace string match with `a.partnerId === partner.id`; requires schema migration adding `partnerId` FK |
| HIGH | Cleartext bank credentials — routing + account number serialized as plaintext JSON; comment says "never store in plaintext beyond MVP" — MVP is in production | `step-financial-profile.tsx`, `OnboardingWizard.submit()` | Field-level encryption using KMS-wrapped key before value leaves the browser; server stores ciphertext only |
| HIGH | Attribution poisoning — `?ref` query param goes straight to `saveSubmittedApp()` with no format check, no existence check, no server validation | All three apply pages | Server-side partner ID lookup; reject unknown refs; sanitize before any write |
| HIGH | No security headers — clickjackable, no CSP, no HSTS | `middleware.ts` | Add `X-Frame-Options: DENY`, `Strict-Transport-Security`, `Content-Security-Policy` before `return res` |
| HIGH | Synthetic data presented as real — CSV exports from Reports, Settlements, and Audit Trail contain fabricated numbers with no disclaimer | All Money Ops pages | `DemoBanner` component + export gating behind `DEMO_MODE` flag before any lender sees the portal |
| HIGH | Fabricated approval percentages — `likelihoodFor = (idx) => Math.max(40, 80 - idx * 10)` is display-order math presented as lender approval likelihood; countdown timer never expires anything | `OffersStep` all three apply pages | Remove countdown or wire to re-fetch; replace `likelihoodFor` with lender-supplied data or remove the field |

---

## The ONE THING Per Cluster

**Intelligence:** Build the partner-scoped home screen with real data. Everything else is operator infrastructure that Alex and Jordan will never see. The moment a partner logs in and reads "23 apps submitted · 68% approval · $42,800 funded · Next payout Jun 15 est. $2,840" in three seconds, the portal becomes sticky. The compliance analytics are genuinely impressive — they are just pointed at the wrong person.

**Application Flow:** Fix the catch block. Everything else in this codebase has a remediation path that takes days. This takes 45 minutes and it is currently creating ghost partners — people who believe they are enrolled and will never follow up because they think they are done. Fix it before the next sales call.

**Brand Portal:** Make the Applications page the home page. Jordan navigates directly to Applications every single visit because the dashboard gives her nothing actionable. The dashboard is a demo-call artifact. The orders list is the home screen. Everything else compounds off getting Jordan the right data on the first screen.

**Money Ops:** Ship the Demo Mode banner in 30 minutes, then make real persistence the only engineering priority. Every other Money Ops recommendation is blocked until financial state lives in Postgres and mutations go through authenticated API calls. The current surface must not be shown to a lender, a regulator, or a partner doing their first reconciliation — it will fail all three audiences in under five minutes.

**Auth + DX:** Ship the four Critical fixes before any other feature lands. The scoped key builder, passkeys, and webhook tester are the right direction — but they are all undermined if the demo endpoint has no CSRF, key rotation is a lie, and a sanctioned entity can complete onboarding in the browser. The DX surface is compelling enough to attract lender due diligence; that due diligence will find C-1 through C-4 in an afternoon.

**Admin + Control Panel:** Ship the Partner Health Score. One afternoon, one `lib/partner-health.ts` file, two column additions. It reframes the Control Panel from a flat directory into an operational triage surface. Every other Admin improvement — bulk actions, impersonation trigger, lender analytics — benefits from it immediately.

---

## Recommended First Sprint (1 Week)

These five changes have the highest return on focused solo-founder time. They are ordered by when they must land relative to each other.

**Day 1 (Monday) — PII strip + Demo Mode banner**
Effort: 2-3 hours total. No architecture required. Ships before anything else is shown to an external party.
- Strip `brodie@amalafinance.com.au` and real IPs from `lib/master-data.ts`
- Add `DemoBanner` component to all Money Ops and Intelligence pages
- Add CI grep rule catching `@` patterns in lib files
- Deliverable: portal is safe to demo to a lender without a compliance liability

**Day 1 (afternoon) — Fix the catch block**
Effort: 45 minutes. Zero dependencies.
- `OnboardingWizard.submit()`: replace bare `catch` with error state + retry button + idempotency key
- Deliverable: ghost partners stop being created immediately

**Day 2-3 — Auth gate + CSRF fixes (R-1 / R3)**
Effort: 2-3 days. Foundation for everything else.
- `middleware.ts`: add `/master/:path*` matcher with `requireRole('master')`
- `startDemo()` and `finish()`: add CSRF headers
- `rotate()` and `revoke()`: wire real server calls before state mutation
- `safeRedirect()`: replace string-matching with construction-based URL check
- Deliverable: no more unauthenticated master route access; no more CSRF-free demo escalation; key rotation is real

**Day 4-5 — Partner home screen with scoped KPIs (R4 Intelligence + subset of R2)**
Effort: 3 days (can start Day 4 while auth PRs are in review)
- `app/v/[brand]/page.tsx`: build partner home — 3-up KPI strip (submissions, approval rate, funded volume, next payout ETA), scoped to session `merchantId`
- Wire one real BFF endpoint: `GET /api/v/[brand]/partner-kpis` returning those four numbers from real data
- Add `ScopeIndicator` component: "Showing: [Partner Name] · [Brand] · June 2026" on every data-bearing page
- Deliverable: Alex logs in and sees his numbers in 3 seconds; portal is a retention asset, not a liability

**Day 5 — Partner Health Score (Admin)**
Effort: 1 afternoon. Pure computation, zero new data required.
- `lib/partner-health.ts`: `computeHealthScore(partner)` — derives 0-100 from existing fields
- Add score column + coloured ring to Control Panel list and partner detail header
- Deliverable: Control Panel becomes a triage surface; operator knows who needs attention without opening 40 profiles

---

## What's Actually Good

These are genuine strengths. Do not touch them.

**Design system consistency.** The teal/slate/violet token system, status pills, 3D card floats, and chip patterns are coherent across all five clusters. The visual language already reads as a Stripe-class product. The funnel chart drop-off coloring in Intelligence is genuinely good data visualization.

**Admin + Control Panel architecture.** At 64/100 overall and 72 on Correctness, the Admin panel is significantly ahead of the other clusters. Breadcrumbs, tabs, optimistic mutations, and the `PENDING INTEGRATION` badge with tooltip are all well-executed. This is the reference implementation for how the other clusters should be structured.

**The brand portal IA.** The `/v/[brand]/` route tree, the brand-scoped layout, and the Jordan persona's application workflow (filter tabs, `onlyMyInvites` toggle, the `PaymentLinksPage` invite flow) are the right abstractions. The structure is correct even though the data is fake and the security is client-side.

**The BFF pattern.** The `lib/api-client.ts` TanStack Query scaffolding, even though it isn't wired to real endpoints, establishes the right architectural boundary. Every recommendation builds on this pattern rather than replacing it.

**The MedPay landing calculator.** The amortization formula in `MedPayCalculator` is correct and already implemented. The irony is that the correct formula exists in the codebase and is not used in the offer cards (`OffersStep` does principal-only division). Copy it, do not rewrite it.

**The decline reason taxonomy.** The seven-code decline reason system with vertical-specific copy in `BrandInsightsPage` is sophisticated and commercially valuable. It should not be removed — it should be surfaced on the Applications table inline (one column, zero extra clicks) instead of buried in a page Jordan never visits.

**The webhook delivery log shape.** The deliveries table in Auth/DX has the right columns (event type, endpoint, response code, latency, timestamp). The Replay button just needs an `onClick`. The shape is correct.

---

## Branches to Create (when Brodie says go)

One branch per recommendation group. Each is independently mergeable.

```
fix/pii-strip-demo-banner
fix/catch-block-ghost-partners
fix/auth-gate-csrf-security-critical
fix/safeRedirect-open-redirect
fix/cross-tenant-fk-isolation
fix/bank-credentials-encryption
feature/partner-home-scoped-kpis
feature/real-data-tanstack-bff
feature/partner-insights-my-numbers
feature/partner-benchmark-cohort
feature/anomaly-detection-engine
feature/lender-route-optimizer
feature/forecast-funded-volume
feature/apply-whoami-gate
feature/apply-credit-bureau-integration
feature/apply-offer-amortization-fix
feature/apply-udaap-countdown-removal
feature/apply-save-resume
feature/apply-server-validation-mirror
feature/brand-portal-settlement-page
feature/brand-portal-decline-reason-column
feature/brand-portal-patient-status-link
feature/brand-portal-saved-filters
feature/brand-portal-merchant-insights-tab
feature/brand-portal-attention-tray
feature/money-ops-persistence-layer
feature/money-ops-settlement-invoice-crossref
feature/money-ops-accounting-export-dollars
feature/money-ops-audit-trail-real
feature/money-ops-invoice-state-machine
feature/money-ops-payout-detail-page
feature/money-ops-settlement-forecast
feature/money-ops-period-lock
feature/auth-passkey-magic-link
feature/auth-scoped-key-builder
feature/auth-webhook-tester
feature/auth-api-audit-log
feature/auth-security-headers
feature/admin-partner-health-score
feature/admin-command-palette
feature/admin-settlement-sub-merchant-rollup
feature/admin-bulk-actions
feature/admin-lender-analytics
feature/admin-impersonation-real
feature/admin-remittance-pdf
```
