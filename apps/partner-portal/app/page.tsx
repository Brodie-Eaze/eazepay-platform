'use client';
import Link from 'next/link';
import {
  PageHeader,
  PageBody,
  Card,
  CardBody,
  KpiCard,
  ArrowRightIcon,
  TrophyIcon,
} from '@eazepay/ui/web';
import { partners, masterKpis } from '../lib/master-data';

/**
 * Master Command Centre — A&E / D2D–aligned redesign.
 *
 * Layout:
 *   ┌──── Page title ────────────────────────────────────┐
 *   │ ┌────┬────┬────┬────┬────┬────┐  ← 6 KPI cards    │
 *   │ └────┴────┴────┴────┴────┴────┘                    │
 *   │ ┌──────────────┬──────────────┐                    │
 *   │ │ Monthly Subs │ Funded Vol   │  ← 2-col tall bars │
 *   │ └──────────────┴──────────────┘                    │
 *   │ ┌──────┬───────────────────────┐                   │
 *   │ │Credit│  Partner Leaderboard  │  ← 1/3 + 2/3     │
 *   │ └──────┴───────────────────────┘                   │
 *
 * Every value comes from `lib/master-data`; swap for TanStack
 * query against `/admin/dashboard` when BFF is wired.
 */

// ── Mock chart data ─────────────────────────────────────────────────
const monthlySubmissions: Array<{ label: string; value: number }> = [
  { label: 'Dec', value: 250 },
  { label: 'Jan', value: 810 },
  { label: 'Feb', value: 1000 },
  { label: 'Mar', value: 630 },
  { label: 'Apr', value: 0 },
  { label: 'May', value: 0 },
];

const fundedVolume: Array<{ label: string; value: number }> = [
  { label: 'Dec', value: 7500 },
  { label: 'Jan', value: 17000 },
  { label: 'Feb', value: 22000 },
  { label: 'Mar', value: 4000 },
  { label: 'Apr', value: 0 },
  { label: 'May', value: 0 },
];

// Donut palette — navy ramp. No accent colours outside semantic signals.
const creditInsights = [
  { name: 'Prime', range: '700–850', pct: 18, color: '#0d1530' },
  { name: 'NearPrime', range: '640–699', pct: 14, color: '#1e3a8a' },
  { name: 'Subprime', range: '580–639', pct: 6, color: '#94a3b8' },
  { name: 'DeepSubprime', range: '300–579', pct: 6, color: '#cbd5e1' },
];

const leaderboard = partners
  .slice(0, 5)
  .sort((a, b) => b.netCents - a.netCents)
  .map((p, i) => ({
    rank: i + 1,
    partnerId: p.id,
    name: p.legalName,
    funded: p.netCents,
    apps: 47 - i * 8,
    fundedCount: 38 - i * 7,
    approval: 87 - i * 6,
  }));
const maxFunded = leaderboard[0]?.funded ?? 1;

// ── Sparkline series (30-pt trailing trends, mirrors Insights page) ──
const sparkSubmitted = [
  362, 358, 371, 369, 384, 388, 401, 412, 408, 421, 419, 432, 428, 441, 438, 449, 451, 447, 459,
  462, 458, 464, 461, 468, 471, 467, 472, 474, 476, 478,
];
const sparkApproved = [
  52, 54, 53, 56, 55, 57, 58, 59, 58, 60, 61, 60, 62, 63, 62, 64, 65, 64, 66, 67, 66, 67, 66, 68,
  69, 68, 69, 70, 69, 70,
];
const sparkFunded = [
  48, 49, 51, 50, 53, 54, 55, 56, 55, 57, 58, 57, 59, 60, 59, 61, 62, 61, 63, 64, 63, 64, 65, 66,
  65, 66, 67, 67, 68, 68,
];
const sparkDollars = [
  6.2, 6.4, 6.3, 6.7, 6.9, 7.0, 7.2, 7.4, 7.3, 7.6, 7.8, 7.7, 7.9, 8.1, 8.0, 8.2, 8.4, 8.3, 8.5,
  8.6, 8.5, 8.7, 8.6, 8.8, 8.9, 8.9, 9.0, 9.1, 9.1, 9.24,
];
const sparkDeclined = [
  18, 18, 17, 17, 16, 16, 16, 15, 15, 15, 14, 14, 14, 14, 13, 13, 13, 13, 13, 12, 12, 13, 12, 12,
  12, 12, 12, 12, 12, 12,
];
const sparkInReview = [
  6, 7, 7, 6, 7, 8, 7, 8, 9, 8, 7, 8, 9, 8, 7, 8, 9, 8, 7, 8, 9, 8, 8, 7, 8, 9, 8, 8, 8, 8,
];
const sparkLoanSize = [
  11.8, 12.1, 11.9, 12.4, 12.0, 12.3, 12.5, 12.7, 12.6, 12.8, 13.0, 12.9, 13.1, 13.2, 13.0, 13.1,
  13.3, 13.4, 13.3, 13.5, 13.6, 13.7, 13.5, 13.6, 13.7, 13.8, 13.7, 13.8, 13.6, 13.6,
];
const sparkPullThrough = [
  12.1, 12.4, 12.2, 12.8, 13.0, 13.2, 13.1, 13.4, 13.6, 13.5, 13.7, 13.9, 13.8, 14.0, 13.9, 14.1,
  14.0, 14.2, 14.1, 14.3, 14.2, 14.0, 14.1, 14.3, 14.2, 14.4, 14.3, 14.2, 14.2, 14.2,
];

// ── Component ────────────────────────────────────────────────────────

export default function CommandCenter() {
  return (
    <>
      <PageHeader
        breadcrumbs={[{ label: 'Master' }, { label: 'Command Center' }]}
        title="Command Center"
        description="Real-time picture of merchants, applications, funding, and credit distribution."
      />
      <PageBody>
        {/* ── KPI strip (8 cards · 4-col · sparklines) — mirrors Insights ── */}
        <div className="grid grid-cols-2 md:grid-cols-4 gap-3 mb-3">
          <KpiCard
            label="Submitted"
            value="478"
            delta={{ value: '+12%', direction: 'up', isGood: true }}
            series={sparkSubmitted}
          />
          <KpiCard
            label="Approved"
            value="70"
            delta={{ value: '+5%', direction: 'up', isGood: true }}
            series={sparkApproved}
          />
          <KpiCard
            label="Funded"
            value="68"
            delta={{ value: '+8%', direction: 'up', isGood: true }}
            series={sparkFunded}
          />
          <KpiCard
            label="Total Funded"
            value={formatFunded(masterKpis.totalFundedCents)}
            delta={{ value: '+22%', direction: 'up', isGood: true }}
            series={sparkDollars}
          />
        </div>
        <div className="grid grid-cols-2 md:grid-cols-4 gap-3 mb-6">
          <KpiCard
            label="Declined"
            value="12"
            delta={{ value: '-15%', direction: 'down', isGood: true }}
            series={sparkDeclined}
          />
          <KpiCard
            label="In Review"
            value="8"
            delta={{ value: '+10%', direction: 'up' }}
            series={sparkInReview}
            hint="awaiting decision"
          />
          <KpiCard
            label="Avg Loan Size"
            value="$13,640"
            delta={{ value: '+$412', direction: 'up', isGood: true }}
            series={sparkLoanSize}
          />
          <KpiCard
            label="Pull-through"
            value="14.2%"
            delta={{ value: '+1.3pp', direction: 'up', isGood: true }}
            series={sparkPullThrough}
            hint="app → funded"
          />
        </div>

        {/* ── 2-col bar charts ── */}
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 mb-4">
          <ChartCard title="Monthly Submissions" subtitle="Application volume over time">
            <BarChartGrey data={monthlySubmissions} />
          </ChartCard>
          <ChartCard title="Funded Volume" subtitle="Monthly funded amount">
            <BarChartGrey data={fundedVolume} yIsDollars />
          </ChartCard>
        </div>

        {/* ── Credit Insights (1/3) + Partner Leaderboard (2/3) ── */}
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
          <ChartCard title="Credit Insights" subtitle="Distribution by FICO band">
            <CreditDonut />
          </ChartCard>

          <Card className="lg:col-span-2">
            <CardBody className="p-0">
              <div className="flex items-end justify-between px-5 py-4 border-b border-border">
                <div>
                  <h2 className="text-[15px] font-semibold text-fg">Partner Leaderboard</h2>
                  <p className="text-[12px] text-fg-muted mt-0.5">Ranked by total funded volume</p>
                </div>
                <Link
                  href="/partners"
                  className="text-[12px] text-fg-secondary hover:text-fg flex items-center gap-1"
                >
                  View all <ArrowRightIcon size={12} />
                </Link>
              </div>

              <ul className="divide-y divide-border">
                {leaderboard.map((row) => {
                  const pct = (row.funded / maxFunded) * 100;
                  return (
                    <li key={row.rank}>
                      <Link
                        href={`/control-panel/${row.partnerId}`}
                        className="grid grid-cols-12 items-center gap-4 px-5 py-4 hover:bg-bg-muted/30"
                      >
                        {/* Rank */}
                        <div className="col-span-1 flex items-center gap-2 text-[13px]">
                          {row.rank === 1 ? (
                            <span className="text-fg">
                              <TrophyIcon size={16} />
                            </span>
                          ) : (
                            <span className="text-fg-muted font-medium w-4 text-center">
                              {row.rank}
                            </span>
                          )}
                        </div>
                        {/* Name + progress bar */}
                        <div className="col-span-7 min-w-0">
                          <div className="flex items-baseline justify-between gap-3 mb-1.5">
                            <p className="text-[14px] font-semibold text-fg truncate">{row.name}</p>
                            <p className="text-[14px] font-bold tabular-nums text-fg shrink-0">
                              {formatFunded(row.funded)}
                            </p>
                          </div>
                          <div className="h-1.5 rounded-full bg-bg-muted overflow-hidden">
                            <span
                              className="block h-full rounded-full bg-[#0d1530]"
                              style={{ width: `${Math.max(8, pct)}%` }}
                            />
                          </div>
                        </div>
                        {/* Stats */}
                        <Stat n={row.apps} label="Apps" className="col-span-1" />
                        <Stat n={row.fundedCount} label="Funded" className="col-span-1" />
                        <Stat n={`${row.approval}%`} label="Approval" className="col-span-2" />
                      </Link>
                    </li>
                  );
                })}
              </ul>
            </CardBody>
          </Card>
        </div>
      </PageBody>
    </>
  );
}

// ── Small components ─────────────────────────────────────────────────

function ChartCard({
  title,
  subtitle,
  children,
}: {
  title: string;
  subtitle?: string;
  children: React.ReactNode;
}) {
  return (
    <div className="rounded-xl border border-border bg-bg-elevated">
      <div className="px-5 pt-5 pb-2">
        <h3 className="text-[15px] font-semibold text-fg">{title}</h3>
        {subtitle && <p className="text-[12px] text-fg-muted mt-0.5">{subtitle}</p>}
      </div>
      <div className="px-5 pb-5">{children}</div>
    </div>
  );
}

/**
 * Clean area + line chart — A&E "Cash flow / Balance trend" style.
 * Thin navy line, soft gradient fill, subtle gridlines, value dots,
 * y-axis ticks + x-axis labels. Replaces the heavy navy bar chart.
 */
function BarChartGrey({
  data,
  yIsDollars = false,
}: {
  data: Array<{ label: string; value: number }>;
  yIsDollars?: boolean;
  /** @deprecated — kept for call-site compat */
  yTicks?: number[];
  yFormat?: (v: number) => string;
}) {
  const W = 480;
  const H = 180;
  const padL = 38;
  const padR = 10;
  const padT = 14;
  const padB = 24;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const max = Math.max(...data.map((d) => d.value), 1);
  const niceMax = Math.ceil(max / 250) * 250 || max;
  const fmtY = (v: number) =>
    yIsDollars ? (v >= 1000 ? `$${Math.round(v / 1000)}k` : `$${v}`) : v.toLocaleString();

  const x = (i: number) => padL + (data.length === 1 ? plotW / 2 : (i / (data.length - 1)) * plotW);
  const y = (v: number) => padT + plotH - (v / niceMax) * plotH;

  const linePts = data.map((d, i) => `${x(i)},${y(d.value)}`).join(' ');
  const areaPts = `${padL},${padT + plotH} ${linePts} ${padL + plotW},${padT + plotH}`;
  const gridTicks = [0, 0.25, 0.5, 0.75, 1].map((t) => niceMax * t);
  const gid = yIsDollars ? 'ccAreaUsd' : 'ccAreaCount';

  return (
    <svg
      viewBox={`0 0 ${W} ${H}`}
      width="100%"
      className="h-auto"
      role="img"
      aria-label={data.map((d) => `${d.label}: ${fmtY(d.value)}`).join(', ')}
    >
      <defs>
        <linearGradient id={gid} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#0d1530" stopOpacity="0.16" />
          <stop offset="100%" stopColor="#0d1530" stopOpacity="0" />
        </linearGradient>
      </defs>

      {/* gridlines + y labels */}
      {gridTicks.map((g, i) => (
        <g key={i}>
          <line
            x1={padL}
            x2={W - padR}
            y1={y(g)}
            y2={y(g)}
            stroke="currentColor"
            className="text-border"
            strokeWidth={0.75}
          />
          <text x={padL - 8} y={y(g) + 3} textAnchor="end" className="fill-fg-muted" fontSize={9}>
            {fmtY(Math.round(g))}
          </text>
        </g>
      ))}

      {/* area + line */}
      <polygon points={areaPts} fill={`url(#${gid})`} />
      <polyline
        points={linePts}
        fill="none"
        stroke="#0d1530"
        strokeWidth={2}
        strokeLinejoin="round"
        strokeLinecap="round"
      />

      {/* dots + x labels */}
      {data.map((d, i) => (
        <g key={d.label}>
          <circle cx={x(i)} cy={y(d.value)} r={3} fill="#0d1530" />
          <circle cx={x(i)} cy={y(d.value)} r={5.5} fill="#0d1530" opacity={0.12} />
          <text
            x={x(i)}
            y={H - 7}
            textAnchor="middle"
            className="fill-fg-muted"
            fontSize={10}
            fontWeight={500}
          >
            {d.label}
          </text>
        </g>
      ))}
    </svg>
  );
}

function CreditDonut() {
  const total = creditInsights.reduce((s, c) => s + c.pct, 0);
  const center = 75;
  let cum = 0;
  const segments = creditInsights.map((c) => {
    const start = (cum / total) * Math.PI * 2 - Math.PI / 2;
    cum += c.pct;
    const end = (cum / total) * Math.PI * 2 - Math.PI / 2;
    return { ...c, start, end };
  });
  const arc = (cx: number, cy: number, r: number, a1: number, a2: number, w: number) => {
    const x1 = cx + r * Math.cos(a1);
    const y1 = cy + r * Math.sin(a1);
    const x2 = cx + r * Math.cos(a2);
    const y2 = cy + r * Math.sin(a2);
    const ri = r - w;
    const xi1 = cx + ri * Math.cos(a2);
    const yi1 = cy + ri * Math.sin(a2);
    const xi2 = cx + ri * Math.cos(a1);
    const yi2 = cy + ri * Math.sin(a1);
    const large = a2 - a1 > Math.PI ? 1 : 0;
    return `M ${x1} ${y1} A ${r} ${r} 0 ${large} 1 ${x2} ${y2} L ${xi1} ${yi1} A ${ri} ${ri} 0 ${large} 0 ${xi2} ${yi2} Z`;
  };

  return (
    <div>
      <div className="flex justify-center py-3">
        <svg width="160" height="160" viewBox="0 0 150 150">
          <circle cx={center} cy={center} r="58" fill="none" stroke="#f1f5f9" strokeWidth="22" />
          {segments.map((s, i) => (
            <path key={i} d={arc(center, center, 58, s.start, s.end, 22)} fill={s.color} />
          ))}
          <text
            x={center}
            y={center + 7}
            textAnchor="middle"
            className="fill-fg"
            style={{ fontSize: '24px', fontWeight: 700, letterSpacing: '-0.02em' }}
          >
            35
          </text>
        </svg>
      </div>

      {/* Legend table */}
      <div className="grid grid-cols-12 px-1 pb-2 text-[10px] uppercase tracking-wider font-semibold text-fg-muted">
        <span className="col-span-6">Category</span>
        <span className="col-span-4 text-right">FICO Range</span>
        <span className="col-span-2 text-right">%</span>
      </div>
      <ul className="space-y-1.5">
        {creditInsights.map((c) => (
          <li key={c.name} className="grid grid-cols-12 items-center text-[13px]">
            <span className="col-span-6 flex items-center gap-2 min-w-0">
              <span className="size-2 rounded-full shrink-0" style={{ background: c.color }} />
              <span className="text-fg truncate">{c.name}</span>
            </span>
            <span className="col-span-4 text-right text-fg-secondary tabular-nums">{c.range}</span>
            <span className="col-span-2 text-right text-fg font-semibold tabular-nums">
              {c.pct}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function Stat({ n, label, className }: { n: number | string; label: string; className?: string }) {
  return (
    <div className={'text-right ' + (className ?? '')}>
      <div className="text-[15px] font-bold text-fg tabular-nums leading-none">{n}</div>
      <div className="text-[10px] uppercase tracking-wider text-fg-muted font-semibold mt-1">
        {label}
      </div>
    </div>
  );
}

/** Compact dollar formatter — $9.2M / $890K / $120 */
function formatFunded(cents: number): string {
  const dollars = cents / 100;
  if (dollars >= 1_000_000) return `$${(dollars / 1_000_000).toFixed(1)}M`;
  if (dollars >= 1_000) return `$${Math.round(dollars / 1_000)}K`;
  return `$${dollars}`;
}
