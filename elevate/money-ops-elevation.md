# ELEVATE — Money Ops: EazePay Partner Portal
### "How would Stripe build settlement + invoicing for an ISO partner portal?"

---

## 1. SCORES (NOW)

| Dimension | Score | Rationale |
|---|---|---|
| **Correctness** | 12 | P0-1 through P0-5 are live. Hardcoded actor, client-only state, fake exported data. Math is wrong on its own static numbers. |
| **Robustness** | 8 | No persistence, no server validation, no state machine. Any browser clear wipes financial state. |
| **Speed** | 38 | UI renders fast because nothing is real. At production data volume the synchronous main-thread sort is a cliff. |
| **Clarity** | 41 | Layout language is clean. Information architecture is wrong — settlements buried under Applications, finance persona ignored entirely. |
| **Delight** | 22 | The visual polish is present. The product betrays the user the moment they try to close their books. Pat's experience is 9 manual steps with zero tooling support. |
| **Elite bar** | 9 | Stripe Dashboard, Plaid Portal, and Square's partner reports all solve this correctly. This surface doesn't yet qualify as a financial tool. |
| **OVERALL** | 22 | Promising shell. Structurally broken for its stated purpose. |

---

## 2. RANKED RECOMMENDATIONS

### R1 — Replace Client-Side State with a Real Persistence Layer
**The Leap:** Every invoice mutation, generation event, and payment record hits a server endpoint and is stored in Postgres. No financial state lives in the browser.

**Current State:** `runGenerate()` writes to `localStorage` via `readInvoiceOverrides()`. Refresh in a second browser = nothing. There is no API call anywhere in the billing flow. The ACTOR constant is a compile-time string.

**Impact:** Eliminates P0-1 and P0-2 simultaneously. No audit trail is possible, no multi-user billing ops is possible, and no investor or compliance review survives until this lands.

**Effort:** High (4–6 days). Requires: `POST /v1/admin/invoices/generate`, `PATCH /v1/admin/invoices/:id`, `POST /v1/admin/invoices/:id/payments`, server-side auth token extraction for ACTOR, Postgres schema for `invoices` + `invoice_overrides` + `payments`.

**Files:** `apps/portal/app/(master)/invoices/page.tsx`, `lib/billing-generator.ts`, `lib/invoicing.ts` — all require full rewrite to async API clients. Add `apps/api/src/invoices/` module.

---

### R2 — Settlement Data Pipeline: Real API, Real Math
**The Leap:** The Settlements page fetches from `GET /v1/admin/settlements?partnerId=&from=&to=` and renders live data. KPI totals are computed server-side from the same rows. The export emits dollars (not cents), with a fee-rate column, in CSV (not TSV).

**Current State:** `const settlements: Settlement[]` is a hardcoded const. The "Export reconciliation" button downloads this fabricated array. The MTD KPI ($37,493) does not sum from the visible rows ($181,860 in visible service fees alone — off by ~5x). The reconciliation health KPI is the string `"100%"`.

**Impact:** Eliminates P0-3, P0-4. Eliminates P1-2. Makes the export non-fiction. This is the single biggest trust issue with a finance director persona — if Pat exports data and it doesn't match her bank statement on the first reconciliation, she churns and tells every other practice manager she knows.

**Effort:** High (3–5 days for API + migration). The settlement write path likely already exists at the MiCamp integration layer; this is a read surface.

**Files:** `apps/portal/app/(master)/settlements/page.tsx` — replace static array with `useSWR('/v1/admin/settlements')`, add server-side KPI aggregation endpoint, replace TSV export with dollar-formatted CSV including a `fee_rate_pct` column.

---

### R3 — Settlement-to-Invoice Reconciliation Bridge
**The Leap:** Every settlement row has a "View invoice →" link that opens the Billing workspace pre-scoped to that period. Every invoice has a "Settlement periods covered" section listing the weekly settlement IDs that drove the fee computation. A shared `periodId` query parameter syncs state across both surfaces.

**Current State:** Settlements and Invoices are two completely disconnected surfaces. The "Bill this period →" link always navigates to the current month, period-blind. Pat must manually correlate settlement rows to invoices by reading date strings.

**Impact:** Eliminates WALK friction item 4. Cuts Pat's monthly close from 9 manual steps to 4. This is the feature Pat would call her accountant to describe if it existed.

**Effort:** Medium (2–3 days). Primarily URL parameter plumbing + a `settlementIds[]` field on the invoice schema. No new pages required.

**Files:** `app/(master)/settlements/page.tsx` (add link with `?periodId=`), `app/(master)/invoices/page.tsx` (read `periodId` from searchParams and pre-navigate), invoice API schema (add `settlementIds` array).

---

### R4 — Accounting-Ready Export: Dollars, GL Codes, Journal Entry Format
**The Leap:** The export dropdown offers: (a) CSV in dollars with columns `period`, `gross_usd`, `fee_usd`, `net_usd`, `fee_rate_pct`, `gl_gross`, `gl_fee_expense`, `gl_net_deposit`, `status`, `settlement_date`; (b) a QuickBooks IIF template; (c) the existing raw TSV for API consumers. A "Connect to QuickBooks" OAuth button in Settings pushes settlements automatically on each paid event.

**Current State:** Single TSV export, values in raw cents (e.g. `1212400000`), no GL codes, no dollar formatting, no accounting system integration of any kind. Pat divides by 100 in Excel every month.

**Impact:** Addresses every WALK integration gap. QuickBooks Online has 7M+ SMB customers. The moment this works, it becomes a sales talking point: "closes books automatically." Directly addressable by the finance director persona.

**Effort:** Medium-High (3–4 days for CSV + XLSX; 5–7 days for QBO OAuth). The CSV fix is a 30-minute change. The OAuth integration is a product milestone.

**Files:** `app/(master)/settlements/page.tsx` (replace `exportRecon()`), add `lib/accounting-export.ts`, add `app/api/integrations/quickbooks/` OAuth handler.

---

### R5 — Replace Fake Audit Trail with a Real Append-Only Log
**The Leap:** Every mutation (invoice generate, send, void, payment record, override) writes a signed event to an append-only `audit_log` table. The Audit Trail report fetches from `GET /v1/admin/audit-log`. Events are immutable. The UI shows real actor emails (from the auth session, never hardcoded), real timestamps, real targets.

**Current State:** The entire audit trail is `Math.random()` seeded by a hash. "Manual PII unmask (SSN last4)" and "Master operator impersonated partner" are synthesised. `brodie@amalafinance.com.au` is hardcoded in `INITIAL_SCHEDULES` and appears in fabricated audit events. During a SOC2 Type II review or an FCRA audit, presenting this surface would be a material finding.

**Impact:** Eliminates P2-1 and P2-2. Required for SOC2 readiness (CC7.2, CC7.3). Required before showing the portal to any lender or compliance officer.

**Effort:** Medium (2–3 days). The audit log table schema is simple. The write hooks attach to the same API layer R1 creates. The Reports surface becomes a read view over real data.

**Files:** Add `db/migrations/create_audit_log.sql`, add audit middleware in `apps/api/src/middleware/audit.ts`, update `app/(master)/reports/page.tsx` to replace the `AuditTrailReport` synthesis with a real fetch.

---

### R6 — Invoice State Machine with Server Enforcement
**The Leap:** Invoice status transitions — `draft → sent → disputed | paid → void` — are enforced server-side. `void` requires a reason. A `paid` invoice cannot be voided without a reversal record. The UI reflects the current server state; mutations that violate the state machine return a 409 with a human-readable reason.

**Current State:** All state is client-side localStorage. An invoice can be voided, the localStorage cleared, and the same invoice regenerated. There is no "paid → cannot void" guard. The double-billing vector (P2-3) is structural.

**Impact:** Eliminates P2-3. Prerequisite for collecting real money — no lender or partner signs an ISO agreement without a documented invoice dispute process.

**Effort:** Medium (2 days for API state machine + UI integration). The state diagram is well-understood; it's implementation work, not design work.

**Files:** Add `apps/api/src/invoices/state-machine.ts`, update `PATCH /v1/admin/invoices/:id/status` to validate transitions, update `MonthlyBillingTab` to handle 409 responses.

---

### R7 — Fix the Payouts Redirect: Build the Payout Detail Surface
**The Leap:** `/payouts/:partnerId` renders a per-partner payout history — gross, fee, net, status, settlement date, linked invoice. The Reports > Payout Schedule links work. The back button works.

**Current State:** `/payouts` unconditionally calls `redirect('/invoices')`. Any link to `/payouts/:partnerId` silently drops the user on `/invoices` with no context. Pressing Back creates an infinite redirect loop (P0-5).

**Impact:** Eliminates P0-5. The Payout Schedule report currently generates useless `<Link href="/payouts/:partnerId">` anchors. Finance directors drilling into a partner's payout history hit a wall.

**Effort:** Low-Medium (1–2 days). The data model is already present in the Payout Schedule report. The page is a filtered view of settlements scoped to one partner.

**Files:** Replace `app/(master)/payouts/page.tsx` with a redirect to `/settlements?view=payouts`; add `app/(master)/payouts/[partnerId]/page.tsx` as the real detail surface.

---

### R8 — Per-Practice (Sub-Merchant) Settlement Breakdown
**The Leap:** Settlement rows expand to show per-location (sub-merchant) gross/fee/net. The monthly view groups weekly rows into a collapsible monthly summary. Pat sees: Practice A — gross $X, fee $Y, net $Z; Practice B — gross $X, fee $Y, net $Z; Monthly total — gross $X, fee $Y, net $Z.

**Current State:** All settlement data is partner-aggregate. Pat has 5 practices. She has no way to know which practice generated which volume. The export is equally aggregate. This is the single most blocking gap for multi-location partners (the entire MedPay vertical).

**Impact:** Addresses WALK "I Can't Believe This Isn't There" #1. Unlocks the finance director persona entirely. Required for any partner with more than one location.

**Effort:** High (3–4 days). Requires sub-merchant tracking at the settlement write path (likely already tracked at the MiCamp/loan origination layer). The read surface is a grouping + drill-down UI change.

**Files:** Settlement API (add `subMerchantId` on settlement lines), `app/(master)/settlements/page.tsx` (add expandable rows + monthly grouping toggle).

---

### R9 — Settlement Forecast + Monthly Rollup KPI
**The Leap:** The KPI strip shows: "May projected" (based on current-period run rate × days remaining), "May MTD net" (summed from real rows, not hardcoded), "Servicing fee rate" (not a delta — the actual percentage), "Next settlement ETA" (RTP vs. ACH fallback with a real timestamp). A sparkline shows the last 6 months of net settlement by month.

**Current State:** KPIs are all hardcoded literals. "Servicing fee (MTD)" shows $37,493 while the visible rows sum to $181,860 in fees. The `+1.5%` delta reads as a trend not a rate. The "In-flight" hint says "ACH delivery 2026-05-09" but shows "In flight (RTP)" — the fallback is not surfaced.

**Impact:** Addresses P0-4, P3-2, WALK items 3 and 10. Turns the KPI strip from decoration into a tool Pat checks every Monday morning.

**Effort:** Medium (2 days). Mostly a computation change once the data is real (R2). The sparkline is a new SVG component similar to StackedBars.

**Files:** `app/(master)/settlements/page.tsx` (replace hardcoded KPI values with computed values from real data), add `lib/settlement-forecast.ts`.

---

### R10 — Label All Synthetic Data + Add "Demo Mode" Banner
**The Leap:** Every page that renders synthesised data shows a persistent amber banner: "Demo data — figures are illustrative only. Connect your data source to see live numbers." Export buttons are disabled in demo mode or produce a clearly watermarked file. The Audit Trail report is hidden entirely until a real log endpoint exists.

**Current State:** No disclaimer anywhere. CSV exports from Reports contain fabricated numbers with no watermark. A lender receiving a Financing Performance CSV from a portal demo would have no indication the data is synthetic. The AAN latency figure in the Compliance report could be presented to a regulator as evidence of SLA compliance.

**Impact:** Addresses P1-3, P2-1 (partial). Stops the most immediately dangerous misrepresentation risk. A 30-minute change that eliminates a compliance liability.

**Effort:** Low (30 minutes to 1 day). Add a `DEMO_MODE` environment flag, a shared `DemoBanner` component, and conditional export gating.

**Files:** Add `components/DemoBanner.tsx`, import in `app/(master)/reports/page.tsx`, `app/(master)/settlements/page.tsx`.

---

### R11 — Toast Queue + Confirmation Receipts for Financial Actions
**The Leap:** Toast notifications are queued, not overwritten. Every financial action (generate, send, void, export, payment record) produces a persisted notification in a Notifications panel (bell icon, top nav) in addition to the ephemeral toast. The notification includes: action, actor, timestamp, affected record count.

**Current State:** Single `setToast(m)` + `setTimeout(..., 3000)` pattern. Two actions within 3 seconds silently drops the first confirmation. There is no persistent record that "Brodie generated 47 invoices for June 2026 at 2:34pm." (P3-4).

**Impact:** Addresses P3-4. Supports the audit trail (R5). Gives operators confidence that financial actions completed — critical for a surface where "did my generate run?" is not a recoverable error if the answer is wrong.

**Effort:** Low-Medium (1 day). A toast queue is a well-understood pattern. The notification panel is a new component.

**Files:** Add `lib/toast-queue.ts`, `components/NotificationPanel.tsx`, update both `invoices/page.tsx` and `settlements/page.tsx`.

---

### R12 — Period Lock / Close Confirmation + Future Period Guard
**The Leap:** Once a period's invoices are marked paid, a "Lock period" action sets `closedAt` on the period server-side. No new invoices can be generated for a locked period. The "Next period" navigation button is disabled for periods beyond the current month + 1, with a tooltip explaining why. Navigating to a future period shows a "No activity yet" empty state, not a generator.

**Current State:** The "Next period" chevron navigates to 2030-06 with no guard. Running "Generate from activity" on a future period creates drafts against zero-volume data (P3-3). There is no period lock concept — Pat cannot confirm "May is final."

**Impact:** Addresses P3-3, WALK integration gap 6. Required for accounting system integrity — QuickBooks period locks are a core workflow; an EazePay integration that doesn't honour the same concept will create reconciliation drift.

**Effort:** Low-Medium (1 day). Add a `maxPeriod` bound to `stepPeriod()`, add `closedAt` field to the period/invoice schema.

**Files:** `lib/billing-period.ts` (add `maxPeriod` parameter), `app/(master)/invoices/page.tsx` (disable Next button, add period lock action).

---

## 3. THE ONE THING

**Ship R10 (Demo Mode banner + export gating) in the next 30 minutes, then make R1 (real persistence) the only engineering priority for the next sprint.**

Here is why: every other recommendation is blocked by R1. You cannot fix the audit trail, the invoice state machine, the settlement reconciliation, the accounting export, or the per-practice breakdown until financial state lives in a database and mutations go through authenticated API calls. The ACTOR constant alone means you have built an audit-proof invoice generator — which in a fintech context is not a feature, it is a liability.

R10 first because it is the fire suppression layer — it prevents the current synthetic data from being presented as real to a lender, regulator, or partner before R1 lands. It costs 30 minutes and it stops the most immediately dangerous misrepresentation risk.

The Stripe framing: Stripe's Dashboard never stored a payment event in localStorage. The separation between the display layer and the data layer was foundational, not a refactor. Every surface in Money Ops should be answering the question "what did the server say?" not "what did we seed into the browser?"
