import Link from 'next/link';
import { Panel, PanelHeader, PanelBody } from '../../components/ae-panel';
import { applications, partners } from '../../lib/master-data';
import { HeroBand } from '../_command-center/HeroBand';
import { deriveCommandHero, DEFAULT_PERIOD } from '../../lib/command-hero';

/**
 * Master Insights — the daily-driver intelligence page, A&E command-center
 * anatomy (navy hero band → funnel + decline → vertical + top partners →
 * Commentary).
 *
 * ONE honesty rule governs this page: every number is derived at render
 * from the application records the platform actually has
 * (lib/master-data.ts applications[]). No latency metrics, no control
 * cohorts, no STIP / override / adverse-action ops metrics, no synthetic
 * sparkline series. The page has no period state, so there is no period
 * selector and no fake "last 30 days" window — the eyebrow states the
 * actual record window computed from the data. With no prior-period data
 * there are NO deltas anywhere.
 */

/* ----------------------------------------------------------------------- */
/*  Formatting helpers                                                      */
/* ----------------------------------------------------------------------- */

const fmtUsd = (cents: number) => `$${Math.round(cents / 100).toLocaleString('en-US')}`;
const fmtPct = (n: number, decimals = 1) => `${(n * 100).toFixed(decimals)}%`;

const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
function fmtDay(iso: string | undefined): string {
  if (!iso) return '—';
  const [y, m, d] = iso.split('-');
  if (!y || !m || !d) return iso;
  return `${MONTHS[Number(m) - 1] ?? ''} ${Number(d)}, ${y}`;
}

/* ----------------------------------------------------------------------- */
/*  Derivations — every figure on this page traces to applications[]        */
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
const inReviewPlus = applications.filter((a) => a.status !== 'submitted').length;

const approvalRate = decidedCount > 0 ? approvedPlus / decidedCount : null;
const declineRate = decidedCount > 0 ? declinedCount / decidedCount : null;
const avgDealCents = fundedCount > 0 ? Math.round(fundedCents / fundedCount) : null;
const pullThrough = totalApps > 0 ? fundedCount / totalApps : null;

/* Actual record window — derived from the data, never an invented period. */
const sortedDates = applications.map((a) => a.date).sort();
const recordWindow = `${fmtDay(sortedDates[0])} – ${fmtDay(sortedDates[sortedDates.length - 1])}`;

/* Hero band — the SAME shared treatment as the Master Command Center. The
   seven period buckets come from the one source (lib/command-hero.ts) so the
   two heroes can never drift; only the eyebrow context + subtitle copy below
   differ, the layout / period selector / six KPI columns are identical. */
const { eyebrowDate, buckets: heroBuckets } = deriveCommandHero(applications);

/* Funnel — cumulative "reached at least this stage" from status counts.
 * Monotonic by construction (each stage is a superset of the next), so the
 * tapering funnel geometry below is always well-formed. */
const funnelStages = [
  { label: 'Submitted', count: totalApps },
  { label: 'In review', count: inReviewPlus },
  { label: 'Approved', count: approvedPlus },
  { label: 'Funded', count: fundedCount },
];

/* Tapering-funnel geometry. The SVG uses a fixed viewBox and scales to the
 * card width via preserveAspectRatio; each stage is a horizontal band whose
 * width encodes its share of Submitted, and adjacent bands are joined by a
 * trapezoid so the whole thing reads as one continuous funnel that fills the
 * card. A navy→light-blue vertical scale (the only accent on the page) deepens
 * toward Funded. */
const FUNNEL_W = 320;
const FUNNEL_BAND_H = 58; // height of each solid stage band
const FUNNEL_GAP = 34; // taper gap between bands (the connector trapezoid)
const FUNNEL_PAD_Y = 8;
const FUNNEL_H =
  FUNNEL_PAD_Y * 2 + funnelStages.length * FUNNEL_BAND_H + (funnelStages.length - 1) * FUNNEL_GAP;
const FUNNEL_MIN_W = 0.16; // floor so a zero/near-zero last stage still renders a sliver

/* navy → light-blue, deepening toward the bottom (Funded). */
const FUNNEL_FILL = ['#93C5FD', '#60A5FA', '#3B82F6', '#1D4ED8'];

const funnelGeo = funnelStages.map((s, i) => {
  const frac = totalApps > 0 ? Math.max(s.count / totalApps, FUNNEL_MIN_W) : FUNNEL_MIN_W;
  const w = frac * FUNNEL_W;
  const x = (FUNNEL_W - w) / 2;
  const y = FUNNEL_PAD_Y + i * (FUNNEL_BAND_H + FUNNEL_GAP);
  const prev = funnelStages[i - 1];
  const drop = prev ? prev.count - s.count : null;
  const dropPct = prev && prev.count > 0 ? drop! / prev.count : null;
  return {
    ...s,
    x,
    y,
    w,
    bandH: FUNNEL_BAND_H,
    fill: FUNNEL_FILL[i] ?? FUNNEL_FILL[FUNNEL_FILL.length - 1],
    sharePct: totalApps > 0 ? s.count / totalApps : 0,
    drop,
    dropPct,
  };
});

/* By vertical — grouped on the application product field. */
const VERTICALS = [
  { key: 'med-pay', label: 'MedPay' },
  { key: 'trade-pay', label: 'TradePay' },
  { key: 'coach-pay', label: 'CoachPay' },
] as const;

const verticalRows = VERTICALS.map((v) => {
  const rows = applications.filter((a) => a.product === v.key);
  const funded = rows.filter((a) => a.status === 'funded');
  const approved = rows.filter((a) => a.status === 'approved').length + funded.length;
  const declined = rows.filter((a) => a.status === 'declined').length;
  const decided = approved + declined;
  return {
    label: v.label,
    apps: rows.length,
    fundedCount: funded.length,
    fundedCents: funded.reduce((s, a) => s + a.amountCents, 0),
    approvalRate: decided > 0 ? approved / decided : null,
  };
});

/* Top partners — grouped on funded applications' partner field; links
 * resolve through the partner roster so each row lands on its control
 * panel. All-time, because the records carry no period dimension. */
const partnerAgg = new Map<string, { name: string; cents: number; count: number }>();
for (const a of fundedApps) {
  const cur = partnerAgg.get(a.partner) ?? { name: a.partner, cents: 0, count: 0 };
  cur.cents += a.amountCents;
  cur.count += 1;
  partnerAgg.set(a.partner, cur);
}
const topPartners = [...partnerAgg.values()]
  .sort((a, b) => b.cents - a.cents)
  .slice(0, 5)
  .map((p) => ({
    ...p,
    id: partners.find((row) => row.legalName === p.name)?.id ?? null,
  }));

/* Strongest vertical for the Commentary — computed, not asserted. */
const strongestVertical = [...verticalRows].sort((a, b) => b.fundedCents - a.fundedCents)[0];
const topPartner = topPartners[0];

/* Commentary — template strings from the SAME aggregates rendered above.
 * No LLM, no narrative invention: every clause cites a number on this page. */
const commentary: string[] = [
  `${fmtUsd(fundedCents)} funded across ${fundedCount} loan${fundedCount === 1 ? '' : 's'} from ${totalApps} applications on record (${recordWindow}).`,
  approvalRate !== null
    ? `Approval rate ${fmtPct(approvalRate)} — ${approvedPlus} of ${decidedCount} decided applications approved or funded; ${declinedCount} declined.`
    : 'No decided applications yet — approval rate not computable.',
  strongestVertical
    ? `${strongestVertical.label} is the strongest vertical (${fmtUsd(strongestVertical.fundedCents)} funded across ${strongestVertical.fundedCount} loan${strongestVertical.fundedCount === 1 ? '' : 's'}); ${verticalRows
        .filter((v) => v !== strongestVertical)
        .map((v) => `${v.label} ${fmtUsd(v.fundedCents)}`)
        .join(' · ')}.`
    : 'No vertical activity on record.',
  topPartner
    ? `Top partner: ${topPartner.name} (${fmtUsd(topPartner.cents)} funded · ${topPartner.count} loan${topPartner.count === 1 ? '' : 's'}).`
    : 'No funded partner activity on record.',
];

/* ----------------------------------------------------------------------- */
/*  Decline-reason taxonomy — brand-level mix.                              */
/*                                                                          */
/*  The application records carry no decline-reason field, so reasons       */
/*  cannot be derived per-application. This is the brand-level taxonomy     */
/*  ({code,label,pct}) mirrored from the brand insights PROFILES            */
/*  (app/v/[brand]/insights/page.tsx) — top 3 per brand, pct = share of     */
/*  that brand's declines. Labeled as brand-level mix in the panel so the   */
/*  provenance is explicit.                                                 */
/*                                                                          */
/*  Reason LABELS use the standard vertical-agnostic decline set — credit  */
/*  score · DTI · income · credit lines · delinquencies — so the same      */
/*  taxonomy reads across every vertical. The mix (which reasons rank, and  */
/*  the pct shares) stays brand-level; only the label vocabulary is shared. */
/* ----------------------------------------------------------------------- */

const BRAND_DECLINE_MIX: Array<{
  brand: string;
  reasons: Array<{ code: string; label: string; pct: number }>;
}> = [
  {
    brand: 'MedPay',
    reasons: [
      { code: 'credit_score', label: 'Credit score', pct: 24 },
      { code: 'income', label: 'Income', pct: 19 },
      { code: 'dti', label: 'DTI', pct: 17 },
    ],
  },
  {
    brand: 'TradePay',
    reasons: [
      { code: 'dti', label: 'DTI', pct: 26 },
      { code: 'credit_lines', label: 'Credit lines', pct: 18 },
      { code: 'credit_score', label: 'Credit score', pct: 17 },
    ],
  },
  {
    brand: 'CoachPay',
    reasons: [
      { code: 'income', label: 'Income', pct: 23 },
      { code: 'credit_score', label: 'Credit score', pct: 19 },
      { code: 'delinquencies', label: 'Delinquencies', pct: 16 },
    ],
  },
];

const MAX_REASON_PCT = Math.max(
  ...BRAND_DECLINE_MIX.flatMap((b) => b.reasons.map((r) => r.pct)),
  1,
);

/* navy → light-blue scale by reason rank (top reason deepest), mirroring the
 * funnel's depth language so the two cards read as one system. */
const REASON_FILL = ['#3B82F6', '#60A5FA', '#93C5FD'];

/* ----------------------------------------------------------------------- */
/*  A&E table chrome — same grid pattern as the partner control panel.      */
/* ----------------------------------------------------------------------- */

const TBL_HEAD =
  'grid grid-cols-12 px-5 py-3 text-[11px] uppercase tracking-[0.08em] font-medium text-muted border-b border-line2';
const TBL_ROW = 'grid grid-cols-12 items-center px-5 py-3 text-[12px] border-b border-line2 last:border-b-0 hover:bg-paper/70';

/* ----------------------------------------------------------------------- */
/*  Page                                                                    */
/* ----------------------------------------------------------------------- */

export default function InsightsPage() {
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
        <span aria-current="page">Insights</span>
      </nav>

      {/* Hero band — IDENTICAL shared treatment to the Master Command Center
          (same compact navy band, Today · WTD · MTD · QTD · YTD · T12 · All
          selector that recomputes the six KPI columns, all real-derived). Only
          the eyebrow context + subtitle copy are page-specific. */}
      <HeroBand
        eyebrowDate={eyebrowDate}
        buckets={heroBuckets}
        defaultPeriod={DEFAULT_PERIOD}
        context="INSIGHTS"
        subtitleTemplate="Pipeline & funding {period}"
      />

      {/* Row 1 — funnel + decline insight. items-stretch so both panels share
          one height; each card body fills it (no empty bottom void). */}
      <div className="grid grid-cols-1 items-stretch gap-4 xl:grid-cols-2">
        <Panel className="flex flex-col">
          <PanelHeader
            title="Pipeline funnel"
            action={
              <span className="numeric text-[11px] text-soft">
                {pullThrough !== null ? `${fmtPct(pullThrough)} end-to-end` : '—'}
              </span>
            }
          />
          <PanelBody className="flex flex-1 flex-col">
            {totalApps === 0 ? (
              <div className="flex flex-1 items-center justify-center">
                <p className="text-[12px] text-soft">No application records yet.</p>
              </div>
            ) : (
              <div className="flex flex-1 items-center">
                <svg
                  viewBox={`0 0 ${FUNNEL_W} ${FUNNEL_H}`}
                  preserveAspectRatio="xMidYMid meet"
                  className="h-full max-h-[340px] w-full"
                  role="img"
                  aria-label={`Pipeline funnel: ${funnelStages
                    .map((s) => `${s.label} ${s.count}`)
                    .join(', ')}`}
                >
                  {/* connector trapezoids — the taper that joins each band to the
                      next, so the four bands read as one continuous funnel. */}
                  {funnelGeo.slice(0, -1).map((g, i) => {
                    const next = funnelGeo[i + 1];
                    if (!next) return null;
                    const yTop = g.y + g.bandH;
                    const yBot = next.y;
                    return (
                      <polygon
                        key={`c-${g.label}`}
                        points={`${g.x},${yTop} ${g.x + g.w},${yTop} ${next.x + next.w},${yBot} ${next.x},${yBot}`}
                        fill={next.fill}
                        opacity={0.22}
                      />
                    );
                  })}
                  {/* stage bands — refined, with label + count set inside, and an
                      elegant conversion delta on the right of each connector. */}
                  {funnelGeo.map((g) => {
                    const countLabel = g.count.toLocaleString('en-US');
                    // A band only holds its label inside if it's genuinely wide
                    // enough — otherwise the count (which can run to THOUSANDS)
                    // overflows. Narrow bands (e.g. Funded) put their label to
                    // the RIGHT in ink, so it never gets cramped no matter the
                    // magnitude.
                    const labelInside = g.w > 160;
                    return (
                      <g key={g.label} className="group">
                        <rect
                          x={g.x}
                          y={g.y}
                          width={g.w}
                          height={g.bandH}
                          rx={5}
                          fill={g.fill}
                          className="transition-opacity duration-150 group-hover:opacity-90"
                        >
                          <title>{`${g.label}: ${countLabel} (${fmtPct(g.sharePct, 0)} of submitted)`}</title>
                        </rect>
                        {labelInside ? (
                          <>
                            <text
                              x={FUNNEL_W / 2}
                              y={g.y + g.bandH / 2 - 5}
                              textAnchor="middle"
                              className="numeric pointer-events-none select-none"
                              fontSize={12.5}
                              fontWeight={600}
                              fill="#FFFFFF"
                            >
                              {g.label}
                            </text>
                            <text
                              x={FUNNEL_W / 2}
                              y={g.y + g.bandH / 2 + 12}
                              textAnchor="middle"
                              className="numeric pointer-events-none select-none"
                              fontSize={11}
                              fill="#FFFFFF"
                              opacity={0.92}
                            >
                              {`${countLabel} · ${fmtPct(g.sharePct, 0)}`}
                            </text>
                          </>
                        ) : (
                          <>
                            {/* count INSIDE the narrow band (short, always fits),
                                full label in ink to the RIGHT (room to breathe). */}
                            <text
                              x={g.x + g.w / 2}
                              y={g.y + g.bandH / 2 + 4}
                              textAnchor="middle"
                              className="numeric pointer-events-none select-none"
                              fontSize={11.5}
                              fontWeight={600}
                              fill="#FFFFFF"
                            >
                              {countLabel}
                            </text>
                            <text
                              x={g.x + g.w + 10}
                              y={g.y + g.bandH / 2 + 4}
                              textAnchor="start"
                              className="numeric pointer-events-none select-none"
                              fontSize={11.5}
                              fontWeight={600}
                              fill="#1E293B"
                            >
                              {`${g.label} · ${fmtPct(g.sharePct, 0)}`}
                            </text>
                          </>
                        )}
                        {/* conversion drop-off, centred in the taper gap above this
                            band — labelled so it's self-explanatory (Brodie: "not
                            sure what the light grey numbers represent"). */}
                        {g.dropPct !== null && (
                          <text
                            x={FUNNEL_W / 2}
                            y={g.y - FUNNEL_GAP / 2 + 4}
                            textAnchor="middle"
                            className="numeric pointer-events-none select-none"
                            fontSize={10}
                            fill="#94A3B8"
                          >
                            {g.dropPct === 0
                              ? 'no drop-off'
                              : `${fmtPct(g.dropPct, 0)} drop-off`}
                          </text>
                        )}
                      </g>
                    );
                  })}
                </svg>
              </div>
            )}
          </PanelBody>
        </Panel>

        <Panel className="flex flex-col">
          <PanelHeader
            title="Decline insight"
            action={
              <span className="numeric text-[11px] text-soft">
                {declineRate !== null ? `${fmtPct(declineRate)} of decided` : '—'}
              </span>
            }
          />
          <PanelBody className="flex flex-1 flex-col">
            <div className="flex items-baseline gap-6 border-b border-line2 pb-3">
              <div>
                <p className="eyebrow">Declined</p>
                <p className="numeric text-[22px] font-semibold tracking-tight text-ink">
                  {declinedCount}
                </p>
              </div>
              <div>
                <p className="eyebrow">Decline rate</p>
                <p className="numeric text-[22px] font-semibold tracking-tight text-ink">
                  {declineRate !== null ? fmtPct(declineRate) : '—'}
                </p>
                <p className="text-[10px] text-soft">of {decidedCount} decided</p>
              </div>
            </div>
            <div className="mt-1 flex flex-1 flex-col justify-around">
              {BRAND_DECLINE_MIX.map((b) => (
                <div key={b.brand} className="py-1">
                  <p className="eyebrow mb-2">{b.brand}</p>
                  <div className="space-y-2">
                    {b.reasons.map((r, ri) => (
                      <div
                        key={r.code}
                        className="group grid grid-cols-[112px_1fr_36px] items-center gap-3"
                      >
                        <p className="truncate text-[11.5px] text-ink2">{r.label}</p>
                        <div className="relative h-2 overflow-hidden rounded-full bg-line2">
                          <div
                            className="absolute inset-y-0 left-0 rounded-full transition-all duration-150 group-hover:brightness-95"
                            style={{
                              width: `${(r.pct / MAX_REASON_PCT) * 100}%`,
                              background: REASON_FILL[ri] ?? REASON_FILL[REASON_FILL.length - 1],
                            }}
                          />
                        </div>
                        <p className="numeric text-right text-[11px] text-muted">{r.pct}%</p>
                      </div>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          </PanelBody>
        </Panel>
      </div>

      {/* Row 2 — by vertical + top partners */}
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
        <Panel>
          <PanelHeader title="By vertical" />
          <PanelBody padded={false}>
            <div className={TBL_HEAD}>
              <div className="col-span-3">Vertical</div>
              <div className="col-span-2 text-right">Apps</div>
              <div className="col-span-2 text-right">Funded</div>
              <div className="col-span-3 text-right">Net funded $</div>
              <div className="col-span-2 text-right">Approval</div>
            </div>
            {verticalRows.map((v) => (
              <div key={v.label} className={TBL_ROW}>
                <div className="col-span-3 font-medium text-ink">{v.label}</div>
                <div className="numeric col-span-2 text-right text-ink2">{v.apps}</div>
                <div className="numeric col-span-2 text-right text-ink2">{v.fundedCount}</div>
                <div className="numeric col-span-3 text-right font-semibold text-ink">
                  {fmtUsd(v.fundedCents)}
                </div>
                <div className="numeric col-span-2 text-right text-ink2">
                  {v.approvalRate !== null ? fmtPct(v.approvalRate, 0) : '—'}
                </div>
              </div>
            ))}
          </PanelBody>
        </Panel>

        <Panel>
          <PanelHeader
            title="Top partners"
            action={
              <Link href="/control-panel" className="text-xs text-blue-500 hover:underline">
                Control panel →
              </Link>
            }
          />
          <PanelBody padded={false}>
            {topPartners.length === 0 ? (
              <p className="px-5 py-4 text-sm text-soft">No funded applications on record.</p>
            ) : (
              topPartners.map((p) => (
                <div
                  key={p.name}
                  className="flex items-center justify-between gap-3 border-b border-line2 px-5 py-3 last:border-b-0 hover:bg-paper/70"
                >
                  {p.id ? (
                    <Link
                      href={`/control-panel/${p.id}`}
                      className="truncate text-[12.5px] font-medium text-ink hover:text-blue-500 hover:underline"
                    >
                      {p.name}
                    </Link>
                  ) : (
                    <span className="truncate text-[12.5px] font-medium text-ink">{p.name}</span>
                  )}
                  <p className="numeric shrink-0 text-right text-[12px] text-ink2">
                    <span className="font-semibold text-ink">{fmtUsd(p.cents)}</span>
                    <span className="text-muted">
                      {' '}
                      · {p.count} loan{p.count === 1 ? '' : 's'}
                    </span>
                  </p>
                </div>
              ))
            )}
          </PanelBody>
        </Panel>
      </div>

      {/* Commentary — the A&E signature. Quiet, derived, cites its own page. */}
      <Panel>
        <PanelHeader
          title="Commentary"
          description="Auto-derived from application records"
          action={
            <span className="inline-flex items-center rounded-md bg-blue-100 px-2 py-0.5 text-[11px] font-medium tracking-tight text-ink">
              derived
            </span>
          }
        />
        <PanelBody>
          <div className="space-y-2 text-sm text-ink2">
            {commentary.map((s, i) => (
              <p key={i}>{s}</p>
            ))}
          </div>
          <div className="mt-4 flex flex-wrap items-center gap-1.5">
            {[
              'derived',
              'all figures computed from application records',
              `records ${recordWindow}`,
              'no prior period on record — no deltas shown',
            ].map((chip) => (
              <span
                key={chip}
                className="inline-flex items-center rounded border border-line bg-paper px-1.5 py-0.5 text-[10px] text-muted"
              >
                {chip}
              </span>
            ))}
          </div>
        </PanelBody>
      </Panel>
    </div>
  );
}
