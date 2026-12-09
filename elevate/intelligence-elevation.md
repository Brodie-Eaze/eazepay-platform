## ELEVATE Report — EazePay Core Intelligence Cluster

---

### 1. Current Scores

| Dimension | Score | Rationale |
|---|---|---|
| Correctness | 8/100 | 100% hardcoded mock data, internal KPI inconsistencies (478 vs 512 submitted), donut center "35" contradicts sum of 44, leaderboard stats fabricated arithmetically |
| Robustness | 12/100 | No auth gate, no error boundaries, CSRF falls back to empty string, cross-tenant leak via string match, bar chart overflow on real data, no empty states |
| Speed | 22/100 | No real data means no latency — but also no caching strategy, no TanStack Query, no streaming, no skeleton states. "Fast" because it's fiction. |
| Clarity | 31/100 | Visually competent but catastrophically scoped wrong — operator-grade compliance analytics served raw to a sales ISO partner. Alex Chen's "CFO terminal on day one" problem is real. |
| Delight | 28/100 | The funnel chart drop-off coloring is genuinely good. Status pills are consistent. But "admin@eaze.test" in the user menu, zero months for Apr/May, and a donut that doesn't add up destroy trust faster than any delight is built. |
| Would the 0.0001% ship this? | 4/100 | No. Every number is fiction. There is no auth. Real PII is baked into the JS bundle. The wrong user sees the wrong screen. Stripe would burn this branch. |
| **OVERALL** | **17/100** | Strong design system, fundamentally unshippable. The bones are excellent. The building has no plumbing. |

---

### 2. Ranked Recommendations

---

#### R1 — Role-Aware Portal Bifurcation: Partner Home vs. Operator Intelligence
**Impact: HIGH | Effort: MEDIUM (2-3 days)**

**The Leap**
When Alex logs in as a MedPay ISO partner, the system reads his session role and renders his portal — never the master operator view. No switcher required. The first screen he sees is his own performance: this month's submissions, his approval rate, his commission pipeline, and one clear action ("Send application link to a new practice"). The master Command Center is unreachable from a partner session — not hidden, not filtered — a different route tree entirely, protected by middleware at the edge.

**Current State**
Both surfaces share the same route tree. The brand switcher is the only escape hatch, it's invisible to first-timers, and even after switching, the Insights page renders the same operator-grade compliance analytics.

**Files to change**
- `middleware.ts` — add role assertion: `master/*` routes require `tier === 'master'`; redirect partner sessions to `/v/[brand]`
- `app/v/[brand]/page.tsx` — build the partner home: personal KPIs (my submissions this month, my approval rate, my funded volume, my commission YTD), pipeline funnel scoped to this partner's applications, one CTA
- `app/master/` routes — wrap every page in `requireMasterSession()` server component guard
- `lib/master-data.ts` — replace `applicationsForPartner()` string-match with FK join on `partner.id`

---

#### R2 — Wire Real Data: TanStack Query + BFF Streaming
**Impact: HIGH | Effort: HIGH (3-5 days)**

**The Leap**
Every KPI card, every chart, every table subscribes to a real endpoint. The Command Center uses `useQuery` with 30-second stale time and shows skeleton states on first load. Critical KPIs (funded today, current manual review queue depth) use `useQuery` with 10-second `refetchInterval` so the operator sees live data without a page refresh. The "Refreshed" timestamp in the page header updates automatically. When the BFF returns an error, a banner appears ("Dashboard data unavailable — showing last cached values") rather than a white screen.

**Current State**
Every single data source is a compile-time constant. The comment even says "swap for TanStack query when wired." There is no `useEffect`, no `fetch`, no real-time anything.

**Files to change**
- `lib/api-client.ts` — add `useApi<T>(path, options)` TanStack Query wrapper with error/loading states
- `app/master/command-center/page.tsx` — replace all inline const data with `useQuery` calls to `/admin/dashboard`, `/admin/partners/leaderboard`, `/admin/kpis`
- `app/master/insights/page.tsx` — replace all inline const arrays with `useQuery` calls to `/admin/insights/*` endpoints
- `components/ErrorBoundary.tsx` — add React error boundary wrapping both pages
- `app/master/layout.tsx` — add `<Suspense>` boundaries with `<SkeletonDashboard />` fallback

---

#### R3 — Fix the Three Critical Security Gaps (Auth Gate, Tenant Isolation, CSRF)
**Impact: HIGH | Effort: LOW-MEDIUM (1-2 days)**

**The Leap**
These are not product improvements — they are the minimum bar to not be negligent. Ship them before anything else. A partner who guesses `/master/command-center` should get a 403, not aggregate lender win rates and a fair-lending compliance table.

**Current State**
No server-side session check on master routes. Cross-tenant query matches on free-text legal name string. CSRF token silently passes as empty string.

**Files to change**
- `middleware.ts` — add `matcher: ['/master/:path*']` with `requireRole('master')` check; return `NextResponse.redirect('/403')` on failure
- `lib/master-data.ts` — `applicationsForPartner()`: replace `a.partner.toLowerCase() === partner.legalName.toLowerCase()` with `a.partnerId === partner.id` (requires schema migration to add `partnerId` FK on applications)
- `lib/api-client.ts` — `readCsrfCookieFromDocument()`: throw or return `null` when cookie absent; in `apiRequest()`, guard `if (!csrfToken) throw new Error('CSRF token missing')` for state-changing methods (POST/PATCH/DELETE)

---

#### R4 — Partner Performance Dashboard: "My Numbers, Right Now"
**Impact: HIGH | Effort: MEDIUM (2-3 days)**

**The Leap**
Alex's Insights page should answer exactly three questions he has when he logs in: (1) How many applications did I submit this month and how does that compare to last month? (2) What is my approval rate and what's killing my declines? (3) What did I earn, and when does it hit? The page opens with those three KPIs in a 3-up strip, large, clear, and scoped with a "Showing: Your account · MedPay · June 2026" scope banner at the top of every data section. Below that: his personal funnel (not the platform funnel), his top 3 decline reasons (actionable — "DTI too high on 4 applications: these customers needed a co-borrower"), and his commission statement with a "Next payout: June 15 · est. $2,840" card.

The existing Decisioning Insights page stays — but it's accessible via a "Platform analytics" tab or link clearly labeled as operator-grade data, not the default view for partners.

**Current State**
The Insights page for `/v/med-pay/insights` renders the identical operator compliance analytics page. Alex's personal performance data does not exist anywhere in the product.

**Files to change**
- `app/v/[brand]/insights/page.tsx` — complete rebuild as partner-scoped view; 3 personal KPIs, personal funnel, top decline reasons with plain-English translation, commission YTD
- `components/ScopeIndicator.tsx` — new component: persistent banner showing "Showing: [Partner Name] · [Brand] · [Date range]" on every data-bearing page
- `lib/api-client.ts` — add `usePartnerInsights(partnerId, brand, dateRange)` query hook
- `app/v/[brand]/insights/operator/page.tsx` — move current Insights content here, accessible only to partners with `canViewPlatformAnalytics` permission

---

#### R5 — Fix the Donut, Fix the Currency Formatter, Fix the KPI Inconsistency
**Impact: MEDIUM | Effort: LOW (<1 day)**

**The Leap**
Every number on the screen agrees with every other number on the screen. The donut center shows the computed total (or a labeled metric, e.g. "44% scored"), not a hardcoded "35". The currency formatter uses a purpose-built compact formatter, not a regex that produces "$1,". The KPI grid pulls from a single source of truth — `masterKpis` — not inline JSX strings.

**Current State**
Donut center hardcoded "35", segments sum to 44. `formatCurrency + .replace(',000,000', 'M')` produces "$1," for $1.24M. Command Center shows 478 submitted while `masterKpis.totalSubmitted` is 512.

**Files to change**
- `app/master/command-center/page.tsx`:
  - `CreditDonut`: replace `<text>35</text>` with `<text>{total}</text>` (or a computed label like "Top band: Prime")
  - KPI grid: replace `value="478"` with `value={masterKpis.totalSubmitted.toString()}`, same for approved/funded
  - `formatFunded` already exists and is correct — use it for the Total Funded KPI instead of the broken regex: `value={formatFunded(masterKpis.totalFundedCents)}`
- `lib/api-client.ts`: replace `formatCurrency` regex usage at call sites with a standalone `formatCompactCurrency(cents)` function that handles non-round values correctly

---

#### R6 — Intelligent Anomaly Detection Layer
**Impact: HIGH | Effort: HIGH (3-5 days)**

**The Leap**
The vintage triangle already flags "+80bps" — but a human had to write that string. Build an anomaly engine that runs on the server after each BFF data refresh. It computes z-scores across a rolling 90-day baseline for: approval rate by FICO band, delinquency rate by vintage, lender SLA p95, and daily funded volume. Any metric that crosses 2-sigma triggers a banner in the Command Center with a plain-English explanation and a direct link to the affected chart section. "Summit Premier approval rate dropped 14pp week-over-week — verify lender configuration." The VintageCell for anomalous cells renders with a pulsing amber ring, not just a slightly deeper amber background.

This is the step from "dashboard that shows data" to "system that tells you when something is wrong."

**Current State**
The "+80bps" anomaly banner in the vintage triangle is a hardcoded string. The VintageCell component renders a smooth color ramp with no visual distinction for anomalous cells. There is no computed anomaly detection anywhere.

**Files to change**
- `lib/anomaly-engine.ts` — new: `detectAnomalies(snapshot: DashboardSnapshot): Anomaly[]` — rolling z-score against 90d baseline, configurable sigma threshold per metric type
- `app/master/command-center/page.tsx` — add `<AnomalyRibbon anomalies={anomalies} />` at top of PageBody, only renders when anomalies.length > 0
- `app/master/insights/page.tsx` — `VintageCell`: accept `isAnomaly?: boolean` prop; render pulsing amber ring when true; pass from parent based on anomaly engine output
- `app/api/admin/anomalies/route.ts` — BFF endpoint that runs anomaly detection on latest snapshot, cached for 5 minutes

---

#### R7 — Lender Performance Intelligence: Route Optimizer Recommendations
**Impact: HIGH | Effort: HIGH (>3 days)**

**The Leap**
The Lender Win-Rate table is currently a read-only leaderboard. Make it an action surface. For each lender, show a "Route optimizer" column: a recommendation engine that, based on current approval rates, SLA p95, stip rate, and per-FICO-band performance, suggests whether to (a) increase routing share, (b) hold, or (c) reduce routing. ClearPath — degraded status, 51.2% approval, 16.2% stip rate, 904ms SLA — gets a red "Reduce routing" badge with one-click to open a routing override panel. Summit Premier — 88.1% approval, 3.1% stip, 412ms SLA — gets a green "Increase routing" badge. The recommendation is computed, not hardcoded, and recomputes every time data refreshes.

A second leap: clicking any lender row expands an inline drawer showing that lender's 30-day performance sparklines (approval rate trend, SLA trend, stip rate trend) without navigating away. Operators make routing decisions in context.

**Current State**
The lender table is a static read-only table. ClearPath is labeled "degraded" with no recommended action and no way to act from this page.

**Files to change**
- `lib/lender-scorer.ts` — new: `scoreLender(lender: LenderWinRow): LenderScore` — composite score from approval rate (40%), SLA p95 (30%), stip rate (20%), status (10%); outputs `recommendation: 'increase' | 'hold' | 'reduce'` with rationale string
- `app/master/insights/page.tsx` — lender table: add "Recommendation" column using `scoreLender()`; add expandable row with `<LenderDrawer>` showing sparklines
- `components/LenderDrawer.tsx` — new: inline expandable panel with 30d sparklines for approval, SLA, stip
- `app/api/admin/lender-routing/[id]/route.ts` — POST endpoint to create a routing override, called from the drawer CTA

---

#### R8 — Predictive Funded Volume Forecasting
**Impact: MEDIUM | Effort: HIGH (>3 days)**

**The Leap**
The "Funded Volume" bar chart currently shows 6 months of history with Apr and May at zero. Replace it with a 12-month view: 6 months actuals + 6 months forecast. The forecast uses a simple seasonal decomposition (month-over-month growth rate × trailing 3-month average) running on the server — no external ML dependency. The forecast bars render in a lighter shade with a dashed top border and a "Forecast" legend item. A confidence band (p25–p75) renders as a translucent fill behind the forecast bars. The current month shows actuals-to-date as a solid bar with a "partial" label.

Clicking any forecast bar opens a "What drives this forecast" tooltip: "Based on your trailing 90-day submission rate (+12% MoM), current lender approval rate (61.2%), and historical funded conversion (91.6%), we project $X–$Y funded in August."

**Current State**
6-month static bar chart, Apr and May hardcoded to zero with no explanation. No forward-looking data anywhere.

**Files to change**
- `lib/forecast-engine.ts` — new: `forecastFundedVolume(history: MonthlyVolume[], periods: number): ForecastResult[]` — seasonal decomp with confidence bands
- `app/master/command-center/page.tsx` — `BarChartGrey` → new `ForecastBarChart` component that accepts `actuals` and `forecast` series, renders distinction with styling and legend
- `components/ForecastBarChart.tsx` — new: SVG bar chart with forecast band, partial-month treatment, hover tooltip with driver explanation
- Also fix HIGH-3 bar overflow during this refactor: clamp `h = Math.min(chartH - 8, max === 0 ? 0 : (d.value / max) * (chartH - 8))`

---

#### R9 — Partner Cohort Comparison: "How Do I Rank?"
**Impact: MEDIUM | Effort: MEDIUM (2-3 days)**

**The Leap**
Every partner deserves to know where they stand — not by guessing from a leaderboard where they can't find themselves. The partner home shows: "Your approval rate: 68.4% · MedPay vertical median: 61.2% · Top quartile: 74.1%." Their position is shown on a simple distribution strip — a dot for them, a band for the median, a band for the top quartile. No other partner names are ever shown. This is privacy-safe benchmarking. The decline reason breakdown shows: "Your top reason: DTI too high (34%) · Vertical median: 28% — consider coaching your practices on applicant income documentation."

This transforms the platform from a passive reporting tool into an active coaching tool for partner performance improvement.

**Current State**
The leaderboard shows 5 partners by funded volume. A partner cannot find themselves. The percentile/rank position is not shown anywhere. Decline reasons are not translated into coaching language.

**Files to change**
- `app/v/[brand]/insights/page.tsx` — add `<PartnerBenchmark>` section with anonymized cohort positioning
- `components/PartnerBenchmark.tsx` — new: distribution strip showing partner position vs. vertical median and top quartile; no peer names exposed
- `app/api/v/[brand]/benchmark/route.ts` — BFF endpoint returning pre-aggregated cohort percentiles (never raw partner data, just distribution stats)
- `lib/coaching-engine.ts` — new: `translateDeclineReasons(reasons: DeclineReason[], peerMedian: DeclineReason[]): CoachingInsight[]` — plain-English coaching tips per reason

---

#### R10 — Strip PII from the JS Bundle + Scrub auditLog
**Impact: HIGH (compliance) | Effort: LOW (<2 hours)**

**The Leap**
No real email addresses, no real IP addresses, no PII in any client-side file. The auditLog in master-data.ts uses anonymous identifiers in all non-production environments. A pre-commit hook or CI lint rule catches `@` patterns in `lib/master-data.ts` and `lib/mock-data.ts` before they ship.

**Current State**
`brodie@amalafinance.com.au`, `sarah.park@partner.test`, `james@medfirst.com`, and real public IPs (`64.207.4.12`, `108.171.130.45`) are in `lib/master-data.ts` and will be baked into the Next.js client bundle.

**Files to change**
- `lib/master-data.ts` — replace `actorEmail: 'brodie@amalafinance.com.au'` with `actorEmail: 'operator_001@internal'`; replace all real IPs with RFC 5737 TEST-NET ranges only (`192.0.2.x`, `198.51.100.x`, `203.0.113.x`)
- `.github/workflows/ci.yml` or `package.json` scripts — add `grep -rE '[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}' apps/partner-portal/lib/` lint check that fails CI if real-looking emails appear in lib files

---

### 3. The One Thing

**Build the partner-scoped home screen with real data.**

Everything else on this list matters — but R4 (Partner Performance Dashboard) combined with R2 (real data) is the single change that transforms EazePay from "a demo that looks like a product" into "a product a partner will actually open every morning."

Right now, Alex Chen logs in and sees a CFO's terminal. He has no idea what any of it means, he can't find his own numbers, and the one chart he checks adds up to the wrong total. He calls his onboarding contact and never opens the portal again.

The moment Alex logs in and sees "MedPay · Your account · June 2026 — 23 apps submitted · 68% approval · $42,800 funded · Next payout June 15 est. $2,840," he has everything he came for in 3 seconds. He bookmarks it. He checks it on his phone between practice visits. He refers other ISOs because "their portal actually shows you your numbers."

The compliance analytics — the funnel, the vintage triangle, the fair-lending table — all of that is genuinely impressive infrastructure. But it's the wrong surface for the wrong user. Put the right data in front of the right person, with real numbers, on the first screen they see. That is the 10x.

The specific sequence: middleware auth gate (R3, 2 hours) → partner home screen with scoped KPIs (R4, 2 days) → wire one real BFF endpoint for those KPIs (R2 subset, 1 day) → deploy. Three days of focused work, and the portal goes from a liability to a retention asset.
