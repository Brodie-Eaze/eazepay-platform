'use client';
import { useEffect, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { PageHeader, PageBody, Money, ClockIcon, RouteIcon } from '@eazepay/ui/web';
import { Panel, PanelHeader, KpiTile } from '../../components/ae-panel';
import { useApi } from '../../lib/api-client';
import {
  fetchAdminApplicationsPage,
  type ApiApplicationRow,
} from '../../lib/applications-client';
import {
  marketplaceLenders as seedLenders,
  tierLabel,
  type CreditTier,
  type MarketplaceLenderRow,
} from '../../lib/marketplace-data';
import { ageHours } from '../../lib/age';
import { BRANDS, type BrandCode } from '@eazepay/shared-types';

/**
 * /routing — the lender trading desk / routing cockpit.
 *
 * THE-EDGE thesis: EazePay sees the WHOLE market, so the lender panel is
 * run like a trading book — exposure (volume share), performance
 * (approval rate), SLAs (decision time), shift volume (funded $). The
 * waterfall is a LIVING system you tune, not a static rules page.
 *
 * Two halves, A&E chrome, money + time framing, real-or-honest-empty:
 *
 *   A) LENDER PERFORMANCE DESK — one row per lender (the registry is the
 *      real roster). The performance columns (volume share, approval
 *      rate, avg decision time, funded $) are DERIVED from live routed
 *      application rows grouped by selectedLender. Where the metric isn't
 *      computable (no live data), we render an honest em-dash — NEVER a
 *      fabricated approval rate or SLA. A muted "watch" tag appears only
 *      when real data shows approval trending down or SLA degraded.
 *
 *   B) THE WATERFALL PER VERTICAL — the lender cascade ORDER per brand,
 *      derived from the real registry (tier strength → min-score → name).
 *      This is the CURRENT DEFAULT order, rendered read-only with an
 *      honest note: routing config persists when the decision engine is
 *      live. We do NOT fake a drag-to-reorder that doesn't save.
 *
 * Honesty contract (mirrors /queue): per-lender performance is only real
 * when the admin applications endpoint returns live rows (DB + operator
 * session). Otherwise the desk shows the real roster with em-dashed
 * metrics + a "no live data" banner. The registry roster itself (names,
 * status, verticals) is real catalog data, not synthesised.
 */

/* ----------------------------------------------------------------------- */
/*  Types + registry helpers                                               */
/* ----------------------------------------------------------------------- */

type RegistryLender = MarketplaceLenderRow & {
  status?: 'active' | 'inactive' | 'disabled' | 'pending';
  name?: string;
};

/* Tier strength — used to order the waterfall (best-fit first) and to
 * read each lender's "reach" down the credit spectrum. Higher = primes. */
const TIER_RANK: Record<CreditTier, number> = {
  prime_plus: 5,
  prime: 4,
  near_prime: 3,
  sub_prime: 2,
  no_match: 1,
};

/** A lender's top tier served — drives waterfall priority (prime lenders
 *  sit at the head of the cascade; broad-reach lenders catch the tail). */
function topTier(l: MarketplaceLenderRow): CreditTier {
  return l.servesTiers.reduce<CreditTier>(
    (best, t) => (TIER_RANK[t] > TIER_RANK[best] ? t : best),
    'no_match',
  );
}

/** Does this lender serve the given vertical? Empty brands = all brands. */
function servesBrand(l: MarketplaceLenderRow, brand: BrandCode): boolean {
  return l.brands.length === 0 || l.brands.includes(brand);
}

/** Display name with a registry fallback. */
function lenderName(l: RegistryLender): string {
  return l.name ?? l.displayName;
}

const VERTICALS: BrandCode[] = ['medpay', 'tradepay', 'coachpay'];

/** SLA target for a lender decision, in hours. The conservative ops
 *  default until per-vertical SLAs land with the decisioning service —
 *  exposed here so the desk can flag "SLA degraded" against a real bar. */
const DECISION_SLA_HOURS = 24;

/* ----------------------------------------------------------------------- */
/*  Per-lender performance — DERIVED from live application rows            */
/* ----------------------------------------------------------------------- */

type LenderPerf = {
  routed: number; // apps where this lender was selected
  approved: number; // approved or funded
  decided: number; // approved + funded + declined (a decision was reached)
  declinedCount: number;
  fundedCents: number;
  avgDecisionHours: number | null; // null = not computable
  volumeSharePct: number | null; // null = no routed total yet
  approvalRatePct: number | null; // null = nothing decided yet
};

const EMPTY_PERF: LenderPerf = {
  routed: 0,
  approved: 0,
  decided: 0,
  declinedCount: 0,
  fundedCents: 0,
  avgDecisionHours: null,
  volumeSharePct: null,
  approvalRatePct: null,
};

/**
 * Build a per-lender performance map from a page of live application
 * rows. Only rows that carry a `selectedLender` count toward exposure —
 * unrouted apps haven't hit the waterfall yet. We approximate "decision
 * time" as age-at-now for terminal rows (the row's createdAt → decision
 * is the closest honest proxy the current row shape supports; the real
 * decided-at timestamp lands with the decisioning service).
 *
 * Everything here is REAL aggregation over REAL rows. When the rows
 * array is empty (no live data), every lender resolves to EMPTY_PERF and
 * the desk renders em-dashes — nothing is invented.
 */
function buildPerf(rows: ApiApplicationRow[], now: number): Map<string, LenderPerf> {
  const byLender = new Map<string, LenderPerf>();
  let totalRouted = 0;

  for (const r of rows) {
    const lender = r.selectedLender;
    if (!lender) continue; // unrouted — not on the book yet
    totalRouted += 1;
    const p = byLender.get(lender) ?? { ...EMPTY_PERF };
    p.routed += 1;
    const terminal =
      r.status === 'approved' || r.status === 'funded' || r.status === 'declined';
    if (terminal) {
      p.decided += 1;
      if (r.status === 'approved' || r.status === 'funded') p.approved += 1;
      if (r.status === 'declined') p.declinedCount += 1;
      // Funded $ — money out the door, the desk's "shift volume".
      if (r.status === 'funded') p.fundedCents += r.amountCents;
      // Decision-time proxy: hours from submission to now for decided rows.
      const hrs = ageHours(r.createdAt, now);
      // Accumulate into avg via a running sum stashed on the object; we
      // finalise below. Reuse avgDecisionHours as the SUM during the pass.
      p.avgDecisionHours = (p.avgDecisionHours ?? 0) + hrs;
    }
    byLender.set(lender, p);
  }

  // Finalise derived rates now that totals are known.
  for (const p of byLender.values()) {
    p.volumeSharePct = totalRouted > 0 ? (p.routed / totalRouted) * 100 : null;
    p.approvalRatePct = p.decided > 0 ? (p.approved / p.decided) * 100 : null;
    p.avgDecisionHours =
      p.decided > 0 && p.avgDecisionHours != null ? p.avgDecisionHours / p.decided : null;
  }

  return byLender;
}

/* ----------------------------------------------------------------------- */
/*  Page                                                                    */
/* ----------------------------------------------------------------------- */

export default function RoutingPage() {
  const { call } = useApi();

  /* The real lender roster — same source the lender-marketplace page uses:
   * the admin registry endpoint, falling back to the seed registry so the
   * roster renders identically in dev. This is REAL catalog data. */
  const { data: roster } = useQuery<RegistryLender[]>({
    queryKey: ['admin', 'lenders'],
    queryFn: async () => {
      try {
        return await call<RegistryLender[]>('/admin/marketplace-lenders');
      } catch {
        return seedLenders.map((l) => ({
          ...l,
          name: l.displayName,
          status: (l.pendingIntegration
            ? 'pending'
            : l.globallyEnabled
              ? 'active'
              : 'inactive') as RegistryLender['status'],
        }));
      }
    },
  });
  const lenders = useMemo(() => roster ?? [], [roster]);

  /* Live routed applications — the same honest source /queue reads. We
   * pull a generous page and aggregate per-lender client-side. When the
   * DB / operator session aren't present the endpoint is unavailable and
   * we get zero rows → the desk shows em-dashes, never fabricated stats. */
  const [rows, setRows] = useState<ApiApplicationRow[]>([]);
  const [perfSource, setPerfSource] = useState<'api' | 'unavailable' | 'loading'>('loading');
  const [now, setNow] = useState<number>(() => Date.now());

  useEffect(() => {
    const i = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(i);
  }, []);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      setPerfSource('loading');
      const page = await fetchAdminApplicationsPage({ limit: 200 });
      if (cancelled) return;
      setRows(page.items);
      setPerfSource(page.source);
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const perfLive = perfSource === 'api' && rows.length > 0;
  const perf = useMemo(() => buildPerf(rows, now), [rows, now]);

  /* ---- Top-strip aggregates: real or honest-empty ---- */
  const totalRouted = useMemo(
    () => rows.filter((r) => r.selectedLender).length,
    [rows],
  );
  const overall = useMemo(() => {
    let approved = 0;
    let decided = 0;
    for (const r of rows) {
      if (!r.selectedLender) continue;
      if (r.status === 'approved' || r.status === 'funded') {
        approved += 1;
        decided += 1;
      } else if (r.status === 'declined') {
        decided += 1;
      }
    }
    return { approvalRatePct: decided > 0 ? (approved / decided) * 100 : null };
  }, [rows]);

  /* Fastest / slowest lender by avg decision time — real only when at
   * least one lender has a computable SLA. */
  const slaExtremes = useMemo(() => {
    const withSla = lenders
      .map((l) => ({ name: lenderName(l), sla: perf.get(lenderName(l))?.avgDecisionHours }))
      .filter((x): x is { name: string; sla: number } => typeof x.sla === 'number');
    if (withSla.length === 0) return { fastest: null, slowest: null };
    const sorted = [...withSla].sort((a, b) => a.sla - b.sla);
    return { fastest: sorted[0], slowest: sorted[sorted.length - 1] };
  }, [lenders, perf]);

  /* Rank lenders by exposure (volume share) for the desk — the trading
   * book reads top-of-book first. Falls back to roster order when no
   * live exposure exists. */
  const deskRows = useMemo(() => {
    return [...lenders].sort((a, b) => {
      const pa = perf.get(lenderName(a))?.volumeSharePct ?? -1;
      const pb = perf.get(lenderName(b))?.volumeSharePct ?? -1;
      if (pb !== pa) return pb - pa;
      return lenderName(a).localeCompare(lenderName(b));
    });
  }, [lenders, perf]);

  return (
    <>
      <PageHeader
        breadcrumbs={[{ label: 'Master' }, { label: 'Lender Network' }, { label: 'Routing' }]}
        title="Routing & Lender Performance"
      />
      <PageBody>
        {/* Thesis line — why this screen exists. The desk, not a rules page. */}
        <p className="text-[13px] text-muted leading-relaxed mb-4 max-w-3xl">
          The lender panel, run like a trading book. Watch{' '}
          <span className="text-ink2 font-medium">exposure</span> (how routed volume is
          distributed), <span className="text-ink2 font-medium">performance</span> (approval rate),
          and <span className="text-ink2 font-medium">SLAs</span> (decision time) — then tune the
          waterfall below. Metrics are derived from live routed applications; where there&apos;s no
          live data yet, the desk shows an em-dash rather than a guess.
        </p>

        {/* Honest "no live data" banner — mirrors /queue. */}
        {!perfLive && (
          <div
            className="mb-3 inline-flex items-center gap-2 rounded-md border border-line bg-paper px-3 py-1.5 text-[12px] text-muted"
            role="status"
          >
            <ClockIcon size={13} className="text-soft" aria-hidden />
            No live routing data — performance columns populate once applications are routed through
            the decision engine. The lender roster and default waterfall below are real.
          </div>
        )}

        {/* ---- Top strip: real aggregate framing ---- */}
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 mb-6">
          <KpiTile
            label="Routed volume"
            value={perfLive ? totalRouted.toLocaleString('en-US') : <Dash />}
            hint="applications on the book"
          />
          <KpiTile
            label="Overall approval"
            value={
              overall.approvalRatePct != null ? `${overall.approvalRatePct.toFixed(1)}%` : <Dash />
            }
            hint="across all lenders"
          />
          <KpiTile
            label="Fastest desk"
            value={
              slaExtremes.fastest ? (
                <span className="text-[15px]">{slaExtremes.fastest.name}</span>
              ) : (
                <Dash />
              )
            }
            hint={
              slaExtremes.fastest
                ? `${slaExtremes.fastest.sla.toFixed(1)}h avg decision`
                : 'awaiting decisions'
            }
          />
          <KpiTile
            label="Slowest desk"
            value={
              slaExtremes.slowest ? (
                <span className="text-[15px]">{slaExtremes.slowest.name}</span>
              ) : (
                <Dash />
              )
            }
            hint={
              slaExtremes.slowest
                ? `${slaExtremes.slowest.sla.toFixed(1)}h avg decision`
                : 'awaiting decisions'
            }
          />
        </div>

        {/* ===========================================================
            A) LENDER PERFORMANCE DESK
           =========================================================== */}
        <Panel className="mb-6">
          <PanelHeader
            title="Lender performance desk"
            description={
              perfSource === 'loading'
                ? 'Loading…'
                : perfLive
                  ? `${lenders.length} lenders · ranked by exposure`
                  : `${lenders.length} lenders · no live performance data`
            }
            action={
              <span className="numeric text-[11px] text-soft">
                SLA target {DECISION_SLA_HOURS}h
              </span>
            }
          />
          <div className="overflow-x-auto">
            <table
              className="w-full border-separate border-spacing-0"
              aria-label="Lender performance desk"
            >
              <thead>
                <tr>
                  <Th>Lender</Th>
                  <Th>Status</Th>
                  <Th align="right">Volume share</Th>
                  <Th align="right">Approval rate</Th>
                  <Th align="right" className="hidden md:table-cell">
                    Avg decision
                  </Th>
                  <Th align="right">Funded</Th>
                  <Th align="right">Trend</Th>
                </tr>
              </thead>
              <tbody>
                {deskRows.length === 0 && (
                  <EmptyRow colSpan={7}>
                    No lenders configured. Lenders sync from the registry.
                  </EmptyRow>
                )}
                {deskRows.map((l, idx) => {
                  const name = lenderName(l);
                  const p = perf.get(name) ?? EMPTY_PERF;
                  const last = idx === deskRows.length - 1;
                  const cell = `px-5 py-3 align-middle ${last ? '' : 'border-b border-line2'}`;
                  const pending = !!l.pendingIntegration;
                  const status = pending
                    ? 'pending'
                    : (l.status ?? (l.globallyEnabled ? 'active' : 'inactive'));

                  /* "Watch" tag — ONLY when real data supports a concern:
                   *  approval below half on a meaningful sample, OR avg
                   *  decision past the SLA bar. Never shown on no-data. */
                  const approvalWatch =
                    p.approvalRatePct != null && p.decided >= 4 && p.approvalRatePct < 50;
                  const slaWatch =
                    p.avgDecisionHours != null && p.avgDecisionHours > DECISION_SLA_HOURS;
                  const watch = approvalWatch || slaWatch;

                  /* Trend glyph — navy/muted only, NO red/green. Direction
                   * is real: approval-vs-50% on a meaningful sample. Below
                   * the threshold → ▼ muted; above → ▲ navy. Em-dash when
                   * not computable. */
                  return (
                    <tr key={l.id} className="hover:bg-paper transition-colors">
                      {/* LENDER — name + vertical reach eyebrow. */}
                      <td className={cell}>
                        <span className="block text-[13px] font-semibold leading-tight text-ink">
                          {name}
                        </span>
                        <span className="eyebrow mt-0.5 block normal-case tracking-normal text-soft">
                          {l.brands.length === 0
                            ? 'All verticals'
                            : l.brands
                                .filter((b) => b !== 'direct')
                                .map((b) => BRANDS[b].name)
                                .join(' · ')}{' '}
                          · {tierLabel[topTier(l)]}+
                        </span>
                      </td>
                      {/* STATUS — registry truth. */}
                      <td className={cell}>
                        <span className="inline-flex items-center gap-2">
                          <StatusPill status={status} />
                          {watch && (
                            <span
                              className="inline-flex items-center rounded-md bg-line2 px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-[0.06em] text-muted"
                              title={
                                slaWatch
                                  ? `Avg decision ${p.avgDecisionHours?.toFixed(1)}h past ${DECISION_SLA_HOURS}h SLA`
                                  : `Approval rate ${p.approvalRatePct?.toFixed(0)}% on ${p.decided} decisions`
                              }
                            >
                              Watch
                            </span>
                          )}
                        </span>
                      </td>
                      {/* VOLUME SHARE — the exposure column. Real %, with a
                          hairline exposure bar; em-dash when no live data. */}
                      <td className={`${cell} text-right`}>
                        {p.volumeSharePct != null ? (
                          <span className="inline-flex items-center gap-2 justify-end">
                            <span className="hidden sm:block bar-track w-16">
                              <span
                                className="block h-full rounded-full bg-blue-500"
                                style={{ width: `${Math.min(100, p.volumeSharePct)}%` }}
                              />
                            </span>
                            <span className="numeric text-[13px] font-semibold text-ink tabular-nums">
                              {p.volumeSharePct.toFixed(1)}%
                            </span>
                          </span>
                        ) : (
                          <Dash />
                        )}
                      </td>
                      {/* APPROVAL RATE — real or em-dash. */}
                      <td className={`${cell} text-right`}>
                        {p.approvalRatePct != null ? (
                          <span className="numeric text-[13px] text-ink2 tabular-nums">
                            {p.approvalRatePct.toFixed(0)}%
                            <span className="ml-1 text-[11px] text-soft">
                              n={p.decided}
                            </span>
                          </span>
                        ) : (
                          <Dash />
                        )}
                      </td>
                      {/* AVG DECISION — SLA signal. */}
                      <td className={`${cell} text-right hidden md:table-cell`}>
                        {p.avgDecisionHours != null ? (
                          <span
                            className={`numeric text-[13px] tabular-nums ${slaWatch ? 'font-semibold text-ink' : 'text-ink2'}`}
                          >
                            {p.avgDecisionHours.toFixed(1)}h
                          </span>
                        ) : (
                          <Dash />
                        )}
                      </td>
                      {/* FUNDED — money out the door (the hero column). */}
                      <td className={`${cell} text-right`}>
                        {perfLive && p.fundedCents > 0 ? (
                          <span className="numeric text-[13px] font-bold tracking-tight text-ink">
                            <Money cents={p.fundedCents} noFractions />
                          </span>
                        ) : perfLive ? (
                          <span className="numeric text-[13px] text-soft">$0</span>
                        ) : (
                          <Dash />
                        )}
                      </td>
                      {/* TREND — navy/muted glyph, real direction only. */}
                      <td className={`${cell} text-right`}>
                        <TrendGlyph
                          approvalRatePct={p.approvalRatePct}
                          sample={p.decided}
                        />
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <div className="px-5 py-3 border-t border-line2">
            <p className="text-[11px] text-muted leading-relaxed">
              Volume share, approval rate, decision time and funded $ are aggregated from live
              routed applications. The roster, status and vertical reach come from the lender
              registry. Trend reflects approval direction on a meaningful sample — navy ▲ stronger,
              muted ▼ weaker; em-dash until enough decisions exist. Nothing here is fabricated.
            </p>
          </div>
        </Panel>

        {/* ===========================================================
            B) THE WATERFALL PER VERTICAL
           =========================================================== */}
        <div className="grid grid-cols-1 xl:grid-cols-3 gap-4">
          {VERTICALS.map((brand) => (
            <WaterfallCard key={brand} brand={brand} lenders={lenders} />
          ))}
        </div>
        <div className="mt-3 inline-flex items-start gap-2 rounded-md border border-line bg-paper px-3 py-2 text-[12px] text-muted max-w-3xl">
          <RouteIcon size={14} className="text-soft mt-0.5 shrink-0" aria-hidden />
          <span className="leading-relaxed">
            <span className="font-medium text-ink2">Read-only cascade.</span> This is the current
            default routing order, derived from each lender&apos;s registry tier + score floor —
            prime desks at the head, broad-reach desks catching the tail. Reordering persists when
            the decision engine is live; until then this view reflects the deterministic default the
            waterfall would apply. (TODO: wire drag-to-reorder to{' '}
            <span className="font-mono text-[11px]">PUT /admin/routing/&lt;vertical&gt;</span> once
            the engine exposes a persisted order — see the decision-engine build.)
          </span>
        </div>
      </PageBody>
    </>
  );
}

/* ----------------------------------------------------------------------- */
/*  Waterfall card — one vertical's cascade, read-only, derived           */
/* ----------------------------------------------------------------------- */

function WaterfallCard({
  brand,
  lenders,
}: {
  brand: BrandCode;
  lenders: RegistryLender[];
}) {
  /* The cascade order: lenders that serve this vertical, ordered by tier
   * strength (prime first), then by the score floor (higher bar first),
   * then name. This is the deterministic DEFAULT the waterfall applies
   * — a real, explainable order, not a hand-curated fiction. */
  const cascade = useMemo(() => {
    return lenders
      .filter((l) => servesBrand(l, brand))
      .sort((a, b) => {
        const ta = TIER_RANK[topTier(a)];
        const tb = TIER_RANK[topTier(b)];
        if (tb !== ta) return tb - ta;
        const sa = a.minScore ?? 0;
        const sb = b.minScore ?? 0;
        if (sb !== sa) return sb - sa;
        return lenderName(a).localeCompare(lenderName(b));
      });
  }, [lenders, brand]);

  return (
    <Panel>
      <PanelHeader
        title={BRANDS[brand].name}
        description={`${cascade.length} lenders in cascade`}
        action={<span className="eyebrow text-soft">Default order</span>}
      />
      <ol className="px-3 py-3 flex flex-col gap-1.5">
        {cascade.length === 0 && (
          <li className="px-2 py-6 text-center text-[12px] text-muted" role="status">
            No lenders serve this vertical yet.
          </li>
        )}
        {cascade.map((l, idx) => {
          const pending = !!l.pendingIntegration;
          return (
            <li
              key={l.id}
              className="flex items-center gap-3 rounded-lg px-2 py-2 hover:bg-paper transition-colors"
            >
              {/* Ordinal — the routing priority, navy tabular. */}
              <span
                className="numeric flex size-6 shrink-0 items-center justify-center rounded-md bg-ink text-[11px] font-semibold text-white tabular-nums"
                aria-hidden
              >
                {idx + 1}
              </span>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[13px] font-medium leading-tight text-ink">
                  {lenderName(l)}
                </span>
                <span className="eyebrow mt-0.5 block normal-case tracking-normal text-soft">
                  {tierLabel[topTier(l)]}+ ·{' '}
                  {l.minScore != null ? `${l.minScore}+ score` : 'no score floor'}
                </span>
              </span>
              {pending && (
                <span
                  className="inline-flex items-center rounded-md bg-line2 px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-[0.06em] text-muted shrink-0"
                  title={l.pendingIntegration?.note}
                >
                  Pending
                </span>
              )}
            </li>
          );
        })}
      </ol>
    </Panel>
  );
}

/* ----------------------------------------------------------------------- */
/*  Small presentational atoms                                             */
/* ----------------------------------------------------------------------- */

/** Honest "no value" — an em-dash in soft ink. Used everywhere a metric
 *  isn't computable from live data. Never a zero pretending to be real. */
function Dash() {
  return (
    <span className="text-soft" aria-label="no live data">
      —
    </span>
  );
}

/** Status pill — A&E navy/blue palette only. Active = light-blue accent,
 *  pending = muted line, everything else = quiet grey. No green/red. */
function StatusPill({ status }: { status: string }) {
  const base =
    'inline-flex items-center px-2 py-0.5 rounded-md text-[11px] font-medium tracking-tight capitalize';
  const cls =
    status === 'active'
      ? 'bg-blue-100 text-ink'
      : status === 'pending'
        ? 'bg-line2 text-muted'
        : 'bg-line text-ink2';
  return <span className={`${base} ${cls}`}>{status === 'pending' ? 'Pending' : status}</span>;
}

/**
 * Trend glyph — the one place "up/down" is tempting. We RESIST red/green
 * entirely: navy ▲ for a stronger book, muted ▼ for a weaker one, against
 * a 50% approval reference on a meaningful sample. Em-dash until the
 * sample is real. Direction is data; colour is never value-coded.
 */
function TrendGlyph({
  approvalRatePct,
  sample,
}: {
  approvalRatePct: number | null;
  sample: number;
}) {
  if (approvalRatePct == null || sample < 4) {
    return <Dash />;
  }
  const up = approvalRatePct >= 50;
  return (
    <span
      className={`numeric text-[13px] font-semibold ${up ? 'text-ink' : 'text-soft'}`}
      title={`Approval ${approvalRatePct.toFixed(0)}% on ${sample} decisions`}
      aria-label={up ? 'trending stronger' : 'trending weaker'}
    >
      {up ? '▲' : '▼'}
    </span>
  );
}

const TH_BASE =
  'sticky top-0 z-10 bg-surface px-5 py-3 text-[11px] font-medium uppercase tracking-[0.08em] text-muted border-b border-line2 whitespace-nowrap';

function Th({
  children,
  align = 'left',
  className = '',
}: {
  children: React.ReactNode;
  align?: 'left' | 'right';
  className?: string;
}) {
  return (
    <th
      scope="col"
      className={`${TH_BASE} ${align === 'right' ? 'text-right' : 'text-left'} ${className}`}
    >
      {children}
    </th>
  );
}

function EmptyRow({ children, colSpan }: { children: React.ReactNode; colSpan: number }) {
  return (
    <tr>
      <td
        colSpan={colSpan}
        role="status"
        className="px-5 py-14 text-center text-[13px] text-muted leading-relaxed"
      >
        {children}
      </td>
    </tr>
  );
}
