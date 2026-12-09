## Admin Panel Elevate — EazePay Operator Portal

---

### 1. Scores (Now)

| Dimension | Score | Rationale |
|---|---|---|
| Correctness | 72 | Logic is sound; optimistic mutations are wired; the Pat Rivera walk exposes 10 real gaps that are faithfully reproduced in the code — cents in export, no monthly rollup, no sub-merchant drill |
| Robustness | 61 | All state is client-local; no error boundaries on tab content; seed functions crash silently if master-data changes; `any` casts throughout the Partner detail |
| Speed | 68 | No virtualisation on any list; Control Panel rerenders the full `filtered` list on every keystroke; Activity page holds 500 events in state with no windowing |
| Clarity | 74 | Breadcrumbs + tabs are well-structured; the "PENDING INTEGRATION" badge tooltip is good; but the dual Partners / Control Panel split confuses the information architecture |
| Delight | 58 | Toast is rudimentary; no empty states with actionable CTAs; kebab menu has no keyboard trap correction; Activity page has no "pause scroll" affordance; no data freshness indicator |
| Elite bar | 52 | Missing: global search, bulk actions, partner health scoring, webhook replay, export in dollars, sub-merchant breakdown — all standard for a Stripe Dashboard / Linear-class operator tool |
| **OVERALL** | **64** | Solid foundation, clearly ahead of a Lovable scaffold, but the operator experience is blocked on exactly the gaps the Pat Rivera walk identified |

---

### 2. Ranked Recommendations

---

**1. Global Command Palette**

*The Leap:* `⌘K` opens a fuzzy-search overlay that finds partners, applications, invoices, lenders, and audit entries in one keystroke. Linear's core insight: navigation speed IS product quality for power users.

*Current State:* Each page has its own search input scoped to that page's data only. No cross-entity search exists anywhere.

*Impact:* 10 — eliminates the single biggest operator time sink (hunting through tabs to find one partner or one application)

*Effort:* 5 — one `CommandPalette` component, a shared index built from master-data at app init, `useHotkeys` for `⌘K`

*Files:* `components/CommandPalette.tsx` (new), `app/layout.tsx` (mount), `lib/search-index.ts` (new — aggregates partners + apps + invoices + lenders into a flat searchable array)

---

**2. Partner Health Score (Automated)**

*The Leap:* Every partner row and detail page shows a 0–100 health score with a coloured ring and a one-line reason: "Score 43 — high chargeback rate, 2 overdue invoices, last login 18d ago." Operators know who needs attention without opening 40 profiles.

*Current State:* The list shows status (Approved / Pending / Suspended) only. No signal aggregation. Operator must open each partner to find problems.

*Impact:* 9 — turns the Control Panel from a directory into a triage surface

*Effort:* 4 — pure derived computation from existing fields (fundedCount, netCents, uiStatus, last login from seedUsers, invoice overdue count from BillingTab logic)

*Files:* `lib/partner-health.ts` (new — `computeHealthScore(partner): {score, signals}`), `app/control-panel/page.tsx` (add score column + sort-by-health), `app/control-panel/[partnerId]/page.tsx` (health ring in header)

---

**3. Monthly Settlement Rollup with Sub-Merchant Drill**

*The Leap:* The Settlements table shows one row per calendar month. Each row is expandable to show per-practice (sub-merchant) lines: Practice A — Gross $X / Fee $Y (1.5%) / Net $Z. This is the single most blocking gap in Pat Rivera's close workflow.

*Current State:* Weekly bands only, aggregate-only (no per-practice breakdown), fee shows as dollar with no rate, export is TSV in cents.

*Impact:* 9 — unblocks every finance director managing multi-location partners; directly addresses 5 of the 10 friction points in the walk

*Effort:* 6 — requires a sub-merchant data model addition to master-data, a monthly-rollup grouping function, and an expandable row component

*Files:* `lib/master-data.ts` (add `subMerchants[]` to PartnerSummary), `lib/settlements.ts` (new — `groupByMonth()`, `rollupBySubMerchant()`), `app/settlements/page.tsx` (month-grouped table with expand), `lib/export.ts` (new — dollar-formatted CSV, QuickBooks IIF stub)

---

**4. Settlement ↔ Invoice Cross-Reference**

*The Leap:* Every settlement row has a "View invoice →" link that opens the exact invoice that covers that period. Every invoice shows "Settlement periods covered: Apr 1–Apr 30, $X gross." The two surfaces share a `periodKey` identifier.

*Current State:* Settlements and Invoices are completely disconnected. Pat must manually cross-reference by period string.

*Impact:* 8 — eliminates the most time-consuming manual step in a finance director's close workflow; also closes a trust gap (partner can't verify they were billed correctly)

*Effort:* 4 — `periodKey` is a derived string (e.g. `2026-04`); wiring it as a shared filter parameter between `/settlements` and `/invoices` is a URL-state change, not a data model change

*Files:* `lib/invoicing.ts` (add `settlementPeriodKeys: string[]` to invoice shape), `app/settlements/page.tsx` (add "View invoice" link per row), `app/invoices/page.tsx` (add "Settlement periods" chip per invoice), `app/control-panel/[partnerId]/page.tsx` BillingTab (cross-link)

---

**5. Bulk Actions on Control Panel**

*The Leap:* Select N partners with checkboxes; action bar slides up with: "Suspend selected", "Export selected", "Assign to brand", "Send email". Linear-style selection model — shift-click for range, ⌘A for all filtered.

*Current State:* Every action is per-row only. Managing 50+ partners requires 50 individual interactions.

*Impact:* 8 — direct scale fix for the BREAK finding; as partner count grows past ~30 the current UX becomes unusable

*Effort:* 5 — checkbox state + bulk action bar component; actions already exist as per-row mutations

*Files:* `app/control-panel/page.tsx` (selection state, checkbox column, `BulkActionBar` component), `components/BulkActionBar.tsx` (new)

---

**6. Lender Performance Analytics**

*The Leap:* A `/lenders/analytics` view shows: approval rate per lender by tier, average time-to-decision, offer acceptance rate, volume funded last 30d, and a 90-day trend sparkline per lender. Operators can see which lenders are actually converting vs. passing.

*Current State:* The Lender Panel shows a static `applicationsCount` integer and a status toggle. Zero performance signal.

*Impact:* 7 — directly informs which lenders to prioritise in the waterfall and which to flag for renegotiation

*Effort:* 5 — requires synthetic analytics data seeded per lender (derivable from master-data applications) + a new analytics tab/page

*Files:* `lib/lender-analytics.ts` (new — `computeLenderStats(lenderId)`), `app/lenders/analytics/page.tsx` (new), `app/lenders/page.tsx` (add "Analytics" link)

---

**7. One-Click Partner Impersonation**

*The Leap:* "View as partner" in the header issues a scoped JWT, opens a new tab at the partner portal URL with a persistent "You are viewing as [Partner Name]" banner and a one-click "Exit impersonation" button. Every action taken while impersonating is audit-logged with `actor: brodie@eaze.test, impersonating: p_atlas`.

*Current State:* The "View as partner" button fires a toast saying "Impersonation token issued (audited)" but does nothing else. The feature is visually present but functionally absent.

*Impact:* 7 — the highest-value support action; eliminates the need for partners to screen-share when troubleshooting

*Effort:* 4 — the button exists; needs a real token issuance call + redirect to `/portal?impersonate=<token>` + the banner component in the partner-facing layout

*Files:* `app/control-panel/[partnerId]/page.tsx` (wire the button to real token call), `app/portal/layout.tsx` (add `ImpersonationBanner`), `components/ImpersonationBanner.tsx` (new), `lib/impersonation.ts` (new)

---

**8. Webhook + Event Replay**

*The Leap:* The Activity page has a "Replay" button on any event. For webhook events, replay re-POSTs the original payload to the registered endpoint. For system events (invoice.generated, application.funded), replay re-fires the downstream effect with an idempotency key so it's safe to click twice. Includes a response panel showing the last delivery attempt's HTTP status + body.

*Current State:* The Activity page is read-only. Events can be viewed but not replayed. There is no delivery status on any webhook event.

*Impact:* 6 — table-stakes for a fintech operator platform; the first time a partner's webhook misses an event this becomes P1

*Effort:* 6 — requires a webhook delivery log model + a replay endpoint on the BFF + UI to show delivery status inline

*Files:* `app/activity/page.tsx` (add Replay button + delivery status column), `app/api/admin/events/[id]/replay/route.ts` (new), `lib/webhook-log.ts` (new)

---

**9. Dollar-Formatted CSV Export with QuickBooks Stub**

*The Leap:* The export modal offers three formats: (1) CSV in dollars with human-readable column headers, (2) QuickBooks IIF journal entry, (3) the existing raw TSV for API consumers. The CSV includes the fee rate as a percentage column, a sub-merchant breakdown option, and a "period lock" checkbox that marks the period as reconciled.

*Current State:* Export is TSV-only, values in cents, no column explanations, no accounting format, no sub-merchant option. Directly blocks Pat Rivera's QuickBooks workflow.

*Impact:* 6 — low effort, high partner-trust signal; every finance director on the platform hits this immediately

*Effort:* 3 — pure transformation of existing data; the hard part is agreeing on the schema, not the code

*Files:* `lib/export.ts` (new — `toCsv()`, `toQuickbooksIIF()`, `toTsv()`), `app/settlements/page.tsx` (replace single export button with format modal)

---

**10. Remittance PDF Generation**

*The Leap:* Every settled period generates a PDF remittance advice: EazePay logo, partner name, period, per-practice breakdown, gross / fee rate / net per line, total, and a "Payment confirmation" block with date and reference. Downloadable from the settlement row. Emailed automatically on settlement.

*Current State:* The Send button on invoices creates a confirm/dispute link for merchants — not a finance-grade PDF. No remittance document exists anywhere. Pat has no paper trail for her accountant.

*Impact:* 6 — compliance requirement for any partner running a proper accounting function; blocks audits

*Effort:* 6 — requires a PDF generation library (react-pdf or Puppeteer) + a template + a delivery mechanism

*Files:* `lib/remittance-pdf.ts` (new), `app/settlements/page.tsx` (add "Download PDF" per row), `app/api/remittance/[periodId]/route.ts` (new — streams the PDF)

---

### 3. The One Thing

**Ship the Partner Health Score first.**

It costs one afternoon (one `lib/partner-health.ts` file + two column additions), it's immediately visible on every partner row, and it reframes the Control Panel from a flat directory into an operational triage surface — which is exactly what a Linear-class admin panel does that a Lovable scaffold does not. Every other improvement on this list benefits from it: impersonation gets a trigger (health < 40 → investigate), bulk actions get a target (select all health < 50 → send email), and lender analytics get a frame (low-health partners correlate with which lenders?). It also demonstrates to partners that the operator is proactively monitoring their account — which is the single clearest signal that EazePay is a platform, not just a payment processor.
