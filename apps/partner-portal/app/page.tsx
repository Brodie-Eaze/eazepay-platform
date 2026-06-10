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
import {
  HeroBand,
  type PeriodKey,
  type PeriodMetrics,
  type HeroDelta,
} from './_command-center/HeroBand';
import { ApprovalTrendLine, type TrendPoint } from './_command-center/ApprovalTrendLine';

/**
 * Master Command Center — the daily-driver portfolio view, rebuilt to the
 * A&E command-center standard and then reworked against Brodie's reference
 * hero image (the A&E Solutions Intelligence hero band).
 *
 * ONE honesty rule governs this page — the same rule as /insights: every
 * number is DERIVED at render from the application records the platform
 * actually has (lib/master-data.ts applications[] / partners[]).
 *
 * What the reference pass changed (kept everything Brodie loves —
 * real-derived data, no leaderboard, honest-or-empty):
 *   #1 HERO BAND → compact navy band matching the reference anatomy: eyebrow /
 *      thin subtitle / one big funded number / a working period segmented
 *      control (Today · WTD · MTD · QTD · YTD · T12 · All) / six hairline-
 *      separated KPI columns. The SERVER derives a metrics bucket per period
 *      from the real application dates; the client HeroBand switches between
 *      them. A period with no records shows 0 / "—", never fabricated. Default
 *      = T12 so the demo data (Apr–May 2026) is visible on load.
 *   #2 MONTHLY CHARTS → full trailing-12-months axis (ending the current
 *      month); LIGHT GREY bars (Brodie: blue was too much). Hover still shows
 *      the exact number; click still routes to /applications?month=YYYY-MM.
 *      Empty months render a baseline tick, not a fake bar.
 *   #3 CREDIT INSIGHTS → compact donut in a corner, restrained hover, sitting
 *      beside a real approval-rate-by-month LINE chart (both derived).
 *   #4 PARTNER PORTFOLIO → four properly-aligned columns
 *      (PARTNER | FUNDED $ · SHARE | APPROVAL | HEALTH) with the share + health
 *      bars rendering at their true widths.
 *
 * The honesty machinery is unchanged from the rebuild:
 *   - Partner Portfolio & Concentration (NOT a leaderboard): top partners
 *     framed as RISK, share-of-total the anchor, quiet concentration tag.
 *   - KPI deltas are the ONE sanctioned green/red (Brodie override) and only
 *     light up when a REAL prior period exists — none on record today, so they
 *     render absent. Never fabricated to show the colors.
 *   - Credit donut + approval line are derived live and honest-empty.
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

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTH_TITLE = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];
/** Date → "Tuesday, June 10" for the hero eyebrow. */
function fmtEyebrowDate(d: Date): string {
  return `${WEEKDAYS[d.getUTCDay()]}, ${MONTH_TITLE[d.getUTCMonth()]} ${d.getUTCDate()}`;
}
/** Date → "May 9" — for compact window labels. */
function fmtShortDay(d: Date): string {
  return `${MONTH_ABBR[d.getUTCMonth()]} ${d.getUTCDate()}`;
}

/* ----------------------------------------------------------------------- */
/*  The "now" anchor — the records date, so the demo data is always live.    */
/*                                                                          */
/*  Brodie's records run ~Apr–May 2026 while the wall-clock may be later.    */
/*  Anchoring "now" to the latest application date keeps every relative      */
/*  period (Today / WTD / MTD / …) meaningful against the data that exists,  */
/*  instead of pointing at an empty wall-clock month. The eyebrow shows this */
/*  anchor date so nothing is misrepresented.                               */
/* ----------------------------------------------------------------------- */

const sortedDates = applications.map((a) => a.date).sort();
const firstDate = sortedDates[0];
const lastDate = sortedDates[sortedDates.length - 1];

const NOW = lastDate ? new Date(`${lastDate}T00:00:00Z`) : new Date('2026-05-09T00:00:00Z');

/** Parse an application ISO date ("2026-05-04") to a UTC Date. */
function parseDay(iso: string): Date {
  return new Date(`${iso}T00:00:00Z`);
}

/* ----------------------------------------------------------------------- */
/*  Period windows — derived from the real application dates (Brodie ask #1) */
/*                                                                          */
/*  Each period resolves to an inclusive [start, end] UTC window relative   */
/*  to NOW (the records anchor). The server slices applications[] per window */
/*  and computes a full metrics bucket; the client HeroBand switches between */
/*  them. A window with no applications yields 0 / "—" — honest, never faked. */
/* ----------------------------------------------------------------------- */

function startOfWeek(d: Date): Date {
  // Week starts Monday (ISO-ish): back up to the most recent Monday.
  const day = d.getUTCDay(); // 0 = Sun
  const diff = (day + 6) % 7; // days since Monday
  const s = new Date(d);
  s.setUTCDate(d.getUTCDate() - diff);
  return s;
}
function startOfQuarter(d: Date): Date {
  const qStartMonth = Math.floor(d.getUTCMonth() / 3) * 3;
  return new Date(Date.UTC(d.getUTCFullYear(), qStartMonth, 1));
}
function monthsBack(d: Date, n: number): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - n, d.getUTCDate()));
}

function periodWindow(key: PeriodKey): { start: Date; end: Date } {
  const end = NOW;
  switch (key) {
    case 'today':
      return { start: NOW, end };
    case 'wtd':
      return { start: startOfWeek(NOW), end };
    case 'mtd':
      return { start: new Date(Date.UTC(NOW.getUTCFullYear(), NOW.getUTCMonth(), 1)), end };
    case 'qtd':
      return { start: startOfQuarter(NOW), end };
    case 'ytd':
      return { start: new Date(Date.UTC(NOW.getUTCFullYear(), 0, 1)), end };
    case 't12':
      return { start: monthsBack(NOW, 12), end };
    case 'all':
    default:
      return { start: firstDate ? parseDay(firstDate) : new Date('1970-01-01T00:00:00Z'), end };
  }
}

interface RawMetrics {
  total: number;
  approvedPlus: number;
  declined: number;
  decided: number;
  fundedCount: number;
  fundedCents: number;
  approvalRate: number | null;
  avgDealCents: number | null;
  pullThrough: number | null;
  start: Date;
  end: Date;
}

function metricsForWindow(start: Date, end: Date): RawMetrics {
  const rows = applications.filter((a) => {
    const d = parseDay(a.date);
    return d >= start && d <= end;
  });
  const funded = rows.filter((a) => a.status === 'funded');
  const fundedCount = funded.length;
  const fundedCents = funded.reduce((s, a) => s + a.amountCents, 0);
  const approvedPlus = rows.filter((a) => a.status === 'approved' || a.status === 'funded').length;
  const declined = rows.filter((a) => a.status === 'declined').length;
  const decided = approvedPlus + declined;
  return {
    total: rows.length,
    approvedPlus,
    declined,
    decided,
    fundedCount,
    fundedCents,
    approvalRate: decided > 0 ? approvedPlus / decided : null,
    avgDealCents: fundedCount > 0 ? Math.round(fundedCents / fundedCount) : null,
    pullThrough: rows.length > 0 ? fundedCount / rows.length : null,
    start,
    end,
  };
}

/* Build the six KPI columns Brodie named, in display order, for a window:
   Applications received · Approval rate · Funded loans · Avg deal ·
   Pull-through · Declined. Deltas pass undefined (no prior period on record). */
function buildKpis(m: RawMetrics): PeriodMetrics['kpis'] {
  const noDelta: HeroDelta | null = null; // seam for real prior-period history.
  return [
    {
      label: 'Applications received',
      value: String(m.total),
      sub: m.total === 1 ? '1 record in period' : `${m.total} records in period`,
      delta: noDelta,
    },
    {
      label: 'Approval rate',
      value: m.approvalRate !== null ? fmtPct(m.approvalRate) : '—',
      sub: m.decided > 0 ? `${m.approvedPlus} of ${m.decided} decided` : 'no decided apps',
      delta: noDelta,
    },
    {
      label: 'Funded loans',
      value: String(m.fundedCount),
      sub: 'status = funded',
      delta: noDelta,
    },
    {
      label: 'Avg deal',
      value: m.avgDealCents !== null ? fmtUsd(m.avgDealCents) : '—',
      sub: 'per funded loan',
      delta: noDelta,
    },
    {
      label: 'Pull-through',
      value: m.pullThrough !== null ? fmtPct(m.pullThrough) : '—',
      sub: `${m.fundedCount} funded of ${m.total} received`,
      delta: noDelta,
    },
    {
      label: 'Declined',
      value: String(m.declined),
      sub: m.decided > 0 ? `${fmtPct(m.decided > 0 ? m.declined / m.decided : 0, 0)} of decided` : 'none decided',
      delta: noDelta,
    },
  ];
}

function windowLabel(m: RawMetrics, key: PeriodKey): string {
  if (m.total === 0) return 'no records in this period';
  const loans = `${m.fundedCount} ${m.fundedCount === 1 ? 'loan' : 'loans'}`;
  if (key === 'today') return `${fmtShortDay(m.end)} · ${loans}`;
  return `${fmtShortDay(m.start)} – ${fmtShortDay(m.end)} · ${loans}`;
}

const PERIOD_KEYS: PeriodKey[] = ['today', 'wtd', 'mtd', 'qtd', 'ytd', 't12', 'all'];

const periodBuckets = PERIOD_KEYS.reduce((acc, key) => {
  const { start, end } = periodWindow(key);
  const m = metricsForWindow(start, end);
  acc[key] = {
    windowLabel: windowLabel(m, key),
    fundedVolume: fmtUsd(m.fundedCents),
    kpis: buildKpis(m),
  };
  return acc;
}, {} as Record<PeriodKey, PeriodMetrics>);

/* Default to the period that actually shows the demo data. The records sit in
   the trailing 12 months, so default = T12 (never empty on load); every other
   selector still functions and is honest. */
const DEFAULT_PERIOD: PeriodKey = 't12';

/* ----------------------------------------------------------------------- */
/*  All-time totals — still used by the panel chrome counts below.          */
/* ----------------------------------------------------------------------- */

const totalApps = applications.length;
const fundedApps = applications.filter((a) => a.status === 'funded');
const fundedCount = fundedApps.length;
const fundedCents = fundedApps.reduce((s, a) => s + a.amountCents, 0);

/* ----------------------------------------------------------------------- */
/*  Monthly series — FULL trailing-12-months axis (Brodie ask #2).          */
/*                                                                          */
/*  The axis is the 12 months ending the current (NOW) month, one bucket    */
/*  per month, even months with zero records — those render a baseline tick */
/*  in the chart, never a fabricated bar. Each month carries its real        */
/*  application count + real funded-dollar sum; a populated month is a       */
/*  clickable Link → /applications?month=YYYY-MM.                            */
/* ----------------------------------------------------------------------- */

interface MonthBucket {
  ym: string; // 2026-05
  label: string; // May 2026
  short: string; // May
  apps: number;
  fundedCents: number;
  /* decided/positives for the approval-rate trend line. */
  positives: number;
  decided: number;
}

function buildTrailing12Axis(): MonthBucket[] {
  const axis: MonthBucket[] = [];
  // Start 11 months before NOW's month, walk forward to NOW's month inclusive.
  for (let i = 11; i >= 0; i -= 1) {
    const d = new Date(Date.UTC(NOW.getUTCFullYear(), NOW.getUTCMonth() - i, 1));
    const ym = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
    axis.push({
      ym,
      label: monthLabel(ym),
      short: MONTH_ABBR[d.getUTCMonth()] ?? ym,
      apps: 0,
      fundedCents: 0,
      positives: 0,
      decided: 0,
    });
  }
  const byYm = new Map(axis.map((b) => [b.ym, b]));
  for (const a of applications) {
    const b = byYm.get(a.date.slice(0, 7));
    if (!b) continue;
    b.apps += 1;
    if (a.status === 'funded') b.fundedCents += a.amountCents;
    if (a.status === 'approved' || a.status === 'funded') {
      b.positives += 1;
      b.decided += 1;
    } else if (a.status === 'declined') {
      b.decided += 1;
    }
  }
  return axis;
}

const monthAxis = buildTrailing12Axis();
const maxMonthApps = Math.max(1, ...monthAxis.map((b) => b.apps));
const maxMonthFunded = Math.max(1, ...monthAxis.map((b) => b.fundedCents));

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

/* Approval-rate-by-month trend line (Brodie ask #3 — the metric beside the
   donut). Derived from the SAME trailing-12 axis: rate = positives ÷ decided
   per month; a month with no decided applications is a GAP (rate null), never
   a fabricated 0%. */
const approvalTrend: TrendPoint[] = monthAxis.map((b) => {
  const rate = b.decided > 0 ? b.positives / b.decided : null;
  return {
    ym: b.ym,
    short: b.short,
    rate,
    tooltip:
      rate !== null
        ? `${b.label} · ${fmtPct(rate, 0)} approved · ${b.positives} of ${b.decided} decided`
        : `${b.label} · no decided applications`,
  };
});

/* ----------------------------------------------------------------------- */
/*  Credit Insights — REAL FICO-band distribution (unchanged honesty).      */
/* ----------------------------------------------------------------------- */

interface FicoBandDef {
  key: string;
  label: string;
  min: number; // inclusive
  color: string; // A&E navy→light-blue ramp
}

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
/*  Partner Portfolio & Concentration — fixed column alignment + bars       */
/*  (Brodie ask #4). The leaderboard's honest replacement: top partners by   */
/*  funded $, framed as RISK; share-of-total is the anchor.                  */
/* ----------------------------------------------------------------------- */

const CONCENTRATION_THRESHOLD = 0.22;

const HEALTH_AS_OF = lastDate ? new Date(`${lastDate}T00:00:00Z`) : new Date('2026-05-09T00:00:00Z');

interface PortfolioRow {
  id: string | null;
  name: string;
  fundedCents: number;
  share: number; // fraction of total funded
  approvalRate: number | null;
  health: PartnerHealth | null;
}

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
/*  A&E table chrome — shared grid template so HEAD + ROW cells line up.    */
/*                                                                          */
/*  FIX (Brodie ask #4): one explicit grid template drives BOTH the header  */
/*  and every row, so PARTNER | FUNDED $ · SHARE | APPROVAL | HEALTH stay    */
/*  in lockstep. Numerics right-align; column widths are fixed.             */
/* ----------------------------------------------------------------------- */

const PORTFOLIO_COLS =
  'grid items-center gap-4 grid-cols-[minmax(0,1fr)_180px_84px_180px] px-5';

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

      {/* Hero band (#1) — compact navy band, working period control, six KPI
          columns. Server derives every period bucket; client switches. */}
      <HeroBand
        eyebrowDate={fmtEyebrowDate(NOW)}
        buckets={periodBuckets}
        defaultPeriod={DEFAULT_PERIOD}
      />

      {/* Row 1 — full-12-month charts, LIGHT GREY bars (#2). */}
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
        <Panel>
          <PanelHeader
            title="Application volume by month"
            description="Trailing 12 months — click a populated month to drill in"
            action={<span className="numeric text-[11px] text-soft">{totalApps} total</span>}
          />
          <div className="p-5">
            <MonthlyChart
              points={appPoints}
              metricNote="applications per month, derived from record dates"
            />
          </div>
        </Panel>

        <Panel>
          <PanelHeader
            title="Funded amount by month"
            description="Trailing 12 months — sum of funded applications per month"
            action={<span className="numeric text-[11px] text-soft">{fmtUsdCompact(fundedCents)}</span>}
          />
          <div className="p-5">
            <MonthlyChart
              points={fundedPoints}
              metricNote="funded $ per month, sum of funded amounts"
            />
          </div>
        </Panel>
      </div>

      {/* Row 1.5 — Credit Insights (#3): compact donut in the corner +
          approval-rate-by-month line beside it. Both real-derived, honest-
          empty. */}
      <Panel>
        <PanelHeader
          title="Credit insights"
          description="FICO-band mix + approval-rate trend — derived live from the application flow"
          action={
            <span className="numeric text-[11px] text-soft">
              {scoredCount} scored of {totalApps}
            </span>
          }
        />
        <div className="grid grid-cols-1 gap-5 p-5 lg:grid-cols-2 lg:gap-8">
          {/* Compact donut — sits in its corner, not stretched. */}
          <div>
            <p className="eyebrow mb-3">FICO-band mix · scored applications</p>
            <CreditDonut segments={creditSegments} total={scoredCount} />
          </div>
          {/* Approval-rate trend line — A&E styling, hairline grid, real data. */}
          <div className="lg:border-l lg:border-line2 lg:pl-8">
            <p className="eyebrow mb-3">Approval rate by month · trailing 12</p>
            <ApprovalTrendLine points={approvalTrend} />
          </div>
        </div>
        <p className="border-t border-line2 px-5 py-2.5 text-[10.5px] text-soft">
          bands bucketed from applications[].fico (760+ / 700–759 / 660–699 / 620–659 / &lt;620) ·
          approval rate = (approved + funded) ÷ decided, per month · both shift as new credit flows
          through the application flow · honest-empty when no application carries a score or no month
          is decided.
        </p>
      </Panel>

      {/* Row 2 — Partner Portfolio & Concentration (#4): four aligned columns,
          working share + health bars. The leaderboard's honest replacement. */}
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
            <div
              className={`${PORTFOLIO_COLS} py-3 text-[11px] uppercase tracking-[0.08em] font-medium text-muted border-b border-line2`}
            >
              <div>Partner</div>
              <div className="text-right">Funded $ · share</div>
              <div className="text-right">Approval</div>
              <div>Health</div>
            </div>
            {portfolioRows.map((p) => {
              const concentrated = p.share >= CONCENTRATION_THRESHOLD;
              const sharePct = Math.max(2, Math.round(p.share * 100));
              return (
                <div
                  key={p.name}
                  className={`${PORTFOLIO_COLS} py-3 text-[12px] border-b border-line2 last:border-b-0 hover:bg-paper/70`}
                >
                  {/* PARTNER */}
                  <div className="min-w-0 flex items-center gap-2">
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

                  {/* FUNDED $ · SHARE — the anchor column. Numbers right-aligned,
                      share bar sits under them at its true width. */}
                  <div>
                    <div className="flex items-baseline justify-end gap-1.5">
                      <span className="numeric text-[12.5px] font-bold tracking-tight text-ink">
                        {fmtPct(p.share, 0)}
                      </span>
                      <span className="numeric text-[11px] text-muted">
                        {fmtUsdCompact(p.fundedCents)}
                      </span>
                    </div>
                    <div className="bar-track mt-1.5 w-full">
                      <div
                        className={`h-full rounded-full ${concentrated ? 'bg-ink' : 'bg-blue-500'}`}
                        style={{ width: `${sharePct}%` }}
                      />
                    </div>
                  </div>

                  {/* APPROVAL */}
                  <div className="numeric text-right text-[12px] text-ink2">
                    {p.approvalRate !== null ? fmtPct(p.approvalRate, 0) : '—'}
                  </div>

                  {/* HEALTH — score bar at its true width + band label. */}
                  <div>
                    {p.health ? (
                      <div
                        className="flex items-center gap-2"
                        title={p.health.reasons[0] ?? 'No active risk factors'}
                      >
                        <HealthBar score={p.health.score} band={p.health.band} width="w-20" />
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
