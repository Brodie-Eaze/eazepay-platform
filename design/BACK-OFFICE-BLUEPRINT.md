# EazePay — The Back-Office Operating System Blueprint
## 2026-06-10 · The honest answer to: "Would a $100M financial-firm CEO log into this and be impressed?"

Four auditors, each reading the real code, each a different lens:
**spine** (is the loop real) · **capability** (what an operator must do) ·
**credibility** (would a CEO wince) · **architecture** (is it a platform or one app in costume).

---

## The one-sentence verdict

> **This is a real operating system built by someone who understands lending ops — wearing a
> consumer-SaaS mask on its home screen, a fake AI badge on its chest, with the application loop
> not yet closed and "brand" hardcoded where it should be data. The engine is above most Series-A
> lending platforms. The front door, the closed loop, the application spine, and the intelligence
> layer are what stand between this and the system you'd hand a CEO.**

The encouraging part: every gap has the same shape — **the hard substrate already exists; what's
missing is wiring, closure, and reframing — not a rebuild.**

---

## What would genuinely impress that CEO (this is real — do not touch it)

- **Cohort delinquency triangle** with reserves / net-charge-off framing — most platforms this stage have no vintage analysis at all.
- **Adverse-action latency percentiles** against the Reg B 30-day SLA — a compliance-literate operator's instinct.
- **Append-only audit log** with SIEM/EventBridge fanout, 7-year retention, PII-unmask events captured.
- **Effective lender-access matrix** (global × marketplace × partner-override resolution) — real multi-tenant entitlement modeling.
- **The tenant-scoped `EventLog` + SSE backbone** — monotonic ordering, Last-Event-ID replay, vertical-agnostic event kinds. The right bones.
- **The partner single-pane** (one partner → profile, users, applications, billing, lender access, activity, threaded).
- **`/insights` refusing to invent deltas it doesn't have** — intellectual honesty a sharp buyer respects.

---

## The four findings, ranked by how badly they hurt the "$100M" claim

### 1. 🔴 THE LOOP IS SEVERED — outcomes can't come back (the thing you specifically asked about)
There are **two disconnected systems** on two ORMs and two databases:
- **Spine A** (partner-portal, Drizzle) — what the apply forms + merchant portals actually use.
- **Spine B** (apps/api, Prisma) — the serious engine: real decision service, lender adapters, proper `Application/Offer/Loan` schema. **Nothing in the live flow ever calls it.** A well-built engine with no traffic.

And on the live spine, the loop is broken at its first joint: **the apply form mints `app_local_<hex>`, the database mints a UUID, and the form throws the UUID away** (fire-and-forget POST). The lender webhook needs that UUID to know which application an outcome belongs to. So a lender's "approved" **has nowhere to attach.** The auditor's line: *"the webhook handler is a well-built door into an empty room."* Then both screens that should display the outcome — merchant detail and back-office applications — render **fabricated data** (`hash(app.id)` synthesis / multiplier math), not what the lender said.
**At 1,000 apps/day the loop doesn't strain — it was never closed.**
**Highest-leverage fix in the whole system:** capture the DB UUID at apply time, carry it end-to-end (orchestration + webhook callback + realtime channel + detail + status). That one change repairs the joint, gives the decision engine a real producer, and lets both screens read true outcomes.

### 2. 🟠 IT'S A PARTNER DIRECTORY, NOT AN APPLICATION ENGINE
The system is organized around **partners**, not **applications**. `/applications` is a per-partner roll-up — there is **no screen where an operator sees today's 1,000 apps, sorts by "stuck," and acts on one.** That single choice is why the core operator jobs are missing:

| Must-have daily job (1,000 apps/day) | Status |
|---|---|
| Live application queue | **MISSING** |
| Exception / manual-review queue | **MISSING** |
| FCRA adverse-action register (every decline needs a notice) | **MISSING** — lawsuit landmine |
| Per-vertical routing / lender-waterfall control (your product's IP) | **MISSING** |
| Rev-share / commission reconciliation (did the lender pay what's owed?) | **MISSING** |
| Fraud / AML / OFAC review queue (mandatory) | **MISSING** |
| Lender SLA / approval-rate monitor | THEATER (hardcoded donut) |
| The one real-time feed (`/activity` SSE) | REAL — **but not in the nav** |

### 3. 🟡 THE FRONT DOOR + THE AI UNDERSELL THE ENGINE
The two pages a CEO clicks **first** are the two weakest and carry the whole story:
- **Partner Leaderboard with a trophy on #1** — PLG-SaaS gamification on a financial OS. → Replace with **Partner Portfolio & Concentration**: top partner as % of funded volume (red flag past ~20-25% = concentration risk), approval-rate trend, chargeback trend, churn signal. Same data, risk framing not game framing.
- **EAZE AI is a dead chat with "close more deals" prompts** — a rep-enablement chatbot bolted onto an institutional tool. Reveals the AI is theater. Does the most damage of anything.
- **Command Center is the least-real page** — hardcoded KPIs, string-literal hero numbers, future months zeroed, an unlabeled "35" in the credit donut — while `/insights` next door derives everything honestly.

**There is no intelligence layer.** Zero anomaly detection, prediction, auto-triage, or NL query — against "agentic AI fintech" positioning. **The single largest credibility risk.** Saving grace: the substrate (cohort data, lender win/loss, health inputs, funnel) is already computed — intelligence here is *wiring*, not research.

### 4. 🔵 IT'S A MEDPAY APP WITH THEMING, NOT YET A MULTI-VERTICAL PLATFORM
- **"Brand" is a hardcoded enum in 3 databases + 56 source files**, in 3 vocabularies (`medpay` / `MedPay` / `med-pay`), already out of sync (`direct` in one enum, not the other).
- **The real-session tenant fence is a `return true` stub** (`brand-access.ts:132` — real session → allowed into *any* brand with a warn-log). Existential: the moment real merchants ship, everyone can read everyone. Correctness/compliance blocker, independent of scale.
- **Consumer signup is cloned per vertical** (~10-13 pages/brand) instead of driven by `[brand]`.
- **The per-row status poll melts first** — one HTTP request per visible row every 15s (200 rows = 800 req/min from one tab) — while the **SSE backbone that would replace it already exists and is unused.**
- **"Add VetPay" = ~1-2 eng-weeks + 2 DB migrations + ~10 cloned pages + 56-file sweep.** Not "config + done." A platform launches a vertical by INSERT.

---

## What a real $100M lending back office looks like — the operating model

Organize the OS around **verbs (the jobs the team does daily)**, not **objects (partners/products)**.
The home screen is the **live application queue**, not a dashboard of vanity KPIs.

```
(home)    Queue          ← live cross-vertical application work surface — the daily driver
Lenders   Health · Routing · Network/Access
Risk      Review (fraud/AML/OFAC) · Adverse Actions · Audit
Partners  Onboarding · Directory (portfolio + concentration, NOT a leaderboard)
Money     Billing · Reconciliation
System    Activity (the real SSE feed) · Queues · Webhooks · Developer
```

The demo moment that converts "nice dashboards" → "real system": **click one application and see
consumer → merchant → lender decision → settlement → audit trail as one connected story.** That
application-lifecycle page does not exist today. It's the single most valuable thing to build for the
"how it all connects" story.

---

## The build sequence (this is the plan)

**Phase 0 — Security (gates everything; from UI-AUDIT.md):** invite-list leak · PII in localStorage · fabricated SSN.

**Phase 1 — Close the loop (makes "outcomes come back" TRUE):**
1. One real UUID end-to-end (await the POST, carry `applications.id` everywhere). *Unblocks everything.*
2. Decide Spine A vs Spine B — route the live loop through the serious NestJS engine, or port its decisioning onto the live spine. Stop running two half-built spines.
3. Real `GET /api/admin/applications` aggregates replace the fabricated back-office counts.
4. Detail + back-office read real `offers`/`application_events`, not `hash(app.id)`.

**Phase 2 — Build the application engine (partner directory → ops system):**
5. `/queue` + `/queue/[appId]` — the live work surface + the connected lifecycle case view.
6. Exception / SLA-aging queue · FCRA adverse-action register · routing/waterfall control · rev-share reconciliation · fraud/AML/OFAC review.
7. Promote `/activity` (real SSE) into nav; kill the per-row poll, subscribe to the per-merchant stream.

**Phase 3 — Make it a platform:**
8. Brand-as-row: one `Vertical` table replaces the enums in 3 DBs + collapses ~50 of 56 break-points.
9. Real JWT tenant fence (`merchantId` claim); delete the `return true` bypass.
10. Unify on one database; server-side pagination on list pages.

**Phase 4 — The intelligence layer (the "agentic AI fintech" claim, made real):**
11. Anomaly + attribution ("TradePay approval dropped 8pts — LeadBank DTI declines are the cause — here are the 14 apps").
12. Concentration/exposure + reserve/loss-forecast on the home screen.
13. Predictive partner-churn signal. NL query over operational data (the thing EAZE AI pretends to be — replace the dead chat).

**Phase 5 — Front-door polish:** leaderboard → portfolio/concentration · Command Center on live derivation · decomposable health score · kill Refresh-shuffle, fake "4h ago", brand-candy gradients on master surfaces.

---

## The honest bottom line for the CEO walkthrough

Today: *"beautiful analytics console with a fake chatbot on it, and the application loop doesn't close."* — a sharp buyer discounts the whole thing on the two pages they see first.

After Phases 1-2: the loop is real, the queue is the home screen, outcomes flow back to every merchant portal — it reads as **an actual operating system**.

After Phases 3-4: brand-as-row + real intelligence — it reads as **a platform an institution would acquire.**

The distance is real, but it is **wiring and closure on top of a genuinely strong engine** — not a rebuild. You're closer than the front door makes it look.
