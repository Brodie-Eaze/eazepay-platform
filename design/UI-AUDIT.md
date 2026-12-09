# EazePay Operating System — $100M-Bar UI Audit
## 2026-06-10 · branch feature/ui-aande-reference · audit-only, nothing changed

Three independent auditors (master surfaces · micro-craft · partner-facing+public),
each asked one question: *would a $100M company ship this as its operating system?*

---

## The honest score

| Lens | Score /100 | One-line verdict |
|---|---|---|
| Micro-craft (details) | **41** | Foundations excellent (spacing, tabular nums); system layer never won |
| Master surfaces | **~30** | Approved standard on 4 of ~35 pages; ⅔ is demo theater |
| Partner-facing / public | **~35** | New sidebar around old body; apply flow is best-in-class, brand portal is a screenshot |
| **Platform, honestly** | **~35** | A genuinely strong skeleton wearing a prototype's skin and stuffed with mock data |

**The reframe:** the gap to $100M is NOT taste or talent — the four reskinned pages prove
the bar is reachable. The gap is (a) the standard reached 11% of the surface, (b) most pages
are mock theater, and (c) three findings are actually security, not design. This is "98 routes
built faster than the system could absorb them" — fixable in one disciplined consolidation pass.

---

## 🔴 SECURITY — fix before anything cosmetic (found by the design audit)

These are not style issues. They ship real risk.

1. **Public invite-accept leaks the whole invite list.** `accept/[brand]/page.tsx:57–77`
   GETs the full team-invite list from an UNAUTHENTICATED page and filters client-side —
   every pending invitee's email, role, and note exposed to any visitor (or it 401s and
   accept is simply broken). Needs a token-scoped `/invite/[token]` preview endpoint.
2. **Consumer PII in localStorage.** `apply/[brand]/page.tsx:175–202` → `lib/submitted-applications.ts:204`
   writes applicant name/email/phone/amount/tier to localStorage on a public device.
   Billing does the same (`lib/invoicing.ts:307`). Violates [[pii-first-design]] + the hard rule.
3. **Fabricated SSN last-4 shown as real.** `v/[brand]/applications/[id]/page.tsx:1264`
   renders `hash(app.id) % 9000 + 1000` labeled "SSN" — an office manager will read a fake
   SSN fragment to a patient. Delete immediately.

(Also: dev fingerprints in shipped source — `brodie@amalafinance.com.au` ×many, Sydney/Brisbane
IPs in /security, AEST copy. Not exploitable, but the exact tell a diligence analyst flags.)

---

## 🟠 INTEGRITY — the "is it real" problem (the lender-diligence killers)

A smaller portal that never lies beats a full one that's 60% props. Every dead control either
works or disappears (behind `DEMO_MODE_ENABLED`).

- **Homepage is fiction** — `page.tsx:96–110` hardcodes every KPI; `:78–80` fabricates the
  leaderboard arithmetically. The same repo's insights page declares the honesty rule this violates.
- **Fabricated application counts** — `applications/page.tsx:43–47` "synthesise a plausible apps count" on a lending platform.
- **Settings saves are theater** — `v/[brand]/settings` flashes "saved", persists nothing; shows
  every merchant the same hardcoded legal name + a "Verified" pill on a fixture + editable plaintext routing #.
- **Money lives in localStorage** — Billing invoices/payments/voids in browser storage; clear cache = lose the ledger.
- **A status pill that lies** — `events/page.tsx:153` "Stream live · 12 events" from a hardcoded array, while the REAL SSE feed at `/activity` isn't in the nav.
- **Success shown on failure** — `eaze-affiliate/page.tsx:38–50` swallows POST errors, renders success, drops the lead.
- **Dead AI chat in primary nav** — `eaze-ai` Send button has no handler.
- **The "credit engine" is a name-hash + 3.2s timer** — `apply/[brand]:246` real consent, fake decision (worst combo).
- **Partner Directory deep-links to the WRONG partner by design** — `partners/page.tsx:21–31` fuzzy-match falls back to partner #0.

---

## 🟡 CRAFT — the micro-details (the 41/100 receipts)

| Dimension | Today | $100M bar |
|---|---|---|
| Emoji in chrome | 3 (🎉 on a debt-collections screen) | 0 |
| Button styles | 87 distinct className strings, ~10 parallel systems | ~4, one component |
| Money formatters | 16+ copy-pasted, `Money.tsx` unused | 1 component |
| Date formats | ≥5 (en-US, en-AU, browser-default) — DD/MM/YYYY for US merchants | 1 |
| Type sizes | 32 arbitrary px incl. half-pixels (`text-[10.5px]` ×19) | ~8 |
| Off-palette colors | 93 classes + green/red in NotificationBell, Billing, OnboardingWizard | 0 outside theme |
| Shadows vs rings | 39 `shadow-md/lg/xl` | hairline rings only |
| ae-panel adoption | 5 of 144 files | universal |
| Designed empty/loading states | 8 of top-10 pages have none | everywhere |
| **Genuinely strong** | spacing (1 one-off in 144 files), 432 tabular-nums, sentence case 8:1 | — keep |

---

## 🔵 INFORMATION ARCHITECTURE — the $100M sidebar

Current: **9 groups, 29 items** + ~10 REAL ops routes (audit, activity, queues, DLQ, webhooks…)
unreachable from nav, while six static brochures occupy six slots. `_shell.tsx:130` admits it.

Proposed: **6 groups, 15 items**

| Group | Items |
|---|---|
| (home) | **Home** — Command Center + Insights merged into one honest daily-driver |
| Partners | Directory (the control-panel table IS the directory), Onboarding, Applications |
| Money | Billing (Settlements folds in as a tab) |
| Lenders | Network + Access (as tabs on one page) |
| Operations | Activity (absorbs Events), Queues (absorbs Dead-letter), Webhooks, Audit |
| Developer | Docs, API Keys, Sandbox |

Demote: "Submit Application" (4 items) → one "New application" button / ⌘K action.
Delete from OS nav: 6 product brochures, marketing-consult, sales-recruitment, EAZE AI (until it works).
Move to user menu: Settings, Team, Security, Help.

---

## The rollout order (this is the plan, not a wish list)

**Phase 0 — Security (this week, before any cosmetic rollout):** the 3 red items above.
**Phase 1 — Design-system foundation:** one shared kit — retire `StatusPill` dot+green/red API,
one `Money`, one `Intl.DateTimeFormat('en-US')` date helper, the 4 canonical buttons, kill emoji.
Mechanical, high-leverage, makes every later page cheaper.
**Phase 2 — Re-chrome + de-fake together, page by page, applications-list first:** as each page
moves to ae-panel chrome, its mock data either gets wired or gets a Demo banner + disabled controls.
Re-skin and de-theater in the SAME touch — never re-paint a lie.
**Phase 3 — IA cut:** ship the 6-group sidebar; merge Command Center+Insights; demote the brochures.
**Phase 4 — Scale pass:** server-side pagination on applications (master + brand), batch the per-row
status poll (the 20,000 req/min self-DDoS), responsive fixes on team grid for the front-desk iPad.

---

## What's genuinely strong (do NOT touch)
Spacing discipline · tabular numerals everywhere · the 4 reference pages · the SEC-101 brand fence
(404-not-403) · the apply-flow disclosure/consent UX (best-in-class) · send-link's TanStack mutation
discipline · the welcome wizard's validation · settlements/transactions scope-honest redirects ·
sign-in's open-redirect + CSRF defenses.
