# EazePay — Master Punch List
## 2026-06-10 · Everything to do, ordered hard. Sources: UI-AUDIT.md + BACK-OFFICE-BLUEPRINT.md + design rollout.

Two parallel tracks:
- **TRACK A — SUBSTANCE** (make it real: security → close the loop → application engine → platform → intelligence)
- **TRACK B — SURFACE** (the A&E reskin + craft fixes, rolled page by page)
They run together: as each page is re-chromed (B), its mock data gets wired or honestly demo-gated (A). Never re-paint a lie.

---

## ✅ ALREADY BANKED (reference branch `feature/ui-aande-reference`)
- A&E skin: shell, Control Panel (enterprise table), partner detail (navy hero), Insights (honest rebuild)
- Dots removed from all status pills · master-page explainers removed · access matrix → scalable combobox + navy toggles
- Applications table collision fixed · sidebar hover = quiet button lift (no underline)
- Nav cuts: SERVICES group removed · PRODUCTS group removed
- Onboarding pipeline: summary chips + irrelevant KPI boxes removed
- (Separate sprint, earlier) PII strip · ghost-partner fix · tier fence · partner home tray · partner health score

---

## 🔴 P0 — SECURITY (do first, gates everything; nothing else ships over these)
1. **Public invite-accept leaks the whole invite list** — `accept/[brand]` fetches the full team list unauthenticated. Build a token-scoped `/invite/[token]` preview endpoint.
2. **Consumer PII in localStorage** — apply flow + billing write PII/money to browser storage. Move to the DB-backed path.
3. **Fabricated SSN last-4 shown as real** — `v/[brand]/applications/[id]` renders `hash(id)` as "SSN". Delete now.
4. **Dev fingerprints in shipped source** — `brodie@amalafinance.com.au`, Sydney/Brisbane IPs, AEST copy. Scrub (CI guard already exists for emails/IPs).

---

## 🟠 P1 — CLOSE THE LOOP (makes "outcomes come back to the merchant portal" TRUE — the core ask)
5. **One real UUID end-to-end** — apply flow awaits the POST, captures `applications.id`, carries it through orchestration + lender webhook callback + realtime channel + detail + status. *Single highest-leverage fix in the system — unblocks everything below.*
6. **Resolve Spine A vs Spine B** — route the live loop through the serious NestJS engine (decision service + lender adapters), OR port its decisioning onto the live spine. Stop running two half-built spines on two databases.
7. **Back-office applications reads real aggregates** — replace fabricated counts (`page:43` synthesise + multiplier KPIs) with `GET /api/admin/applications` group-by-status.
8. **Detail + back-office read real outcomes** — replace `hash(app.id)` waterfall/events synthesis with real `offers` + `application_events`.
9. **Real-time on the surfaces that matter** — kill the per-row 15s poll; subscribe merchant list + back office to the per-merchant SSE stream (backbone already exists). Add a DLQ for failed lender webhooks.

---

## 🟡 P2 — APPLICATION ENGINE (turn the partner directory into an ops system)
10. **`/queue` — the live application work surface** — the new home screen: today's apps across all verticals, sort by stuck/aged, filters (needs-review, stuck >Xh, declined-no-AAN). The #1 thing a lending operator stares at.
11. **`/queue/[appId]` — the connected lifecycle case view** — one application → consumer → merchant → lender decision → settlement → audit trail, as one story, with actions (re-route, request docs, manually decision, trigger AAN). *The "how it all connects" demo moment.*
12. **Exception / SLA-aging queue** — apps that fell out of auto-decision, ranked by $ at risk + blocking reason.
13. **FCRA adverse-action register** — every decline, notice status, 30-day SLA clock, resend. Wire the existing `aan.delivery` queue. *Regulatory must-have.*
14. **Routing / lender-waterfall control** — per-vertical lender order, score bands, amount caps, pause-a-lender. *Your product's IP has no cockpit today.*
15. **Rev-share / commission reconciliation** — funded-volume ↔ rev-share ↔ invoice three-way match, exceptions only.
16. **Fraud / AML / OFAC review queue** — mandatory screening surface; none exists.
17. **Lender SLA / approval-rate monitor** — live per-lender approval rate, decision time, decline-reason mix (powered by the real SSE feed, not the hardcoded donut).
18. **Re-wire the rich-but-fake surfaces off seed/localStorage** — onboarding-pipeline (de-seed), billing (localStorage → server), audit (wire to the real outbox), partners/control-panel (real queries), settings/team/api-keys (real or honestly disabled).

---

## 🔵 P3 — PLATFORM (MedPay-with-theming → true multi-vertical OS)
19. **Brand-as-row** — one `Vertical` table replaces the enums in 3 databases + collapses ~50 of 56 hardcoded-brand break-points. "Add VetPay" becomes an INSERT.
20. **Real JWT tenant fence** — `merchantId` claim; enforce per-merchant isolation; delete the `hasRealSession → return true` bypass (`brand-access.ts:132`). *Existential before real merchants ship.*
21. **Unify on one database** — collapse the two `applications` tables; HQ aggregates from one source.
22. **Server-side pagination** on all list pages (master + brand).
23. **Drive consumer signup from `[brand]`** — stop cloning ~10 pages per vertical.

---

## 🟣 P4 — INTELLIGENCE LAYER (make the "agentic AI fintech" claim real — substrate already exists)
24. **Anomaly + attribution** — "TradePay approval dropped 8pts → LeadBank DTI declines → here are the 14 apps."
25. **Concentration / exposure + reserve / loss-forecast on the home screen** (you built the cohort triangle — surface it).
26. **Predictive partner-churn signal** — turn the health-score inputs into "3 partners trending to churn, why, intervention."
27. **NL query over operational data** — the thing EAZE AI pretends to be. Replace the dead chat.

---

## ⚪ P5 — FRONT-DOOR + CRAFT (the CEO sees these first)
28. **Leaderboard → Partner Portfolio & Concentration** — kill the trophy; top partner as % of volume + risk flag, approval/chargeback trends, churn tag.
29. **Command Center on live derivation** — kill hardcoded KPIs / string-literal hero numbers / zeroed months / unlabeled "35" donut. Use the `/insights` discipline.
30. **Decomposable health score** — show the 3-4 driver factors on hover.
31. **Kill the small tells** — Refresh-shuffle button, fake "4h ago" sync, per-brand candy gradients on master surfaces, "Add Partner" as primary CTA → "Review onboarding queue".

---

## TRACK B — DESIGN SYSTEM + REMAINING REskin (mechanical; makes every page above cheaper)
32. **One shared kit** — retire StatusPill's dot + green/red API · one `Money` component (16 copy-pasted formatters today) · one `Intl.DateTimeFormat('en-US')` date helper (≥5 formats today, incl. DD/MM for US merchants) · 4 canonical buttons (87 distinct styles today) · zero emoji in chrome (🎉 on a debt-collections screen today) · rings not shadows.
33. **Port A&E chrome into `/v/[brand]`** — the brand portal still has the old body under the new sidebar; zero `/v/[brand]` files use the new tokens.
34. **Re-chrome the remaining master pages** to ae-panel as each gets de-faked (reports, audit, activity, queues, webhooks, settlements, lenders, admin/*).
35. **Finish the nav cut** — SUBMIT APPLICATION (4 items) → one "New application" button · EAZE AI removed until it works · Settings/Team/Security/Help → user menu · merge Command Center + Insights into one Home · land the 6-group sidebar.

---

## The order, if you only read one line
**P0 security → P1 close the loop → P2 the `/queue` + lifecycle case view → then platform / intelligence / front-door in parallel with the reskin rollout.**
P1 is the highest-leverage: it's the literal thing you described — outcomes coming back to the merchant portals — and it unblocks everything in P2.
