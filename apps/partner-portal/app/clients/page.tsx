'use client';
import { Suspense, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { PageHeader, PageBody, Money, ArrowRightIcon, SearchIcon, XIcon } from '@eazepay/ui/web';
import { Panel, PanelHeader, KpiTile } from '../../components/ae-panel';
import { FilterDropdown, type FilterOption } from '../_components/FilterDropdown';
import {
  allClientSummaries,
  bandByKey,
  FICO_BANDS,
  PRODUCT_BRAND,
  STATUS_LABEL,
  type FicoBandKey,
} from '../../lib/client-data';
import type { ApplicationRow } from '../../lib/master-data';

/**
 * /clients — Client Data.
 *
 * Brodie's vision: every person who fills in an intake form gets pinged
 * against the Highsale API, which returns a JSON of 100+ data points
 * (income · available credit · DTI · score · lines · delinquency · …).
 * This is "pages and pages of individual clients across all verticals" —
 * one row per CLIENT, derived from the master applications[] (each
 * application = a person who applied). Click a client → full profile.
 *
 * Honest framing (the ONE sanctioned mock): the deep fields are
 * deterministic-sample until the Highsale integration is wired — see the
 * banner + lib/client-data.ts. The REAL fields (name, email, FICO,
 * amount, status, vertical, date) are the actual application data.
 *
 * The FICO-band filter reads ?band= from the URL so the Command-Center
 * Credit Insights donut can deep-link a cohort straight into this list.
 */

/* A status badge in A&E palette — navy/blue only, never green/red.
 * Terminal/actionable states earn a fill; in-flight steps read as text. */
const STATUS_BADGE: Partial<Record<ApplicationRow['status'], string>> = {
  funded: 'bg-blue-100 text-ink',
  approved: 'bg-line2 text-ink',
  declined: 'bg-ink text-white',
};

const PAGE_SIZE = 25;

/* Period filter — Today / Week / Month / Quarter / All. Windows are anchored
 * to the latest record date (see periodStart) so each shows a real slice. */
type PeriodKey = 'today' | 'week' | 'month' | 'quarter' | 'all';
const PERIOD_DAYS: Record<PeriodKey, number | null> = {
  today: 1,
  week: 7,
  month: 30,
  quarter: 90,
  all: null,
};
const PERIOD_OPTIONS: { key: PeriodKey; label: string }[] = [
  { key: 'today', label: 'Today' },
  { key: 'week', label: 'Week' },
  { key: 'month', label: 'Month' },
  { key: 'quarter', label: 'Quarter' },
  { key: 'all', label: 'All' },
];

/* Vertical filter options — derived from the brand map, with an "all" head. */
const VERTICAL_OPTIONS: FilterOption[] = [
  { value: '', label: 'All verticals' },
  ...Object.values(PRODUCT_BRAND).map((v) => ({ value: v, label: v })),
];

/* Credit-band filter options — value is the band key written to ?band=. */
const BAND_OPTIONS: FilterOption[] = [
  { value: '', label: 'All credit bands' },
  ...FICO_BANDS.map((b) => ({
    value: b.key,
    label: `${b.label} (${b.min}${b.max >= 850 ? '+' : `–${b.max}`})`,
  })),
];

function ClientsInner() {
  const router = useRouter();
  const searchParams = useSearchParams();

  const allRows = useMemo(() => allClientSummaries(), []);

  const [search, setSearch] = useState('');
  const [vertical, setVertical] = useState<string>('');
  const [period, setPeriod] = useState<PeriodKey>('all');
  const [page, setPage] = useState(1);

  /* Period windows anchor to the LATEST record date in the data (not the
   * wall clock), so Today/Week/Month/Quarter each surface a real slice of
   * the demo book instead of an empty window. YYYY-MM-DD sorts lexically. */
  const periodStart = useMemo(() => {
    const days = PERIOD_DAYS[period];
    if (days === null) return null; // 'all'
    const anchor = allRows.reduce((mx, c) => (c.date > mx ? c.date : mx), '');
    if (!anchor) return null;
    const d = new Date(`${anchor}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() - (days - 1));
    return d.toISOString().slice(0, 10);
  }, [allRows, period]);

  /* The active FICO band is URL-driven (deep-linkable from the donut).
   * We read it from ?band= and let a "clear" chip strip it back out. */
  const bandKey = searchParams.get('band') as FicoBandKey | null;
  const activeBand = bandByKey(bandKey);

  /* Band lives in ?band= so it stays deep-linkable/shareable and mirrors
   * the Credit Insights donut's contract. Empty value strips it. */
  function setBand(key: string) {
    const params = new URLSearchParams(searchParams.toString());
    if (key) params.set('band', key);
    else params.delete('band');
    const qs = params.toString();
    router.replace(qs ? `/clients?${qs}` : '/clients', { scroll: false });
  }

  function clearBand() {
    setBand('');
  }

  function clearFilters() {
    setSearch('');
    setVertical('');
    setPeriod('all');
    clearBand();
  }

  /* Filter: search (name/email) + vertical + URL band cohort. */
  const filtered = useMemo(() => {
    return allRows.filter((c) => {
      if (search) {
        const q = search.toLowerCase();
        if (!c.name.toLowerCase().includes(q) && !c.email.toLowerCase().includes(q)) return false;
      }
      if (vertical && c.vertical !== vertical) return false;
      if (activeBand && (c.fico < activeBand.min || c.fico > activeBand.max)) return false;
      if (periodStart && c.date < periodStart) return false;
      return true;
    });
  }, [allRows, search, vertical, activeBand, periodStart]);

  /* Any filter change snaps back to page 1 so we never land on a slice
   * that no longer exists after narrowing. */
  useEffect(() => {
    setPage(1);
  }, [search, vertical, bandKey, period]);

  /* KPI strip — all derived over the FULL roster (not the filtered view),
   * so the headline cohort stats stay stable while filtering the table. */
  const stats = useMemo(() => {
    const n = allRows.length;
    const avgFico = n ? Math.round(allRows.reduce((s, c) => s + c.fico, 0) / n) : 0;
    const avgIncomeCents = n
      ? Math.round(allRows.reduce((s, c) => s + c.annualIncomeCents, 0) / n)
      : 0;
    const delinqPct = n
      ? Math.round((allRows.filter((c) => c.hasDelinquency).length / n) * 100)
      : 0;
    return { total: n, avgFico, avgIncomeCents, delinqPct };
  }, [allRows]);

  /* Pagination over the filtered set. */
  const pageCount = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const safePage = Math.min(page, pageCount);
  const pageStart = (safePage - 1) * PAGE_SIZE;
  const paged = filtered.slice(pageStart, pageStart + PAGE_SIZE);
  const rangeFrom = filtered.length === 0 ? 0 : pageStart + 1;
  const rangeTo = Math.min(pageStart + PAGE_SIZE, filtered.length);

  const anyFilter = Boolean(search || vertical || activeBand || period !== 'all');

  return (
    <>
      <PageHeader
        breadcrumbs={[{ label: 'Master' }, { label: 'Client Data' }]}
        title="Client Data"
      />
      <PageBody>
        {/* One-line provenance tag — deep credit fields are sample until the
            Highsale integration is wired. No banner, no paragraph. */}
        <p className="mb-4 text-[11px] text-soft">Deep credit fields are sample · Highsale pending</p>

        {/* KPI strip — derived from the roster. */}
        <div className="grid grid-cols-2 md:grid-cols-4 gap-3 mb-5">
          <KpiTile label="Total clients" value={String(stats.total)} />
          <KpiTile
            label="Avg credit score"
            value={<span className="numeric">{stats.avgFico}</span>}
            hint="real"
          />
          <KpiTile
            label="Avg annual income"
            value={<Money cents={stats.avgIncomeCents} compact />}
            hint="sample"
          />
          <KpiTile label="With delinquency" value={`${stats.delinqPct}%`} hint="sample" />
        </div>

        {/* Quiet command bar — search + vertical. The band cohort lives in
            the URL and surfaces as a clearable chip below. */}
        <div
          className="flex flex-wrap items-stretch gap-2 mb-3"
          role="search"
          aria-label="Filter clients"
        >
          <label className="flex items-center gap-2 rounded-lg border border-line bg-surface px-3 h-10 flex-1 min-w-[220px] sm:min-w-[260px] max-w-md focus-within:border-soft focus-within:ring-2 focus-within:ring-border-focus/30">
            <SearchIcon size={14} className="text-soft" aria-hidden />
            <span className="sr-only">Search clients</span>
            <input
              placeholder="Search by client name or email…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              aria-label="Search clients by name or email"
              className="flex-1 bg-transparent outline-none text-[13px] text-ink placeholder:text-soft"
            />
            {search && (
              <button
                type="button"
                onClick={() => setSearch('')}
                aria-label="Clear search"
                className="inline-flex items-center justify-center h-7 w-7 -mr-1.5 rounded text-soft hover:text-ink hover:bg-paper focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-border-focus"
              >
                <XIcon size={12} />
              </button>
            )}
          </label>
          {/* Period — Today / Week / Month / Quarter / All. Windows anchor to
              the latest record so each shows a real slice (Brodie: every data
              page needs a daily/weekly/monthly/quarterly view). */}
          <div
            role="tablist"
            aria-label="Period"
            className="inline-flex shrink-0 items-center gap-0.5 rounded-lg border border-line bg-surface p-0.5"
          >
            {PERIOD_OPTIONS.map((p) => {
              const active = p.key === period;
              return (
                <button
                  key={p.key}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => setPeriod(p.key)}
                  className={`rounded-md px-2.5 h-8 text-[12px] font-medium transition-colors ${
                    active ? 'bg-ink text-white' : 'text-muted hover:bg-paper hover:text-ink'
                  }`}
                >
                  {p.label}
                </button>
              );
            })}
          </div>
          <FilterDropdown
            label="Filter by vertical"
            options={VERTICAL_OPTIONS}
            value={vertical}
            onChange={setVertical}
            className="flex-1 sm:flex-none"
            minWidthClassName="min-w-[140px]"
          />
          {/* Band cohort selector — writes ?band= so it stays deep-linkable
              and shareable. Mirrors the donut's deep-link contract. */}
          <FilterDropdown
            label="Filter by credit band"
            options={BAND_OPTIONS}
            value={activeBand?.key ?? ''}
            onChange={setBand}
            className="flex-1 sm:flex-none"
            minWidthClassName="min-w-[150px]"
          />
        </div>

        {/* Active band chip — clear, deep-linked, with a clear affordance. */}
        {activeBand && (
          <div className="mb-3 flex items-center gap-2">
            <span className="inline-flex items-center gap-1.5 rounded-md bg-ink px-2.5 py-1 text-[12px] font-medium text-white">
              Band · {activeBand.label}
              <span className="numeric text-[11px] text-white/60">
                {activeBand.min}
                {activeBand.max >= 850 ? '+' : `–${activeBand.max}`}
              </span>
              <button
                type="button"
                onClick={clearBand}
                aria-label={`Clear ${activeBand.label} band filter`}
                className="-mr-1 inline-flex h-5 w-5 items-center justify-center rounded text-white/70 hover:bg-white/15 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/60"
              >
                <XIcon size={11} />
              </button>
            </span>
            <span className="text-[11px] text-soft">deep-linked from Credit Insights</span>
          </div>
        )}

        <p className="text-[12px] text-muted mb-4" role="status" aria-live="polite">
          {filtered.length} client{filtered.length === 1 ? '' : 's'} match
          {anyFilter && (
            <button
              type="button"
              onClick={clearFilters}
              className="ml-2 text-blue-500 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-border-focus rounded"
            >
              Clear filters
            </button>
          )}
        </p>

        {/* Dense A&E enterprise table — one row per client. */}
        <Panel>
          <PanelHeader
            title={activeBand ? `All clients · ${activeBand.label} cohort` : 'All clients'}
            action={<span className="numeric text-[11px] text-soft">{filtered.length} shown</span>}
          />
          <table
            className="w-full border-separate border-spacing-0"
            aria-label={`${filtered.length} clients`}
          >
            <thead>
              <tr>
                <Th>Client</Th>
                <Th className="hidden sm:table-cell">Vertical</Th>
                <Th align="right">Credit score</Th>
                <Th align="right" className="hidden md:table-cell">
                  Annual income
                </Th>
                <Th align="right" className="hidden md:table-cell">
                  DTI
                </Th>
                <Th>Status</Th>
                <Th align="right" className="hidden lg:table-cell">
                  Date
                </Th>
                <Th align="right">
                  <span className="sr-only">Open profile</span>
                </Th>
              </tr>
            </thead>
            <tbody>
              {paged.length === 0 && (
                <tr>
                  <td
                    colSpan={8}
                    role="status"
                    className="px-5 py-14 text-center text-[13px] text-muted"
                  >
                    No clients match —{' '}
                    <button
                      type="button"
                      onClick={clearFilters}
                      className="text-blue-500 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-border-focus rounded"
                    >
                      clear filters
                    </button>
                  </td>
                </tr>
              )}
              {paged.map((c, idx) => {
                const last = idx === paged.length - 1;
                const cell = `px-5 py-3 align-middle ${last ? '' : 'border-b border-line2'}`;
                const badge = STATUS_BADGE[c.status];
                return (
                  <tr
                    key={c.id}
                    onClick={() => router.push(`/clients/${c.id}`)}
                    className="cursor-pointer hover:bg-paper transition-colors"
                  >
                    {/* CLIENT — name + email eyebrow; Link keeps keyboard nav. */}
                    <td className={cell}>
                      <Link
                        href={`/clients/${c.id}`}
                        onClick={(e) => e.stopPropagation()}
                        className="focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-border-focus rounded"
                      >
                        <span className="block max-w-[220px] truncate text-[13px] font-semibold leading-tight text-ink">
                          {c.name}
                        </span>
                      </Link>
                      <span className="eyebrow mt-0.5 block max-w-[220px] truncate normal-case tracking-normal">
                        {c.email}
                      </span>
                    </td>
                    {/* VERTICAL */}
                    <td className={`${cell} hidden sm:table-cell`}>
                      <span className="text-[12px] text-ink2">{c.vertical}</span>
                    </td>
                    {/* CREDIT SCORE — real; right, tabular, with band eyebrow. */}
                    <td className={`${cell} text-right`}>
                      <span className="numeric text-[13px] font-bold tracking-tight text-ink">
                        {c.fico}
                      </span>
                      <span className="eyebrow mt-0.5 block text-right normal-case tracking-normal">
                        {c.band.label}
                      </span>
                    </td>
                    {/* ANNUAL INCOME — sample. */}
                    <td className={`${cell} hidden text-right md:table-cell`}>
                      <span className="numeric text-[13px] text-ink2">
                        <Money cents={c.annualIncomeCents} compact />
                      </span>
                    </td>
                    {/* DTI — sample. */}
                    <td className={`${cell} hidden text-right md:table-cell`}>
                      <span className="numeric text-[13px] text-ink2">{c.dti}%</span>
                    </td>
                    {/* STATUS — badge for terminal/actionable, text otherwise. */}
                    <td className={cell}>
                      {badge ? (
                        <span
                          className={`inline-flex items-center px-2 py-0.5 rounded-md text-[11px] font-medium tracking-tight ${badge}`}
                        >
                          {STATUS_LABEL[c.status]}
                        </span>
                      ) : (
                        <span className="text-[12px] text-muted">{STATUS_LABEL[c.status]}</span>
                      )}
                    </td>
                    {/* DATE */}
                    <td className={`${cell} hidden text-right lg:table-cell`}>
                      <span className="numeric text-[12px] text-muted">{c.date}</span>
                    </td>
                    <td className={`${cell} text-right`}>
                      <ArrowRightIcon size={14} className="text-soft" aria-hidden />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>

          {/* Footer — real pagination + total count. */}
          <div className="flex flex-wrap items-center justify-between gap-2 px-5 py-3 border-t border-line2">
            <p className="text-[12px] text-muted" role="status" aria-live="polite">
              Showing{' '}
              <span className="numeric text-ink2">
                {rangeFrom}–{rangeTo}
              </span>{' '}
              of <span className="numeric text-ink2">{filtered.length}</span> client
              {filtered.length === 1 ? '' : 's'}
            </p>
            <div className="flex items-center gap-2">
              <span className="text-[11px] text-soft numeric" aria-hidden>
                Page {safePage} / {pageCount}
              </span>
              <button
                type="button"
                onClick={() => setPage((pg) => Math.max(1, pg - 1))}
                disabled={safePage <= 1}
                className="inline-flex items-center h-8 rounded-md border border-line bg-surface px-3 text-[12px] font-medium text-ink2 hover:bg-paper hover:text-ink disabled:opacity-40 disabled:pointer-events-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-border-focus"
              >
                Prev
              </button>
              <button
                type="button"
                onClick={() => setPage((pg) => Math.min(pageCount, pg + 1))}
                disabled={safePage >= pageCount}
                className="inline-flex items-center h-8 rounded-md border border-line bg-surface px-3 text-[12px] font-medium text-ink2 hover:bg-paper hover:text-ink disabled:opacity-40 disabled:pointer-events-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-border-focus"
              >
                Next
              </button>
            </div>
          </div>
        </Panel>
      </PageBody>
    </>
  );
}

/* ----------------------------------------------------------------------- */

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

/* useSearchParams requires a Suspense boundary in the App Router. */
export default function ClientsPage() {
  return (
    <Suspense fallback={null}>
      <ClientsInner />
    </Suspense>
  );
}
