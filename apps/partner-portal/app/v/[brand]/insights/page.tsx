'use client';
import { notFound, useParams } from 'next/navigation';
import Link from 'next/link';
import { useMemo } from 'react';
import { BRANDS, BRAND_ORDER, type BrandCode } from '@eazepay/shared-types';
import { Panel, PanelHeader, PanelBody } from '../../../../components/ae-panel';
import { applicationsForPartner, type ApplicationRow } from '../../../../lib/master-data';
import { currentPartnerForBrand } from '../../../../lib/partner-profile';
import { HeroBand } from '../../../_command-center/HeroBand';
import { deriveCommandHero, DEFAULT_PERIOD } from '../../../../lib/command-hero';
import { CreditDonut, type DonutSegment } from '../../../_command-center/CreditDonut';

/**
 * Brand portal — Insights.
 *
 * Mirrors the MASTER Insights page (app/insights/page.tsx) — shared navy
 * <HeroBand> over a small number of ae-panel cards (tapering Pipeline funnel,
 * Decline insight, Credit band mix, derived Commentary) — but every figure is
 * scoped to ONE merchant. This is the merchant looking at their OWN book, not a
 * vertical-wide operator console.
 *
 * Tenant scope — the partner is resolved from the route brand via
 * `currentPartnerForBrand` (medpay→p_helio, tradepay→p_orion, coachpay→p_atlas),
 * NEVER from the URL body/query. Every number derives from
 * `applicationsForPartner(partner.id)`, the SAME partner-scoped set the brand
 * dashboard (app/v/[brand]/page.tsx) reads. The master /insights surface is the
 * only cross-tenant view; nothing here is brand-wide.
 *
 * Honest data discipline: a single practice's real book is SMALL (a handful of
 * applications), so funnel/decline/credit read small-or-empty by construction.
 * An empty stage is an honest sliver, never a fabricated number.
 */

const slugToBrand = (slug: string): BrandCode | null =>
  BRAND_ORDER.find((b) => BRANDS[b].slug === slug) ?? null;

/* ----------------------------------------------------------------------- */
/*  Formatting helpers — match the master Insights money form.              */
/* ----------------------------------------------------------------------- */

const fmtUsd = (cents: number): string => `$${Math.round(cents / 100).toLocaleString('en-US')}`;
const fmtPct = (n: number, decimals = 1): string => `${(n * 100).toFixed(decimals)}%`;

const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
function fmtDay(iso: string | undefined): string {
  if (!iso) return '—';
  const [y, m, d] = iso.split('-');
  if (!y || !m || !d) return iso;
  return `${MONTHS[Number(m) - 1] ?? ''} ${Number(d)}, ${y}`;
}

/* ----------------------------------------------------------------------- */
/*  FICO bands — same navy→light-blue ramp as the brand dashboard donut.    */
/* ----------------------------------------------------------------------- */

const FICO_BANDS: { key: string; label: string; min: number; color: string }[] = [
  { key: '760+', label: '760+ · Super-prime', min: 760, color: '#BFDBFE' },
  { key: '700-759', label: '700–759 · Prime', min: 700, color: '#60A5FA' },
  { key: '660-699', label: '660–699 · Near-prime', min: 660, color: '#3B82F6' },
  { key: '620-659', label: '620–659 · Subprime', min: 620, color: '#1E3A8A' },
  { key: '<620', label: '<620 · Deep subprime', min: 0, color: '#0F172A' },
];

/* ----------------------------------------------------------------------- */
/*  Tapering-funnel geometry — same construction as the master Insights.    */
/* ----------------------------------------------------------------------- */

const FUNNEL_W = 320;
const FUNNEL_BAND_H = 58;
const FUNNEL_GAP = 34;
const FUNNEL_PAD_Y = 8;
const FUNNEL_MIN_W = 0.16; // floor so a zero/near-zero last stage still renders a sliver
/* navy → light-blue, deepening toward the bottom (Funded). */
const FUNNEL_FILL = ['#93C5FD', '#60A5FA', '#3B82F6', '#1D4ED8'];

interface FunnelStage {
  label: string;
  count: number;
}

interface FunnelGeo extends FunnelStage {
  x: number;
  y: number;
  w: number;
  bandH: number;
  fill: string;
  sharePct: number;
  dropPct: number | null;
}

function buildFunnelGeo(stages: FunnelStage[], total: number): { geo: FunnelGeo[]; height: number } {
  const height =
    FUNNEL_PAD_Y * 2 + stages.length * FUNNEL_BAND_H + (stages.length - 1) * FUNNEL_GAP;
  const geo = stages.map((s, i) => {
    const frac = total > 0 ? Math.max(s.count / total, FUNNEL_MIN_W) : FUNNEL_MIN_W;
    const w = frac * FUNNEL_W;
    const x = (FUNNEL_W - w) / 2;
    const y = FUNNEL_PAD_Y + i * (FUNNEL_BAND_H + FUNNEL_GAP);
    const prev = stages[i - 1];
    const dropPct = prev && prev.count > 0 ? (prev.count - s.count) / prev.count : null;
    return {
      ...s,
      x,
      y,
      w,
      bandH: FUNNEL_BAND_H,
      fill: FUNNEL_FILL[i] ?? '#1D4ED8',
      sharePct: total > 0 ? s.count / total : 0,
      dropPct,
    };
  });
  return { geo, height };
}

/* ----------------------------------------------------------------------- */
/*  Page                                                                    */
/* ----------------------------------------------------------------------- */

export default function BrandInsightsPage(): JSX.Element {
  const { brand: brandSlug } = useParams<{ brand: string }>();
  const brand = slugToBrand(brandSlug);
  if (!brand) notFound();

  // The insights layout is only meaningful for the three product brands.
  // EazePay Direct flows through a different surface; routing prevents
  // reaching here for it, but fall back defensively to tradepay.
  const productBrand: 'medpay' | 'tradepay' | 'coachpay' =
    brand === 'medpay' || brand === 'tradepay' || brand === 'coachpay' ? brand : 'tradepay';

  const spec = BRANDS[brand];
  const partner = useMemo(() => currentPartnerForBrand(productBrand), [productBrand]);
  if (!partner) notFound();

  // Tenant scope — every figure on this page is derived from the signed-in
  // partner's OWN application set (the canonical partner-scoped source every
  // /v/<brand>/* surface reads). Honest-empty if the partner has no records.
  const partnerApps = useMemo(() => applicationsForPartner(partner.id), [partner.id]);

  // Hero — the partner's own pipeline + funding, period-switchable, six KPI
  // columns. Same shared <HeroBand> the master /insights uses; deriveCommandHero
  // accepts the pre-scoped partner set so the master call sites are untouched.
  const hero = useMemo(() => deriveCommandHero(partnerApps), [partnerApps]);

  // Status-derived counts — every metric below traces to partnerApps.
  const {
    totalApps,
    funnelStages,
    fundedCount,
    fundedCents,
    approvedPlus,
    declinedCount,
    decidedCount,
    approvalRate,
    declineRate,
    pullThrough,
    recordWindow,
  } = useMemo(() => {
    const total = partnerApps.length;
    const funded = partnerApps.filter((a) => a.status === 'funded');
    const approved = partnerApps.filter((a) => a.status === 'approved').length + funded.length;
    const declined = partnerApps.filter((a) => a.status === 'declined').length;
    const decided = approved + declined;
    // In-review-or-further: anything past the initial submission.
    const inReviewPlus = partnerApps.filter((a) => a.status !== 'submitted').length;
    const sorted = partnerApps.map((a) => a.date).sort();
    return {
      totalApps: total,
      fundedCount: funded.length,
      fundedCents: funded.reduce((s, a) => s + a.amountCents, 0),
      approvedPlus: approved,
      declinedCount: declined,
      decidedCount: decided,
      approvalRate: decided > 0 ? approved / decided : null,
      declineRate: decided > 0 ? declined / decided : null,
      pullThrough: total > 0 ? funded.length / total : null,
      // Cumulative "reached at least this stage" — monotonic by construction.
      funnelStages: [
        { label: 'Submitted', count: total },
        { label: 'In review', count: inReviewPlus },
        { label: 'Approved', count: approved },
        { label: 'Funded', count: funded.length },
      ] as FunnelStage[],
      recordWindow:
        sorted.length > 0
          ? `${fmtDay(sorted[0])} – ${fmtDay(sorted[sorted.length - 1])}`
          : '—',
    };
  }, [partnerApps]);

  const { geo: funnelGeo, height: funnelHeight } = useMemo(
    () => buildFunnelGeo(funnelStages, totalApps),
    [funnelStages, totalApps],
  );

  // Credit insights — REAL FICO-band distribution over the partner's apps.
  const { creditSegments, scoredCount } = useMemo(() => {
    const scored = partnerApps.filter((a) => typeof a.fico === 'number' && a.fico > 0);
    const counts = new Map<string, number>(FICO_BANDS.map((b) => [b.key, 0]));
    for (const a of scored) {
      const band = FICO_BANDS.find((b) => a.fico >= b.min);
      if (band) counts.set(band.key, (counts.get(band.key) ?? 0) + 1);
    }
    const segments: DonutSegment[] = FICO_BANDS.map((b) => {
      const count = counts.get(b.key) ?? 0;
      return {
        key: b.key,
        label: b.label,
        count,
        fraction: scored.length > 0 ? count / scored.length : 0,
        color: b.color,
        href: `/v/${brandSlug}/applications`,
      };
    }).filter((s) => s.count > 0);
    return { creditSegments: segments, scoredCount: scored.length };
  }, [partnerApps, brandSlug]);

  // Commentary — template strings from the SAME aggregates rendered above.
  // No narrative invention: every clause cites a number on this page.
  const commentary: string[] = useMemo(
    () => [
      `${fmtUsd(fundedCents)} funded across ${fundedCount} loan${fundedCount === 1 ? '' : 's'} from ${totalApps} application${totalApps === 1 ? '' : 's'} on record (${recordWindow}).`,
      approvalRate !== null
        ? `Approval rate ${fmtPct(approvalRate)} — ${approvedPlus} of ${decidedCount} decided application${decidedCount === 1 ? '' : 's'} approved or funded; ${declinedCount} declined.`
        : 'No decided applications yet — approval rate not computable.',
      pullThrough !== null
        ? `End-to-end pull-through ${fmtPct(pullThrough)} — ${fundedCount} of ${totalApps} application${totalApps === 1 ? '' : 's'} reached funding.`
        : 'No applications on record yet.',
    ],
    [
      fundedCents,
      fundedCount,
      totalApps,
      recordWindow,
      approvalRate,
      approvedPlus,
      decidedCount,
      declinedCount,
      pullThrough,
    ],
  );

  return (
    <div className="px-4 sm:px-7 pt-5 pb-8 space-y-4">
      {/* Breadcrumbs — same chrome as the brand dashboard. */}
      <nav
        aria-label="Breadcrumb"
        className="flex items-center gap-1.5 text-[10px] uppercase tracking-[0.1em] text-muted font-semibold flex-wrap"
      >
        <Link href={`/v/${brandSlug}`} className="hover:text-ink">
          {spec.name}
        </Link>
        <span className="text-soft" aria-hidden>
          /
        </span>
        <span aria-current="page">Insights</span>
      </nav>

      {/* Hero band — the partner's OWN pipeline + funding, period-switchable, six
          KPI columns. Same shared <HeroBand> the master /insights uses; only the
          eyebrow context + subtitle copy are page-specific. */}
      <HeroBand
        eyebrowDate={hero.eyebrowDate}
        buckets={hero.buckets}
        defaultPeriod={DEFAULT_PERIOD}
        context={`${spec.name.toUpperCase()} · INSIGHTS`}
        subtitleTemplate={`${partner.legalName} · pipeline & funding {period}`}
      />

      {/* Row 1 — funnel + decline insight. items-stretch so both panels share one
          height; each card body fills it (no empty bottom void). */}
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
                  viewBox={`0 0 ${FUNNEL_W} ${funnelHeight}`}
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
                  {/* stage bands — label + count inside wide bands; narrow bands put
                      their label to the right in ink so it never gets cramped. */}
                  {funnelGeo.map((g) => {
                    const countLabel = g.count.toLocaleString('en-US');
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
                            band — labelled so it's self-explanatory. */}
                        {g.dropPct !== null && (
                          <text
                            x={FUNNEL_W / 2}
                            y={g.y - FUNNEL_GAP / 2 + 4}
                            textAnchor="middle"
                            className="numeric pointer-events-none select-none"
                            fontSize={10}
                            fill="#94A3B8"
                          >
                            {g.dropPct === 0 ? 'no drop-off' : `${fmtPct(g.dropPct, 0)} drop-off`}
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
            title="Approvals & declines"
            action={
              <span className="numeric text-[11px] text-soft">
                {declineRate !== null ? `${fmtPct(declineRate)} of decided` : '—'}
              </span>
            }
          />
          <PanelBody className="flex flex-1 flex-col">
            <div className="flex items-baseline gap-6 border-b border-line2 pb-3">
              <div>
                <p className="eyebrow">Approved</p>
                <p className="numeric text-[22px] font-semibold tracking-tight text-ink">
                  {approvedPlus}
                </p>
                <p className="text-[10px] text-soft">
                  {approvalRate !== null ? `${fmtPct(approvalRate)} of decided` : '—'}
                </p>
              </div>
              <div>
                <p className="eyebrow">Declined</p>
                <p className="numeric text-[22px] font-semibold tracking-tight text-ink">
                  {declinedCount}
                </p>
                <p className="text-[10px] text-soft">
                  {declineRate !== null ? `${fmtPct(declineRate)} of decided` : '—'}
                </p>
              </div>
              <div>
                <p className="eyebrow">Funded</p>
                <p className="numeric text-[22px] font-semibold tracking-tight text-ink">
                  {fundedCount}
                </p>
                <p className="text-[10px] text-soft">{fmtUsd(fundedCents)}</p>
              </div>
            </div>
            {decidedCount === 0 ? (
              <div className="flex flex-1 items-center justify-center">
                <p className="text-[12px] text-soft">No decided applications yet.</p>
              </div>
            ) : (
              <div className="mt-1 flex flex-1 flex-col justify-center gap-3">
                {[
                  { label: 'Approved or funded', count: approvedPlus, fill: '#3B82F6' },
                  { label: 'Declined', count: declinedCount, fill: '#1E3A8A' },
                ].map((r) => (
                  <div
                    key={r.label}
                    className="group grid grid-cols-[120px_1fr_36px] items-center gap-3"
                  >
                    <p className="truncate text-[11.5px] text-ink2">{r.label}</p>
                    <div className="relative h-2 overflow-hidden rounded-full bg-line2">
                      <div
                        className="absolute inset-y-0 left-0 rounded-full transition-all duration-150 group-hover:brightness-95"
                        style={{
                          width: `${(r.count / decidedCount) * 100}%`,
                          background: r.fill,
                        }}
                      />
                    </div>
                    <p className="numeric text-right text-[11px] text-muted">
                      {fmtPct(r.count / decidedCount, 0)}
                    </p>
                  </div>
                ))}
                <p className="mt-1 text-[11px] text-soft">
                  Based on {decidedCount} decided application{decidedCount === 1 ? '' : 's'};{' '}
                  {totalApps - decidedCount} still in pipeline.
                </p>
              </div>
            )}
          </PanelBody>
        </Panel>
      </div>

      {/* Row 2 — credit band mix + commentary. */}
      <div className="grid grid-cols-1 items-stretch gap-4 xl:grid-cols-2">
        <Panel className="flex flex-col">
          <PanelHeader
            title="Credit band mix"
            action={<span className="numeric text-[11px] text-soft">{scoredCount} scored</span>}
          />
          <div className="flex flex-1 items-center p-5">
            <CreditDonut segments={creditSegments} total={scoredCount} />
          </div>
        </Panel>

        <Panel className="flex flex-col">
          <PanelHeader
            title="Commentary"
            description="Auto-derived from your application records"
            action={
              <span className="inline-flex items-center rounded-md bg-blue-100 px-2 py-0.5 text-[11px] font-medium tracking-tight text-ink">
                derived
              </span>
            }
          />
          <PanelBody className="flex flex-1 flex-col">
            <div className="space-y-2 text-sm text-ink2">
              {commentary.map((s, i) => (
                <p key={i}>{s}</p>
              ))}
            </div>
            <div className="mt-4 flex flex-wrap items-center gap-1.5">
              {[
                'derived',
                'all figures computed from your application records',
                `records ${recordWindow}`,
                'scoped to this account only',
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
    </div>
  );
}
