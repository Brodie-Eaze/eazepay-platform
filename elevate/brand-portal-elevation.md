## ELEVATE — EazePay Brand Portal

---

### 1. Scores (0–100)

| Dimension | Score | Rationale |
|-----------|-------|-----------|
| Correctness | 38 | 4 CRITICAL security gaps (tenant isolation is client-side, IDOR, enumerable IDs, API bypass). The UI implies persistence for role changes and webhook saves that do not exist. Billing resolves the wrong partner. Settlement redirect is silent. |
| Robustness | 42 | Live-status polling has no circuit breaker, no exponential backoff. CSV export has no rate limit or server-side ownership re-check. Cookie-based partner scoping is forgeable. |
| Speed | 61 | BarChart + DonutChart are pure SVG with no memoisation. The polling interval (15s) fans out one fetch per visible row with no batching. No prefetch or SWR hints. |
| Clarity | 55 | Jordan's experience validates this: the dashboard is built for a credit analyst, not a dental office manager. The Insights page is institutionally dense. Settlement redirect silently drops the user on Applications with no explanation. |
| Delight | 32 | No push notifications, no saved filters, no settlement history with dates, no decline reason on the list, no patient status forwarding URL, no form memory. Jordan calls patients manually because the portal gives her nothing better. |
| Elite bar | 25 | Shopify's merchant portal would never show a raw partner ID in the footer of a form. Would never reset all form fields on successful submit. Would never show a "next settlement" tile with no date. |
| **OVERALL** | **42** | Structurally plausible shell. Security is pre-production only. UX is operator-facing, not merchant-facing. Feature set is quarter-complete. |

---

### 2. Ranked Recommendations

---

**REC-1 — Move partner identity server-side before any production data touches this portal**

*The Leap:* From "trust the cookie, scope on the client" to "JWT-bound merchantId, verified on every request."

*Current State:* `currentPartnerForBrand()` in `partner-profile.ts` returns a hardcoded `DEMO_PARTNER_BY_BRAND` map. `BrandApplicationsPage` reads `readCurrentPartnerIdFromDemoCookie()` in a `useEffect` and drops the result into React state. The BFF has no ownership assertion layer — `middleware.ts` passes all `/api/` routes as public.

*Impact:* Eliminates CRITICAL-1, CRITICAL-4, HIGH-3, HIGH-4, HIGH-5 in one architectural move. Without this, none of the UX improvements matter — you cannot show real partner data in a portal with client-side tenant scoping.

*Effort:* High (but non-negotiable before production)

*Files:*
- `lib/partner-profile.ts` — replace `DEMO_PARTNER_BY_BRAND` lookup with `getServerSession().merchantId`
- `middleware.ts` — remove the blanket `/api/` public pass-through; add `verifyPartnerOwnership(req, brand)` middleware factory
- `lib/submitted-applications.ts` — delete `readCurrentPartnerIdFromDemoCookie()`; partner comes from session only
- `app/v/[brand]/applications/page.tsx` — remove `useEffect` that writes `currentPartnerId` from cookie
- Every BFF route under `app/api/v/[brand]/` — add `assertOwnership(session, brand, partnerId)` guard

---

**REC-2 — Replace the dashboard home with a merchant-first action surface**

*The Leap:* From "impress a credit risk executive on a demo call" to "help Jordan close her morning review in 90 seconds."

*Current State:* The dashboard leads with 6 KPI tiles (useful but not actionable), two bar charts (volume over time — Jordan cannot act on this), and a credit mix donut (completely irrelevant to an office manager). The Recent Applications table shows 6 rows of 50+. Jordan has memorised that the dashboard is useless and navigates directly to Applications every visit.

*Impact:* Eliminates Jordan's top-3 complaint (#3). Reduces daily friction for every merchant. Transforms the portal from a reporting surface to a workflow surface. This is the Shopify principle — the home screen is a task list, not a KPI museum.

*Effort:* Medium

*What to build:*
- Replace the bottom-row donut + Recent Applications with a **"Needs your attention"** tray: applications that moved to `declined` since last login, applications stalled in `in_review` for 7+ days, any invoice past due
- Add a settlement ETA tile: "Next payout: $24,800 on Jun 15" (derive from settlement schedule config, not just "next settlement")
- Keep the 6 KPI tiles but add the comparison window label ("vs. last month") to every delta
- Remove the credit mix donut entirely from the merchant portal (keep it on master command center only)
- Make the Recent Applications table the full-width primary content, showing 20 rows with a decline-reason column inline

*Files:*
- `app/v/[brand]/page.tsx` — rebuild `BrandHomePage`
- New `lib/settlement-schedule.ts` — per-brand settlement calendar (15th and last business day is standard ISO)
- New `components/AttentionTray.tsx`

---

**REC-3 — One-click patient link with form memory and persistent send history**

*The Leap:* From "fill out 8 fields, watch them reset on success, check if the patient clicked by calling them" to "type a name, tap send, see exactly where they are in the funnel."

*Current State:* `PaymentLinksPage` resets all form fields on successful `Mint financing link`. The "Recent invites you have sent" table shows `lastSeenAt: 'no activity yet'` permanently because the demo data never sets `lastSeenAt`. The SMS button does nothing on desktop. The `salespersonEmail` field defaults to a hardcoded test email (`sales@partner.test`) that Jordan sees every day. There is no persistence across sessions.

*Impact:* Eliminates Jordan's top-3 complaint (#implied — the "last activity: no activity yet" row is the most demoralising UX on the page). Reduces the cost of minting 3-5 patient links per day (Jordan's primary workflow) by ~60%.

*Effort:* Medium

*What to build:*
- After successful mint, preserve `loanAmount` and `purpose` fields (only clear consumer name/email/phone). Jordan sends the same procedure type repeatedly in a day.
- Wire `lastSeenAt` — the invite store should set it on every status transition. Display "opened 4m ago" or "not yet opened."
- Add a "Consumer clicked" badge that appears when the consumer opens the link, without requiring Jordan to poll manually
- Show the SMS button only on mobile (detect `navigator.userAgent`), or replace with a "Copy SMS text" button on desktop that copies the message to clipboard for Jordan to paste into her practice management system
- Lock the `salespersonEmail` field once Clerk lands; until then, pre-fill from `ACCOUNT_COOKIE` not the hardcoded demo constant
- Rate-limit client-side: disable the "Mint" button for 3 seconds after submission (addresses MEDIUM-4)

*Files:*
- `app/v/[brand]/send-link/page.tsx` — form reset logic, field preservation, SMS/desktop detection
- `lib/consumer-invites-store.ts` — set `lastSeenAt` on status transitions
- `app/api/v/[brand]/consumer-invites/route.ts` — add rate limiting header check

---

**REC-4 — Settlement drill-down with date, amount, and fee breakdown**

*The Leap:* From "I see $24,800 pending, no idea when or how fees were calculated" to "I see a ledger line per settlement with date, gross, fee deduction, and net."

*Current State:* `BrandSettlementsRedirect` silently redirects to Applications. The dashboard tile says "next settlement" with no date. `MerchantBillingPage` shows invoices but cannot be reconciled against the KPI tile because the fee breakdown is not visible there either. Jordan manually cross-references the portal KPI against her bank statement every month-end.

*Impact:* Eliminates Jordan's top-3 complaint (#1 — the loudest one). Settlement transparency is the single most-requested feature in every ISO/merchant survey. This is table stakes for Shopify's "Finances" tab.

*Effort:* Medium

*What to build:*
- Replace `BrandSettlementsRedirect` with a real `BrandSettlementsPage`
- A timeline of settlement events: date | gross funded | fee rate | fee amount | net paid | bank reference
- "Next settlement" tile on the dashboard becomes: "Jun 15 · $24,800 gross · −$868 fee (3.5%) · $23,932 net"
- Link each settlement row to the applications that composed it (the funded deals in that period)
- No real data wiring needed for demo — generate from `BRAND_SNAPSHOTS` + settlement schedule

*Files:*
- `app/v/[brand]/settlements/page.tsx` — replace redirect with real page
- New `lib/settlement-schedule.ts`
- `app/v/[brand]/page.tsx` — update pending payout tile with computed settlement date

---

**REC-5 — Decline reason column on Applications table, inline without click-through**

*The Leap:* From "click into every declined application individually to find out why" to "scan the table, see which declines are actionable."

*Current State:* The `ApplicationRow` type has `status` but no `declineReason` field. Jordan has multiple declines per week. Each requires a click. `BrandInsightsPage` has a rich decline reason taxonomy (7 codes with vertical copy) but it is on the wrong page — Jordan never visits Insights because it reads like a bank's credit policy manual.

*Impact:* Directly addresses Jordan's top-3 complaint (#2). Reduces per-decline investigation from 2 clicks to 0. Surfaces actionable declines (e.g., "treatment plan unverified — re-queue to clinic admin") vs. terminal ones ("FICO below floor") so Jordan knows whether to follow up.

*Effort:* Low-Medium

*What to build:*
- Add `declineReason?: string` to `ApplicationRow` (type + master data)
- In the `BrandApplicationsPage` DataTable columns, replace the redundant "Partner" column (Jordan IS the partner) with a "Decline reason" column that renders only when `status === 'declined'`, shows the human-readable label, and is empty for non-declined rows
- Add a "Re-queue" CTA next to actionable decline reasons (e.g., `treatment_plan_unverified`, `enrollment_unverified`) — a single button that opens a confirmation and calls `/api/v/[brand]/applications/[id]/requeue`

*Files:*
- `lib/master-data.ts` — add `declineReason` to `ApplicationRow` type and seed data
- `app/v/[brand]/applications/page.tsx` — swap "Partner" column for "Decline reason" column
- New `app/api/v/[brand]/applications/[id]/requeue/route.ts`

---

**REC-6 — Replace the Insights page with a merchant-readable version**

*The Leap:* From "a credit risk console written for a compliance officer" to "three numbers Jordan actually cares about."

*Current State:* `BrandInsightsPage` renders vintage delinquency heatmaps, APR histograms with industry median annotations, lender SLA p95 times, policy version status pills, and Reg B § 1002 reason codes. Jordan opens it, understands nothing, and never returns. The compliance banner says "AAN latency p95 = 18.4 days (Reg B 30-day window)" — Jordan does not know what AAN means.

*Impact:* Reduces cognitive load. Stops implying Jordan has responsibilities she does not have. Makes the portal feel like it was built for her.

*Effort:* Medium

*What to build:*
- Create two tabs: "My summary" (merchant view) and "Credit analytics" (gated to Admin/Compliance role)
- "My summary" shows: approval rate this month vs. last month, average days to fund, your top decline reason in plain language ("7 of your patients were declined because their FICO score was below the lender's minimum — consider referring them to [specific lender] which accepts 580+"), funded volume trend (6 bars)
- "Credit analytics" tab contains the existing institutional content, gated behind a role check
- Remove all Reg B / policy version language from the merchant-visible tab entirely

*Files:*
- `app/v/[brand]/insights/page.tsx` — add role-gated tab structure
- New `components/MerchantSummaryPanel.tsx`

---

**REC-7 — Patient status forwarding URL**

*The Leap:* From "Jordan gets front desk calls asking for application status → Jordan manually checks the portal → Jordan calls the patient back" to "Jordan sends one URL, patient self-serves."

*Current State:* There is no patient-facing status surface. The consumer invite flow mints an application link but once the application is submitted, the consumer has no way to check status. Jordan gets these calls daily at the front desk.

*Impact:* Eliminates a category of Jordan's daily interruptions. This is a 10-minute build on top of the existing invite infrastructure.

*Effort:* Low

*What to build:*
- Add a "Share status link" button to each funded/approved/in_review application row in the Applications table
- The link routes to `/status/[token]` — a public, read-only page showing the application's current stage in plain language ("Your financing is approved — your provider will be in touch") without exposing FICO, lender, or PII
- Token is derived from `application.id` + HMAC (reuse the `readSignedDemoPreset` pattern)

*Files:*
- New `app/status/[token]/page.tsx`
- New `lib/status-token.ts`
- `app/v/[brand]/applications/page.tsx` — add "Share" button to row actions

---

**REC-8 — Saved filters + persistent filter state**

*The Leap:* From "re-apply the same filter every single morning" to "Jordan's last filter is remembered."

*Current State:* `BrandApplicationsPage` stores `tab`, `query`, and `onlyMyInvites` in local React state that resets on every navigation. Jordan filters to `in_review` every morning and has to re-apply it each visit.

*Impact:* Eliminates a repeated daily friction. Low effort, high perceived quality signal. This is a Shopify-level detail — their saved views are a core merchant productivity feature.

*Effort:* Low

*What to build:*
- Persist `tab` + `query` to `localStorage` keyed by `brand` + `partnerId` on every change
- Restore on mount before the first render (initialise `useState` with a function that reads from localStorage)
- Add a "Save this view" button that names the current filter set and pins it as a chip above the table (max 3 saved views)

*Files:*
- `app/v/[brand]/applications/page.tsx` — `useState` initialisers + `useEffect` to persist

---

**REC-9 — Fix the silent settlements redirect**

*The Leap:* From "user clicks Settlements, ends up on Applications with no explanation" to "user understands what happened and where to find what they need."

*Current State:* `BrandSettlementsRedirect` calls `redirect()` with no toast, no banner, no URL parameter. Jordan has experienced this confusing redirect and has no idea why it happened.

*Effort:* Trivial

*What to build:*
- Pass `?from=settlements` to the redirect target
- In `BrandApplicationsPage`, detect `searchParams.from === 'settlements'` and render a one-time dismissible banner: "Settlement history has moved — funded applications below show the deals that have paid out. For invoice detail, see Billing."

*Files:*
- `app/v/[brand]/settlements/page.tsx` — add query param to redirect
- `app/v/[brand]/applications/page.tsx` — add `from` banner

---

**REC-10 — Date formatting consistency and ISO date display fix**

*The Leap:* From "DD/MM/YYYY on the dashboard, raw ISO string in the Applications table" to a consistent, human-readable date everywhere.

*Current State:* `BrandHomePage` uses `fmtDateDDMMYYYY()`. `BrandApplicationsPage` columns render `a.date` as a raw ISO string (`2026-05-12`). Two pages, two formats, both wrong for a US-market product (should be `May 12` or `May 12, 2026`).

*Effort:* Trivial

*Files:*
- `app/v/[brand]/applications/page.tsx` — apply `fmtDateDDMMYYYY` or a shared `fmtDateShort` util to the date column
- New `lib/formatters.ts` — extract both date formatters into a shared module, used by both pages

---

### 3. The One Thing

**Make the Applications page the home page.**

Jordan has told you — three separate ways — that she navigates directly to Applications every single visit because the dashboard gives her nothing she can act on. The dashboard is a demo-call artifact, not a merchant tool. Until the security architecture is correct and the settlement/notification features are built, the single highest-leverage change is: when Jordan lands at `/v/medpay`, she should see her application list with the attention tray, the decline reasons, and the settlement ETA — not a donut chart.

Everything else on this list compounds off that. The dashboard as it stands actively subtracts trust — Jordan has learned that EazePay shows her things she does not understand. Shopify's merchant home screen is the orders list. Not a chart of GMV trend. The orders list.
