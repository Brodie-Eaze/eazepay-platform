# EazePay OS — Brodie's Section-by-Section Walkthrough Spec
## 2026-06-10 · Captured verbatim-in-intent from Brodie's full platform walkthrough. The source of truth for the build.

Legend: 🟢 LEAVE (he's happy) · 🔧 WIRE (looks right, must be connected to real data/actions) · 🔨 REBUILD · ❓ DECIDE

---

## COMMAND CENTER 🔨
The first thing you see — must feel like real data is flowing.
- **6 KPI boxes must FEEL REAL.** Come up with ideas that make them feel live (e.g. real-time tick/refresh, "as of" freshness, subtle motion on update, sourced from the real aggregate endpoint — never hardcoded).
- **KPI delta numbers: light GREEN (up) / light RED (down).** ⚠️ OWNER OVERRIDE of the house "no green/red" rule — Brodie explicitly wants light green-up / light red-down on the KPI deltas here. Honor it (soft tints, not bright).
- **Monthly Submissions + Funded Volume charts:** hover each bar → tooltip with the exact number for that month (submissions volume / funded $).
- **Credit Insights donut:** hover each colored segment → show its %. The donut must change daily / continuously based on the REAL credit pulled through the application flows (not a static 18/14/6/6 that sums to 44).
- **Partner Leaderboard: REMOVE → replace with real reporting** (the portfolio/concentration direction). Top-tier fintech command center: a clear SNAPSHOT of the whole platform + all partner portals so you know where to look — what's stuck, what's flowing, what's going well, where to direct attention. Cover: submissions volume · credit · partner insights. Not too complex — a snapshot, not a report.

## CONTROL PANEL 🟢 layout (he loves it) / 🔧 wire it
- **Pagination: 10 businesses per page** (Next / search / search by niche). Keep the clean layout.
- **Click into a business → he LOVES it (clean, structured). Now wire each tab:**
  - **Users & Roles 🔧** — real: resend logins, send invites manually, add users, send emails. Not local-state.
  - **Applications tab 🔨** — currently a dead flat list. Each application must be CLICKABLE → drops down to per-application detail: offer · interest rate · terms · monthly amount · lender · etc.
  - **Billing 🟢** — fine, leave.
  - **Lender Access 🟢 love it / 🔧 wire it** — leave the design. BUT it must be connected: toggling a lender here controls whether that lender appears on THAT merchant's landing/apply page. A change here propagates to the merchant's application flow (lenders on/off per account).
- **Through-line:** everything in the control panel must be wired + communicating — a change here affects the connected areas of the platform.

## REPORTING 🔧
- He likes the layout + organization.
- **Concern = wiring:** plug in the correct endpoints so LIVE data feeds in, mapped correctly. "Looks good" ≠ "data connected." ADD TO LIST: wire every report's real endpoint + correct field mapping for the whole report list.

## INSIGHTS 🟢 layout (likes it much better) / ❓ commentary
- **Commentary panel ❓** — Brodie wants to know: how is it derived? Does it change day-to-day / moment-to-moment? Who/what updates it — is it an LLM? Where is it connected, updated from what? → DECIDE + make honest: today it's template strings over real aggregates (labeled "derived"). Either keep it clearly labeled as a derived auto-summary, OR make it a real LLM summary with a visible "updated {time}" + source. No ambiguity about what's writing it.
- **Pipeline Funnel + Decline Insights 🟢** — really likes. Keep relevant: decline reasons = credit score · DTI · income · credit lines · delinquencies (same set across all verticals). **Make the decline bars a lighter blue** (not so bright).

## BUSINESS ONBOARDING 🔨 (needs a lot of work — simple but complex)
- **Status isn't wired → doesn't feel real. Want LIVE status.**
- **Kill the duplicate status:** status tabs at the TOP (invited / started / KYB / docs pending / …) AND a status column in the list. → REMOVE the status bubbles/column from the list; keep ONLY the top tabs; click a tab to filter the list.
- **Wire the lifecycle:** as a business moves through the onboarding FORM (one form per vertical — MedPay/TradePay/CoachPay/VetPay), each stage change propagates back here and updates the row's stage. Map this view against the actual onboarding page's steps so the stages match 1:1.

## PARTNER DIRECTORY 🔨
- **Remove the "Approved" bubble** — they're only listed here once approved, so it's redundant.
- **Vertical filter dropdown at the top:** MedPay / TradePay / CoachPay / VetPay + "All". Pick a vertical → shows only that vertical's partners. 10 per page + total count. Neat, organized — not the current messy flat list.

## BILLING 🟢 (likes it) / 🔧 wire + extend
- When a NEW partner is onboarded → auto-add them to the billing automations (editable).
- Reconcile accounts · send reminders · configure different % per account · push automatically OR manually · resend invoices to the merchant's portal.
- **When a bill is sent to a partner portal:** it shows in THEIR billing AND a red push-notification bubble (count "1") appears → need real push notifications wired to their account.

## LENDER NETWORK 🟢
- Leave for now — Brodie is working this with his engineers.

## PARTNER ACCESS ❓
- Question its purpose. If it's per-ACCOUNT lender control, that's redundant — that's done in the Control Panel per account. If it's lenders PER VERTICAL, it could make sense, but the page doesn't say that. → DECIDE what this page is for; rename/repurpose to "lenders per vertical" or fold into the control-panel per-account flow.

## ALL APPLICATIONS 🔧 (queue already covers the live work — good)
- Structured by business = good (click into the business).
- **Click an application → dropdown with terms/offers/etc — he loves the format.** Must be WIRED: real-time webhook/API updates from the lenders for that specific merchant flowing back to us.
- **Fix the lopsided KPI bubbles** under the business name (formatting is off on screen).
- **Support-team workflow** (his support team will live here):
  - Click into a business → see applications NOT settled.
  - Start of day → be NOTIFIED of applications approved-but-not-funded, so the team can call through and push those deals forward.
  - An Insights-style view of those applications; team closes them off as dealt-with via an outcome dropdown → updates the applications per business.
- **Capture per application:** full name (first + last) · email · phone + all lender-pushed details (captured in our intake form through the application process).
- Note: the **/queue** already covers the live application work surface — Brodie saw it and said "that's perfect." So the application-queue capability does NOT also need rebuilding inside All Applications.

---

## THE THROUGH-LINE (Brodie repeats it everywhere)
> "It looks good — now it needs to actually be CONNECTED and COMMUNICATING. If I make a change here, it affects the other areas it's connected to."

This is the Wave 2 (loop closed) + Wave 4 (one spine, real auth) work. Almost every 🔧 above is blocked on the **live database + real auth** — the human-gated go-live. The UI is being built correct + honest-empty so it lights up the instant the stack is provisioned. The build is not done until these connections are real, not just rendered.

---

## ADDENDUM — Business Onboarding DETAIL page + Send-Message feature (2026-06-10, walkthrough 2)

### BUSINESS ONBOARDING — click into a business (onboarding-pipeline/[id]) 🔨
Loves the restructure overall. But the detail page is NOISY / doubled-up / the bubbles make it look cheap.
- **Header bubbles** (Docs pending · MedPay · Last activity 2h) under the business name → DELETE. The KPI/details box below (primary contact · email · phone · invited by · EIN · state · DBA) is PERFECT — keep it, but **pull from the actual onboarding forms**.
- **KYB · sanctions · BOI section** 🔨 — the 6 individual fake controls (IRS TIN match / Secretary of State / OFAC / PEP / FinCEN BOI / Adverse media each Pass/Re-run) are "cinematic but mean nothing, no real control." In reality KYB is ONE thing: a KYB SOFTWARE plugs into onboarding, we WEBHOOK the single outcome in. → Collapse to a SINGLE KYB outcome (one checklist line: pass/review from the provider), not 6 fake rows. Honest until the KYB provider is wired.
- **Integration onboarding** 🔧 — delete **EazePay Processing** + **DialerPay**. Keep the real provider funnels: **Highsale (Lender Marketplace)** + **MiCamp** (+ EZ Check / soft-pull — confirm). [Brodie's list read: "Partner Directory · Highsale Lender Marketplace · MyCamp" — confirm whether Partner Directory belongs here.]
- **Documents** 🔧 — good to have, but reframe to BUSINESS documents: bank statements · IDs · tax returns (not "voided check / operating agreement"). Business sees these as required uploads in their portal.
- **Activity timeline** ❓ — looks good but "is it actually working / relevant?" → must be wired to REAL activity (currently seed).
- **Send a message panel** 🔧 (loves it) — but: PUSH does NOT apply during onboarding (they have no partner portal yet) → remove PUSH here, keep Email + SMS; needs **Twilio (SMS) + Resend (email)** wired to actually send. Delete the irrelevant meta line ("Logged to timeline + audit chain · lena@…"). 
- **Quick templates** 🔧 — look good but not wired + **"MyCAMP" misspelled** (→ MiCamp); DELETE the "Final review — confirm settlement bank" template ("none of that makes sense"). Wire templates to populate the message.
- **Internal notes** 🔧 (loves it) — must be WIRED: decide where notes are captured/stored. Remove the irrelevant meta text.
- **Throttle + review controls** 🟢 — loves it, keep all.
- **Destructive actions** 🟢 — loves it, keep all (but wire with notes + send-message).

### NEW FEATURE — Send Message from the Partner (business) detail 🆕
In the Partner Directory / Control Panel, clicking into a business → add a **Send Message** panel exactly like the onboarding one, BUT with **Email · SMS · PUSH**:
- **PUSH goes directly to that merchant's partner portal** → lights their **notification bell** at the top AND notifies them via email.
- Email via Resend, SMS via Twilio, Push via the in-portal notification system (the red-bubble notification we speced in Billing).
- Brodie: "I really, really love this a lot." This is the operator→merchant comms surface.
