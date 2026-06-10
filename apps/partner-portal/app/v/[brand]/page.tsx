'use client';
import { notFound, useParams } from 'next/navigation';
import Link from 'next/link';
import { useMemo } from 'react';
import { BRANDS, BRAND_ORDER, type BrandCode } from '@eazepay/shared-types';
import { Panel, PanelHeader } from '../../../components/ae-panel';
import { applicationsForPartner, type ApplicationRow } from '../../../lib/master-data';
import { currentPartnerForBrand } from '../../../lib/partner-profile';
import { HeroBand } from '../../_command-center/HeroBand';
import { deriveCommandHero, DEFAULT_PERIOD } from '../../../lib/command-hero';
import { MonthlyChart, type MonthPoint } from '../../_command-center/MonthlyChart';
import { CreditDonut, type DonutSegment } from '../../_command-center/CreditDonut';
import { ApprovalTrendLine, type TrendPoint } from '../../_command-center/ApprovalTrendLine';

/**
 * Brand portal — Dashboard.
 *
 * Brought to full parity with the MASTER command-centre (app/page.tsx): the
 * compact navy <HeroBand> (period-switchable funded volume + six KPI columns)
 * over <MonthlyChart> + <CreditDonut> + <ApprovalTrendLine> in ae-panel
 * Panels — the SAME components, the same layout, the same A&E design tokens.
 *
 * Tenant scope — this page is the merchant's OWN portal. Every figure is
 * derived from `applicationsForPartner(partner.id)`, the SAME partner-scoped
 * application set every other `/v/<brand>/*` surface reads. The partner is
 * resolved from the route brand via `currentPartnerForBrand` (medpay→p_helio,
 * tradepay→p_orion, coachpay→p_atlas) — never from the URL body/query. The
 * master command-centre is the only surface with a cross-tenant view.
 *
 * Honest data discipline: a single merchant's real book is SMALL (a handful of
 * applications), so the charts read small-or-empty by construction — NOT the
 * master's hundreds-scale sample book. An empty month is a baseline tick, never
 * a fabricated bar. No sample injection on this page.
 */

const slugToBrand = (slug: string): BrandCode | null =>
  BRAND_ORDER.find((b) => BRANDS[b].slug === slug) ?? null;

/* ----------------------------------------------------------------------- */
/*  Formatting helpers — match the master command-centre's money form.      */
/* ----------------------------------------------------------------------- */

const fmtUsd = (cents: number): string => `$${Math.round(cents / 100).toLocaleString('en-US')}`;
const fmtUsdCompact = (cents: number): string => {
  const d = cents / 100;
  if (d >= 1_000_000) return `$${(d / 1_000_000).toFixed(1)}M`;
  if (d >= 1_000) return `$${Math.round(d / 1_000)}K`;
  return `$${Math.round(d)}`;
};
const fmtPct = (n: number, decimals = 1): string => `${(n * 100).toFixed(decimals)}%`;

const MONTH_ABBR = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const monthLabel = (ym: string): string => {
  const [y, m] = ym.split('-');
  return `${MONTH_ABBR[Number(m) - 1] ?? ''} ${y}`;
};

/* ----------------------------------------------------------------------- */
/*  FICO bands — same navy→light-blue ramp as the master Credit Insights.   */
/* ----------------------------------------------------------------------- */

const FICO_BANDS: { key: string; label: string; min: number; color: string; slug: string }[] = [
  { key: '760+', label: '760+ · Super-prime', min: 760, color: '#BFDBFE', slug: 'super-prime' },
  { key: '700-759', label: '700–759 · Prime', min: 700, color: '#60A5FA', slug: 'prime' },
  { key: '660-699', label: '660–699 · Near-prime', min: 660, color: '#3B82F6', slug: 'near-prime' },
  { key: '620-659', label: '620–659 · Subprime', min: 620, color: '#1E3A8A', slug: 'subprime' },
  { key: '<620', label: '<620 · Deep subprime', min: 0, color: '#0F172A', slug: 'deep-subprime' },
];

/* ----------------------------------------------------------------------- */
/*  Trailing-12 month axis — derived from the partner's REAL applications.   */
/*                                                                          */
/*  Same construction as the master, but NO sample backfill: a merchant     */
/*  sees their own (smaller) book. "now" anchors to the latest application   */
/*  date so the relative window stays live against the demo records; an      */
/*  empty month renders a baseline tick, never a fabricated bar.            */
/* ----------------------------------------------------------------------- */

interface MonthBucket {
  ym: string;
  label: string;
  short: string;
  apps: number;
  fundedCents: number;
  positives: number;
  decided: number;
}

function buildTrailing12(apps: ApplicationRow[]): MonthBucket[] {
  const sortedDates = apps.map((a) => a.date).sort();
  const lastDate = sortedDates[sortedDates.length - 1];
  const now = lastDate ? new Date(`${lastDate}T00:00:00Z`) : new Date('2026-05-09T00:00:00Z');

  const axis: MonthBucket[] = [];
  for (let i = 11; i >= 0; i -= 1) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1));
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
  for (const a of apps) {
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

const CHART_BODY_PX = 168 - 22; // chart height minus the on-bar label row (master parity).

function toMonthPoints(
  axis: MonthBucket[],
  max: number,
  valueFor: (b: MonthBucket) => number,
  tooltipFor: (b: MonthBucket) => string,
): MonthPoint[] {
  return axis.map((b) => {
    const populated = b.apps > 0;
    return {
      ym: b.ym,
      label: b.label,
      short: b.short,
      populated,
      sample: false, // partner book is REAL — never sample.
      heightPx: max === 0 ? 0 : Math.round((valueFor(b) / max) * CHART_BODY_PX),
      valueShort: '',
      tooltip: tooltipFor(b),
    };
  });
}

export default function BrandHomePage(): JSX.Element {
  const { brand: brandSlug } = useParams<{ brand: string }>();
  const brand = slugToBrand(brandSlug);
  if (!brand) notFound();

  // The dashboard layout is only meaningful for the three product brands.
  // EazePay Direct flows through a different surface; routing prevents
  // reaching here for it, but fall back defensively to tradepay.
  const productBrand: 'medpay' | 'tradepay' | 'coachpay' =
    brand === 'medpay' || brand === 'tradepay' || brand === 'coachpay' ? brand : 'tradepay';

  const spec = BRANDS[brand];
  const partner = useMemo(() => currentPartnerForBrand(productBrand), [productBrand]);

  // Tenant scope — every figure on this page is derived from the
  // signed-in partner's OWN application set (the canonical partner-scoped
  // source every /v/<brand>/* surface reads). Honest-empty if the partner
  // has no records.
  const partnerApps = useMemo(
    () => (partner ? applicationsForPartner(partner.id) : []),
    [partner],
  );

  // Hero — the partner's own funded volume + KPIs, period-switchable.
  // deriveCommandHero accepts any pre-scoped app array; the master passes
  // its full set, the partner passes its scoped set. No master change.
  const hero = useMemo(() => deriveCommandHero(partnerApps), [partnerApps]);

  // Trailing-12 month buckets — real, partner-scoped, no sample backfill.
  const axis = useMemo(() => buildTrailing12(partnerApps), [partnerApps]);
  const maxApps = useMemo(() => Math.max(1, ...axis.map((b) => b.apps)), [axis]);
  const maxFunded = useMemo(() => Math.max(1, ...axis.map((b) => b.fundedCents)), [axis]);

  const appPoints = useMemo(
    () =>
      toMonthPoints(
        axis,
        maxApps,
        (b) => b.apps,
        (b) => `${b.label} · ${b.apps} ${b.apps === 1 ? 'submission' : 'submissions'}`,
      ),
    [axis, maxApps],
  );
  const fundedPoints = useMemo(
    () =>
      toMonthPoints(
        axis,
        maxFunded,
        (b) => b.fundedCents,
        (b) => `${b.label} · ${fmtUsd(b.fundedCents)} funded`,
      ),
    [axis, maxFunded],
  );

  const approvalTrend: TrendPoint[] = useMemo(
    () =>
      axis.map((b) => {
        const rate = b.decided > 0 ? b.positives / b.decided : null;
        return {
          ym: b.ym,
          short: b.short,
          rate,
          sample: false,
          tooltip:
            rate !== null
              ? `${b.label} · ${fmtPct(rate, 0)} approved · ${b.positives} of ${b.decided} decided`
              : `${b.label} · no decided applications`,
        };
      }),
    [axis],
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

  const appVolumeTotal = axis.reduce((s, b) => s + b.apps, 0);
  const fundedVolumeTotal = axis.reduce((s, b) => s + b.fundedCents, 0);

  return (
    <div className="px-4 sm:px-7 pt-5 pb-8 space-y-4">
      {/* Breadcrumbs — same chrome as the master command-centre. */}
      <nav
        aria-label="Breadcrumb"
        className="flex items-center gap-1.5 text-[10px] uppercase tracking-[0.1em] text-muted font-semibold flex-wrap"
      >
        <span>{spec.name}</span>
        <span className="text-soft" aria-hidden>
          /
        </span>
        <span aria-current="page">Dashboard</span>
      </nav>

      {/* Hero band — the partner's OWN funded volume, period-switchable, six
          KPI columns. Server-equivalent derivation scoped to this merchant. */}
      <HeroBand
        eyebrowDate={hero.eyebrowDate}
        buckets={hero.buckets}
        defaultPeriod={DEFAULT_PERIOD}
        context={spec.name.toUpperCase()}
        subtitleTemplate={
          partner
            ? `${partner.legalName} · total funded {period}`
            : 'Total funded {period}'
        }
      />

      {/* Row 1 — full trailing-12-month charts (partner-scoped, real). */}
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
        <Panel>
          <PanelHeader
            title="Application volume by month"
            action={<span className="numeric text-[11px] text-soft">{appVolumeTotal}</span>}
          />
          <div className="p-5">
            <MonthlyChart points={appPoints} />
          </div>
        </Panel>

        <Panel>
          <PanelHeader
            title="Funded amount by month"
            action={
              <span className="numeric text-[11px] text-soft">
                {fmtUsdCompact(fundedVolumeTotal)}
              </span>
            }
          />
          <div className="p-5">
            <MonthlyChart points={fundedPoints} />
          </div>
        </Panel>
      </div>

      {/* Row 1.5 — Credit Insights + Approval rate, side-by-side panels. */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2 lg:items-stretch">
        <Panel className="flex flex-col">
          <PanelHeader title="Credit insights" />
          <div className="flex flex-1 items-center p-5">
            <CreditDonut segments={creditSegments} total={scoredCount} />
          </div>
        </Panel>

        <Panel className="flex flex-col">
          <PanelHeader
            title="Approval rate"
            action={<span className="numeric text-[11px] text-soft">trailing 12</span>}
          />
          <div className="flex flex-1 items-center p-5">
            <ApprovalTrendLine points={approvalTrend} />
          </div>
        </Panel>
      </div>

      {/* Row 2 — Recent applications, ae-panel chrome, clean status (no pills). */}
      <Panel>
        <PanelHeader
          title="Recent applications"
          action={
            <Link
              href={`/v/${brandSlug}/applications`}
              className="text-xs text-blue-500 hover:underline"
            >
              View all →
            </Link>
          }
        />
        <RecentApplications brandSlug={brandSlug} apps={partnerApps} />
      </Panel>
    </div>
  );
}

/* ----------------------------------------------------------------------- */
/*  Recent applications table — A&E chrome, clean status (no colored pills). */
/* ----------------------------------------------------------------------- */

const STATUS_LABEL: Record<ApplicationRow['status'], string> = {
  submitted: 'Submitted',
  in_review: 'In review',
  approved: 'Approved',
  funded: 'Funded',
  declined: 'Declined',
};

const RECENT_COLS = 'grid items-center gap-4 grid-cols-[minmax(0,1fr)_120px_96px_110px] px-5';

function RecentApplications({
  brandSlug,
  apps,
}: {
  brandSlug: string;
  apps: ApplicationRow[];
}): JSX.Element {
  const recent = [...apps].sort((a, b) => (a.date < b.date ? 1 : -1)).slice(0, 6);

  if (recent.length === 0) {
    return <p className="px-5 py-6 text-sm text-soft">No applications on record yet.</p>;
  }

  return (
    <>
      <div
        className={`${RECENT_COLS} py-3 text-[11px] uppercase tracking-[0.08em] font-medium text-muted border-b border-line2`}
      >
        <div>Client</div>
        <div className="text-right">Amount</div>
        <div className="text-right">Status</div>
        <div className="text-right">Submitted</div>
      </div>
      {recent.map((a) => (
        <Link
          key={a.id}
          href={`/v/${brandSlug}/applications/${a.id}`}
          className={`${RECENT_COLS} py-3 text-[12px] border-b border-line2 last:border-b-0 hover:bg-paper/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-border-focus`}
        >
          <div className="min-w-0">
            <span className="block truncate text-[12.5px] font-medium text-ink">{a.customer}</span>
            <span className="block truncate text-[11px] text-muted">{a.partner}</span>
          </div>
          <div className="numeric text-right font-semibold text-ink">
            {fmtUsd(a.amountCents)}
          </div>
          <div className="text-right text-ink2">{STATUS_LABEL[a.status]}</div>
          <div className="numeric text-right text-muted">{a.date}</div>
        </Link>
      ))}
    </>
  );
}
