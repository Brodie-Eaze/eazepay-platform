import Link from 'next/link';
import { Panel, PanelHeader, HealthBar } from '../components/ae-panel';
import { applications, partners } from '../lib/master-data';
import {
  computeHealthScore,
  type HealthBand,
  type PartnerHealth,
} from '../lib/partner-health';
import { MonthlyChart, type MonthPoint } from './_command-center/MonthlyChart';
import { CreditDonut, type DonutSegment } from './_command-center/CreditDonut';

/**
 * Master Command Center — the daily-driver portfolio view, rebuilt to the
 * A&E command-center standard (navy hero band → clickable monthly volume +
 * funded charts → Partner Portfolio & Concentration).
 *
 * ONE honesty rule governs this page — the same rule as /insights: every
 * number is DERIVED at render from the application records the platform
 * actually has (lib/master-data.ts applications[] / partners[]).
 *
 * Brodie's three walkthrough asks, layered on without regressing the rebuild:
 *   #1 HOVER A BAR → SEE ITS NUMBER. Both monthly charts now render the
 *      client MonthlyChart (_command-center/MonthlyChart.tsx): hover/focus a
 *      populated bar → A&E tooltip with that month's exact value. Bars stay
 *      click-through Links to /applications?month=YYYY-MM; empty months inert.
 *   #2 CREDIT INSIGHTS DONUT, REAL. A real FICO-band distribution derived
 *      from applications[].fico (standard bands), rendered as the A&E donut
 *      (_command-center/CreditDonut.tsx) with hover-% per segment. Honest-
 *      empty ("No credit data yet") when nothing is scored. Navy→light-blue
 *      ramp only. Changes daily as real credit flows through applications.
 *   #3 KPI DELTAS, light green-up / light red-down — the ONE sanctioned
 *      green/red on this page (Brodie override of the house no-green/red rule,
 *      Command Center KPI deltas ONLY). kpiDelta() builds the mechanism; it
 *      lights up automatically when a REAL prior period exists. There is NO
 *      prior-period data on record today, so deltas render absent — NEVER
 *      fabricated to show the colors.
 *
 * What this page replaced (the amateur tells that were here before):
 *   - Partner LEADERBOARD + trophy on #1 → Partner Portfolio &
 *     Concentration: top partners framed as RISK (funded $, share-of-total
 *     as the anchor column, approval, health). A quiet "concentration" tag
 *     marks a partner whose share clears the threshold — never red, never a
 *     winner.
 *   - Hardcoded KPIs ('478' submitted, '70' approved, fixed +12% / −15%
 *     deltas) → real counts off applications[]. Deltas now go through
 *     kpiDelta() and only render when a REAL prior period exists (#3).
 *   - Monthly chart arrays with zeroed future months (Apr/May = 0) → real
 *     per-month buckets derived from application dates; the axis spans only
 *     the months the records actually cover. Every month with data is a
 *     CLICKABLE bar → /applications?month=YYYY-MM, now with a hover tooltip
 *     (#1). Months with no records are inert + visibly empty (no fake bar).
 *   - Credit-insights donut (center "35" while the legend summed to 44,
 *     unlabeled) → rebuilt REAL (#2): a FICO-band distribution derived from
 *     applications[].fico, with hover-% per band; honest-empty when nothing
 *     is scored. Never hardcoded.
 */

/* ----------------------------------------------------------------------- */
/*  Formatting helpers — reuse the /insights money form; one date helper.   */
/* ----------------------------------------------------------------------- */

const fmtUsd = (cents: number) => `$${Math.round(cents / 100).toLocaleString('en-US')}`;
const fmtUsdCompact = (cents: number) => {
  const d = cents / 100;
  if (d >= 1_000_000) return `$${(d / 1_000_000).toFixed(1)}M`;
  if (d >= 1_000) return `$${Math.round(d / 1_000)}K`;
  return `$${Math.round(d)}`;
};
const fmtPct = (n: number, decimals = 1) => `${(n * 100).toFixed(decimals)}%`;

const MONTH_ABBR = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** "2026-05" → "May 2026" — label for the bars + the applications month filter. */
function monthLabel(ym: string): string {
  const [y, m] = ym.split('-');
  return `${MONTH_ABBR[Number(m) - 1] ?? ''} ${y}`;
}
const MONTH_FULL = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
function fmtDay(iso: string | undefined): string {
  if (!iso) return '—';
  const [y, m, d] = iso.split('-');
  if (!y || !m || !d) return iso;
  return `${MONTH_FULL[Number(m) - 1] ?? ''} ${Number(d)}, ${y}`;
}

/* ----------------------------------------------------------------------- */
/*  Derivations — every figure on this page traces to applications[].       */
/* ----------------------------------------------------------------------- */

const totalApps = applications.length;
const fundedApps = applications.filter((a) => a.status === 'funded');
const fundedCount = fundedApps.length;
const fundedCents = fundedApps.reduce((s, a) => s + a.amountCents, 0);

const approvedPlus = applications.filter(
  (a) => a.status === 'approved' || a.status === 'funded',
).length;
const declinedCount = applications.filter((a) => a.status === 'declined').length;
const decidedCount = approvedPlus + declinedCount;

const approvalRate = decidedCount > 0 ? approvedPlus / decidedCount : null;
const avgDealCents = fundedCount > 0 ? Math.round(fundedCents / fundedCount) : null;
const pullThrough = totalApps > 0 ? fundedCount / totalApps : null;

/* Actual record window — derived from the data, never an invented period. */
const sortedDates = applications.map((a) => a.date).sort();
const firstDate = sortedDates[0];
const lastDate = sortedDates[sortedDates.length - 1];
const recordWindow = `${fmtDay(firstDate)} – ${fmtDay(lastDate)}`;

/* ----------------------------------------------------------------------- */
/*  Monthly series — derived buckets across the REAL record range only.     */
/*                                                                          */
/*  The axis spans first→last application month inclusive (no future        */
/*  months invented). Each month carries its real application count and     */
/*  real funded-dollar sum; months the records don't touch render inert     */
/*  and visibly empty. A month with ANY application data is clickable and    */
/*  routes to /applications?month=YYYY-MM (the applications page reads that  */
/*  param to pre-select its month filter).                                  */
/* ----------------------------------------------------------------------- */

interface MonthBucket {
  ym: string; // 2026-05
  label: string; // May 2026
  short: string; // May
  apps: number;
  fundedCents: number;
}

function buildMonthAxis(): MonthBucket[] {
  if (!firstDate || !lastDate) return [];
  const start = firstDate.slice(0, 7).split('-');
  const end = lastDate.slice(0, 7).split('-');
  const sy = Number(start[0]);
  const sm = Number(start[1]);
  const ey = Number(end[0]);
  const em = Number(end[1]);
  if (!sy || !sm || !ey || !em) return [];

  const axis: MonthBucket[] = [];
  let y = sy;
  let m = sm;
  // Guard the loop so a malformed range can't spin forever.
  for (let guard = 0; guard < 240; guard += 1) {
    const ym = `${y}-${String(m).padStart(2, '0')}`;
    axis.push({ ym, label: monthLabel(ym), short: MONTH_ABBR[m - 1] ?? ym, apps: 0, fundedCents: 0 });
    if (y === ey && m === em) break;
    m += 1;
    if (m > 12) {
      m = 1;
      y += 1;
    }
  }
  const byYm = new Map(axis.map((b) => [b.ym, b]));
  for (const a of applications) {
    const b = byYm.get(a.date.slice(0, 7));
    if (!b) continue;
    b.apps += 1;
    if (a.status === 'funded') b.fundedCents += a.amountCents;
  }
  return axis;
}

const monthAxis = buildMonthAxis();
const maxMonthApps = Math.max(1, ...monthAxis.map((b) => b.apps));
const maxMonthFunded = Math.max(1, ...monthAxis.map((b) => b.fundedCents));

/* The chart heights are computed here (server) so the client MonthlyChart
 * stays a thin interactivity shell. heightPx scales each populated month
 * against the metric's max; empty months get 0 and render as a baseline tick. */
const CHART_BODY_PX = 168 - 22; // chart height minus the on-bar label row.

function toMonthPoints(
  max: number,
  valueFor: (b: MonthBucket) => number,
  valueShort: (b: MonthBucket) => string,
  tooltipFor: (b: MonthBucket) => string,
): MonthPoint[] {
  return monthAxis.map((b) => {
    const populated = b.apps > 0;
    const v = valueFor(b);
    return {
      ym: b.ym,
      label: b.label,
      short: b.short,
      populated,
      heightPx: max === 0 ? 0 : Math.round((v / max) * CHART_BODY_PX),
      valueShort: populated ? valueShort(b) : '',
      tooltip: tooltipFor(b),
    };
  });
}

const appPoints = toMonthPoints(
  maxMonthApps,
  (b) => b.apps,
  (b) => String(b.apps),
  (b) => `${b.label} · ${b.apps.toLocaleString('en-US')} ${b.apps === 1 ? 'submission' : 'submissions'}`,
);

const fundedPoints = toMonthPoints(
  maxMonthFunded,
  (b) => b.fundedCents,
  (b) => (b.fundedCents > 0 ? fmtUsdCompact(b.fundedCents) : '$0'),
  (b) => `${b.label} · ${fmtUsd(b.fundedCents)} funded`,
);

/* ----------------------------------------------------------------------- */
/*  Credit Insights — REAL FICO-band distribution (Brodie ask #2).          */
/*                                                                          */
/*  Bucketed straight off applications[].fico into the standard bands. This */
/*  is DERIVED at render: it shifts as new scored applications land, exactly */
/*  as Brodie wants ("that circle should change daily based on the credit   */
/*  actually being checked"). Nothing about the distribution is hardcoded.  */
/*                                                                          */
/*  Honest-empty: applications with no usable score (fico <= 0 / NaN) are    */
/*  excluded; if none qualify, segments is empty and the donut shows "No     */
/*  credit data yet" rather than an invented ring.                          */
/*                                                                          */
/*  Colors: A&E navy→light-blue ramp only — highest band the lightest blue,  */
/*  lowest band navy. No green/red, no rainbow.                              */
/* ----------------------------------------------------------------------- */

interface FicoBandDef {
  key: string;
  label: string;
  min: number; // inclusive
  color: string; // A&E navy→light-blue ramp
}

/** Standard FICO bands, ordered high → low (light blue → navy on the ramp). */
const FICO_BANDS: FicoBandDef[] = [
  { key: '760+', label: '760+ · Super-prime', min: 760, color: '#BFDBFE' },
  { key: '700-759', label: '700–759 · Prime', min: 700, color: '#60A5FA' },
  { key: '660-699', label: '660–699 · Near-prime', min: 660, color: '#3B82F6' },
  { key: '620-659', label: '620–659 · Subprime', min: 620, color: '#1E3A8A' },
  { key: '<620', label: '<620 · Deep subprime', min: 0, color: '#0F172A' },
];

const scoredApps = applications.filter((a) => typeof a.fico === 'number' && a.fico > 0);
const scoredCount = scoredApps.length;

const ficoCounts = new Map<string, number>(FICO_BANDS.map((band) => [band.key, 0]));
for (const a of scoredApps) {
  const band = FICO_BANDS.find((band) => a.fico >= band.min);
  if (band) ficoCounts.set(band.key, (ficoCounts.get(band.key) ?? 0) + 1);
}

/* Only bands that actually occur become segments (no zero-width arcs). */
const creditSegments: DonutSegment[] = FICO_BANDS.map((band) => {
  const count = ficoCounts.get(band.key) ?? 0;
  return {
    key: band.key,
    label: band.label,
    count,
    fraction: scoredCount > 0 ? count / scoredCount : 0,
    color: band.color,
  };
}).filter((seg) => seg.count > 0);

/* ----------------------------------------------------------------------- */
/*  KPI delta mechanism (Brodie ask #3) — the ONE sanctioned green/red on    */
/*  this page. Brodie explicitly overrode the house no-green/red rule for    */
/*  Command Center KPI deltas ONLY: light green ▲ for up, light red ▼ for    */
/*  down. Everything else on the page stays strictly A&E navy/blue.          */
/*                                                                          */
/*  HONESTY: kpiDelta() returns null unless a REAL prior-period value is     */
/*  passed. There is NO prior-period history on record today, so every call  */
/*  below passes `undefined` and NO delta renders — the colors stay dark     */
/*  until real history flows. We do NOT fabricate a prior value to show the  */
/*  green/red. When period history lands, pass it in and the deltas light    */
/*  up automatically.                                                        */
/* ----------------------------------------------------------------------- */

interface KpiDelta {
  /** Formatted magnitude, e.g. "+8.2%". */
  value: string;
  direction: 'up' | 'down' | 'flat';
  /** Tailwind tint class — the sanctioned soft green/red (no bright tones). */
  tint: string;
  arrow: string;
}

/**
 * Build a KPI delta from a current + prior value. Returns null when there is
 * no real prior period — the mechanism that lights up once history exists.
 * `prior` is intentionally optional so callers can wire it the day a true
 * prior-period figure is available; passing undefined = no delta (today).
 */
function kpiDelta(current: number, prior: number | undefined): KpiDelta | null {
  if (prior === undefined || !Number.isFinite(prior) || prior === 0) return null;
  const pct = (current - prior) / Math.abs(prior);
  if (Math.abs(pct) < 0.0005) {
    return { value: '0.0%', direction: 'flat', tint: 'text-muted', arrow: '–' };
  }
  const up = pct > 0;
  return {
    value: `${up ? '+' : '−'}${(Math.abs(pct) * 100).toFixed(1)}%`,
    direction: up ? 'up' : 'down',
    // Soft tints — the sanctioned green/red. Not bright (no -500/-600 saturation jumps).
    tint: up ? 'text-emerald-600' : 'text-rose-600',
    arrow: up ? '▲' : '▼',
  };
}

/* Prior-period values are not on record yet → undefined everywhere. This is
 * the seam: when a real prior period exists, replace `undefined` with the
 * prior figure and the colored delta appears with no other change. */
const totalAppsDelta = kpiDelta(totalApps, undefined);
const approvalRateDelta = approvalRate !== null ? kpiDelta(approvalRate, undefined) : null;
const fundedCountDelta = kpiDelta(fundedCount, undefined);
const avgDealDelta = avgDealCents !== null ? kpiDelta(avgDealCents, undefined) : null;
const pullThroughDelta = pullThrough !== null ? kpiDelta(pullThrough, undefined) : null;

/* ----------------------------------------------------------------------- */
/*  Partner Portfolio & Concentration — the leaderboard's honest            */
/*  replacement. Top partners by funded $, framed as RISK: the anchor       */
/*  column is SHARE of total funded, not rank. A partner clearing the       */
/*  concentration threshold gets a quiet muted tag (never red, never a      */
/*  trophy).                                                                 */
/* ----------------------------------------------------------------------- */

/** Share above this fraction of total funded earns the concentration tag. */
const CONCENTRATION_THRESHOLD = 0.22;

/** Reference date for the health score — fixed so server render is stable. */
const HEALTH_AS_OF = lastDate ? new Date(`${lastDate}T00:00:00Z`) : new Date('2026-05-09T00:00:00Z');

interface PortfolioRow {
  id: string | null;
  name: string;
  fundedCents: number;
  share: number; // fraction of total funded
  approvalRate: number | null;
  health: PartnerHealth | null;
}

/* Funded $ per partner is the partner roster's own net figure where it
 * exists (the canonical all-time funded volume), grouped by partner id. */
const totalNetCents = partners.reduce((s, p) => s + p.netCents, 0);

const portfolioRows: PortfolioRow[] = partners
  .map((p) => {
    const decided = applications.filter(
      (a) =>
        a.partner.toLowerCase() === p.legalName.toLowerCase() &&
        (a.status === 'approved' || a.status === 'funded' || a.status === 'declined'),
    );
    const positives = decided.filter((a) => a.status !== 'declined').length;
    const partnerApps = applications.filter(
      (a) => a.partner.toLowerCase() === p.legalName.toLowerCase(),
    );
    const health = computeHealthScore(p, {
      uiStatus: p.status === 'approved' ? 'Approved' : p.status === 'pending' ? 'Pending' : 'Suspended',
      applications: partnerApps,
      asOf: HEALTH_AS_OF,
    });
    return {
      id: p.id,
      name: p.legalName,
      fundedCents: p.netCents,
      share: totalNetCents > 0 ? p.netCents / totalNetCents : 0,
      approvalRate: decided.length > 0 ? positives / decided.length : null,
      health,
    };
  })
  .sort((a, b) => b.fundedCents - a.fundedCents)
  .slice(0, 6);

const concentratedShare = portfolioRows[0]?.share ?? 0;

/* ----------------------------------------------------------------------- */
/*  A&E table chrome — same grid pattern as /insights + /control-panel.     */
/* ----------------------------------------------------------------------- */

const TBL_HEAD =
  'grid grid-cols-12 px-5 py-3 text-[11px] uppercase tracking-[0.08em] font-medium text-muted border-b border-line2';
const TBL_ROW =
  'grid grid-cols-12 items-center px-5 py-3 text-[12px] border-b border-line2 last:border-b-0 hover:bg-paper/70';

function HeroKpi({
  label,
  value,
  hint,
  delta,
}: {
  label: string;
  value: React.ReactNode;
  hint?: string;
  /* The ONE sanctioned green/red on this page (Brodie ask #3). null = no real
   * prior period on record → nothing renders (no fabricated colored delta). */
  delta?: KpiDelta | null;
}) {
  return (
    <div>
      <p className="text-[10px] font-medium uppercase tracking-[0.12em] text-white/45">{label}</p>
      <div className="mt-0.5 flex items-baseline gap-1.5">
        <p className="numeric text-[15px] font-semibold tracking-tight">{value}</p>
        {delta && (
          <span
            className={`numeric inline-flex items-center gap-0.5 rounded px-1 text-[10px] font-semibold bg-white/10 ${delta.tint}`}
            title={`vs prior period: ${delta.value}`}
          >
            <span aria-hidden>{delta.arrow}</span>
            {delta.value}
          </span>
        )}
      </div>
      {hint && <p className="text-[10px] leading-tight text-white/40">{hint}</p>}
    </div>
  );
}

const BAND_LABEL: Record<HealthBand, string> = {
  healthy: 'Healthy',
  watch: 'Watch',
  'at-risk': 'At-risk',
};

/* ----------------------------------------------------------------------- */
/*  Page                                                                    */
/* ----------------------------------------------------------------------- */

export default function CommandCenter() {
  return (
    <div className="px-4 sm:px-7 pt-5 pb-8 space-y-4">
      {/* Breadcrumbs */}
      <nav
        aria-label="Breadcrumb"
        className="flex items-center gap-1.5 text-[10px] uppercase tracking-[0.1em] text-muted font-semibold flex-wrap"
      >
        <span>Master</span>
        <span className="text-soft" aria-hidden>
          /
        </span>
        <span aria-current="page">Command Center</span>
      </nav>

      {/* Navy hero band — one real headline number + a rail of real KPIs. */}
      <section className="relative overflow-hidden rounded-xl border border-ink2 bg-gradient-to-br from-[#0B1220] via-[#111d34] to-[#0F172A] p-4 text-white lg:p-5">
        <div
          aria-hidden
          className="pointer-events-none absolute inset-0 opacity-[0.06]"
          style={{
            backgroundImage:
              'linear-gradient(rgba(255,255,255,0.4) 1px, transparent 1px), linear-gradient(90deg, rgba(255,255,255,0.4) 1px, transparent 1px)',
            backgroundSize: '32px 32px',
          }}
        />
        <div
          aria-hidden
          className="pointer-events-none absolute -right-24 -top-24 h-[300px] w-[300px] rounded-full opacity-25"
          style={{
            background: 'radial-gradient(circle, rgba(96,165,250,0.7) 0%, rgba(96,165,250,0) 70%)',
          }}
        />
        <div className="relative">
          <p className="text-[10px] font-semibold uppercase tracking-[0.16em] text-white/45">
            COMMAND CENTER · PORTFOLIO &amp; FUNDING · RECORDS {recordWindow}
          </p>
          <h1 className="mt-1.5 text-[15px] font-semibold tracking-tight">Funded volume</h1>
          <p className="numeric mt-2 text-[30px] font-bold leading-none tracking-tight">
            {fmtUsd(fundedCents)}
          </p>
          <p className="mt-1.5 text-[11px] text-white/40">
            total funded · sum of funded applications&apos; amounts · {fundedCount} loans
          </p>

          {/* KPI rail — each figure with its derivation, no deltas. */}
          <div className="mt-4 grid grid-cols-2 gap-x-6 gap-y-3 border-t border-white/10 pt-3 md:grid-cols-3 lg:grid-cols-5">
            {/* Deltas (#3) are wired through but null today — no prior period
                on record, so the sanctioned green/red stays absent. */}
            <HeroKpi
              label="Applications received"
              value={String(totalApps)}
              hint="all application records"
              delta={totalAppsDelta}
            />
            <HeroKpi
              label="Approval rate"
              value={approvalRate !== null ? fmtPct(approvalRate) : '—'}
              hint={
                decidedCount > 0 ? `${approvedPlus} of ${decidedCount} decided` : 'no decided applications'
              }
              delta={approvalRateDelta}
            />
            <HeroKpi
              label="Funded loans"
              value={String(fundedCount)}
              hint="status = funded"
              delta={fundedCountDelta}
            />
            <HeroKpi
              label="Avg deal"
              value={avgDealCents !== null ? fmtUsd(avgDealCents) : '—'}
              hint="per funded loan"
              delta={avgDealDelta}
            />
            <HeroKpi
              label="Pull-through"
              value={pullThrough !== null ? fmtPct(pullThrough) : '—'}
              hint={`${fundedCount} funded of ${totalApps} received`}
              delta={pullThroughDelta}
            />
          </div>
        </div>
      </section>

      {/* Row 1 — clickable monthly charts (application volume + funded $). */}
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
        <Panel>
          <PanelHeader
            title="Application volume by month"
            description="Derived from application record dates — click a month to drill in"
            action={<span className="numeric text-[11px] text-soft">{totalApps} total</span>}
          />
          <div className="p-5">
            {monthAxis.length === 0 ? (
              <p className="py-6 text-sm text-soft">No application records on file.</p>
            ) : (
              <MonthlyChart
                points={appPoints}
                metricNote="applications per month, derived from record dates"
              />
            )}
          </div>
        </Panel>

        <Panel>
          <PanelHeader
            title="Funded amount by month"
            description="Sum of funded applications per month — click a month to drill in"
            action={<span className="numeric text-[11px] text-soft">{fmtUsdCompact(fundedCents)}</span>}
          />
          <div className="p-5">
            {monthAxis.length === 0 ? (
              <p className="py-6 text-sm text-soft">No funded records on file.</p>
            ) : (
              <MonthlyChart
                points={fundedPoints}
                metricNote="funded $ per month, sum of funded amounts"
              />
            )}
          </div>
        </Panel>
      </div>

      {/* Row 1.5 — Credit Insights donut (#2): REAL FICO-band distribution
          derived from applications[].fico, hover-% per segment, honest-empty
          when nothing is scored. Navy→light-blue ramp only. */}
      <Panel>
        <PanelHeader
          title="Credit insights"
          description="FICO-band mix across scored applications — derived live from the application flow"
          action={
            <span className="numeric text-[11px] text-soft">
              {scoredCount} scored of {totalApps}
            </span>
          }
        />
        <div className="p-5">
          <CreditDonut segments={creditSegments} total={scoredCount} />
          <p className="mt-4 border-t border-line2 pt-2.5 text-[10.5px] text-soft">
            bands bucketed from applications[].fico (760+ / 700–759 / 660–699 / 620–659 / &lt;620) ·
            shifts as new credit is checked through the application flow · hover a segment for its
            share &amp; count · honest-empty when no application carries a score.
          </p>
        </div>
      </Panel>

      {/* Row 2 — Partner Portfolio & Concentration (the leaderboard's
          honest replacement: top partners framed as RISK, share-of-total
          the anchor column, quiet concentration tag — no trophy). */}
      <Panel>
        <PanelHeader
          title="Partner portfolio &amp; concentration"
          description="Top partners by funded volume · all-time — share of total funded is the risk signal"
          action={
            <Link href="/control-panel" className="text-xs text-blue-500 hover:underline">
              Control panel →
            </Link>
          }
        />
        {portfolioRows.length === 0 ? (
          <p className="px-5 py-6 text-sm text-soft">No partner funding on record.</p>
        ) : (
          <>
            <div className={TBL_HEAD}>
              <div className="col-span-4">Partner</div>
              <div className="col-span-3 text-right">Funded $ · share</div>
              <div className="col-span-2 text-right">Approval</div>
              <div className="col-span-3">Health</div>
            </div>
            {portfolioRows.map((p) => {
              const concentrated = p.share >= CONCENTRATION_THRESHOLD;
              return (
                <div key={p.name} className={TBL_ROW}>
                  {/* PARTNER */}
                  <div className="col-span-4 min-w-0 flex items-center gap-2">
                    {p.id ? (
                      <Link
                        href={`/control-panel/${p.id}`}
                        className="truncate text-[12.5px] font-medium text-ink hover:text-blue-500 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-border-focus rounded"
                      >
                        {p.name}
                      </Link>
                    ) : (
                      <span className="truncate text-[12.5px] font-medium text-ink">{p.name}</span>
                    )}
                    {concentrated && (
                      <span
                        className="shrink-0 inline-flex items-center rounded border border-line bg-paper px-1.5 py-0.5 text-[10px] font-medium text-muted"
                        title={`This partner is ${fmtPct(p.share, 0)} of total funded volume — a concentration to watch.`}
                      >
                        concentration
                      </span>
                    )}
                  </div>
                  {/* FUNDED $ · SHARE — the anchor column. Share leads the eye. */}
                  <div className="col-span-3 text-right">
                    <span className="numeric text-[12.5px] font-bold tracking-tight text-ink">
                      {fmtPct(p.share, 0)}
                    </span>
                    <span className="numeric text-[11px] text-muted"> · {fmtUsdCompact(p.fundedCents)}</span>
                    {/* Share bar — the visual weight of the concentration. */}
                    <div className="mt-1 ml-auto bar-track w-24">
                      <div
                        className={`h-full rounded-full ${concentrated ? 'bg-ink' : 'bg-blue-500'}`}
                        style={{ width: `${Math.max(2, Math.round(p.share * 100))}%` }}
                      />
                    </div>
                  </div>
                  {/* APPROVAL */}
                  <div className="numeric col-span-2 text-right text-[12px] text-ink2">
                    {p.approvalRate !== null ? fmtPct(p.approvalRate, 0) : '—'}
                  </div>
                  {/* HEALTH */}
                  <div className="col-span-3">
                    {p.health ? (
                      <div
                        className="flex items-center gap-2"
                        title={p.health.reasons[0] ?? 'No active risk factors'}
                      >
                        <HealthBar score={p.health.score} band={p.health.band} width="w-16" />
                        <span className="text-[10.5px] text-muted">{BAND_LABEL[p.health.band]}</span>
                      </div>
                    ) : (
                      <span className="text-[12px] text-soft">—</span>
                    )}
                  </div>
                </div>
              );
            })}
            <div className="px-5 py-2.5 text-[10.5px] text-soft border-t border-line2">
              share = partner funded ÷ total funded across all partners · a partner above{' '}
              {Math.round(CONCENTRATION_THRESHOLD * 100)}% carries a concentration tag (a risk flag,
              not a ranking) · approval = (approved + funded) ÷ decided · health from{' '}
              <span className="numeric">lib/partner-health</span>.
              {concentratedShare >= CONCENTRATION_THRESHOLD && portfolioRows[0]
                ? ` Top partner ${portfolioRows[0].name} holds ${fmtPct(concentratedShare, 0)} of funded volume — the book's single largest concentration.`
                : ' No single partner clears the concentration threshold.'}
            </div>
          </>
        )}
      </Panel>
    </div>
  );
}
