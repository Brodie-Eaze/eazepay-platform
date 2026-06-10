'use client';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import {
  PageHeader,
  PageBody,
  Money,
  ArrowRightIcon,
  ClockIcon,
} from '@eazepay/ui/web';
import { Panel, PanelHeader, KpiTile } from '../../components/ae-panel';
import {
  fetchAdminApplicationsPage,
  fetchAdminStatusCounts,
  type ApiApplicationRow,
  type ApplicationStatusCounts,
} from '../../lib/applications-client';
import { ageLabel, isAging, STUCK_SLA_HOURS } from '../../lib/age';
import { findPartner } from '../../lib/master-data';
import type { SubmittedAppBrand } from '../../lib/submitted-applications';

/**
 * /queue — the live application work surface. The home screen of a real
 * lending back office (THE-EDGE: "the work queue is the home"; the
 * BLUEPRINT's missing-must-have #1). NOT a partner directory — a queue
 * of APPLICATIONS, the thing ops stares at all day, one row per app.
 *
 * Data is server-driven and honest:
 *   • Rows come from GET /api/admin/applications (cursor paginated,
 *     operator-gated). Page-at-a-time — we never render-everything.
 *   • KPIs come from ?aggregate=status (real COUNT-by-status).
 *   • When DATABASE_URL is unconfigured (dev) or there's no operator
 *     session, the endpoint returns 503/403 → we show an honest empty
 *     state, NEVER fabricated rows. The queue is the operator's source
 *     of truth; a synthesised work surface would be a lie they act on.
 *
 * State + motion, not decorative bubbles (Brodie's explicit principle):
 *   • Status renders as the actual lifecycle state in muted ink — a
 *     step name carries no badge.
 *   • A discrete BADGE is reserved for terminal/actionable states
 *     (Approved · Funded · Declined · Needs you) and an AGING flag when
 *     an open application has sat past the SLA window — the badge
 *     carries meaning (act / done), never just names a step.
 *   • AGE is a first-class column — "2h", "3d" — and aging rows flag.
 */

/* The five lifecycle states the admin endpoint returns. */
type AppStatus = ApiApplicationRow['status'];

/* Work-surface filters — a quiet command bar, not decorative chips.
 * Each maps to a predicate over the loaded page so counts are honest
 * against what's actually on the desk right now. "Stuck" is the SLA
 * test from lib/age (open + older than the window). */
type WorkFilter = 'all' | 'needs_review' | 'stuck' | 'declined' | 'funded';

const WORK_FILTERS: Array<{ key: WorkFilter; label: string; hint: string }> = [
  { key: 'all', label: 'All', hint: 'every application on the desk' },
  { key: 'needs_review', label: 'Needs review', hint: 'submitted or in review' },
  { key: 'stuck', label: 'Stuck', hint: `open · aging past ${STUCK_SLA_HOURS}h` },
  { key: 'declined', label: 'Declined', hint: 'adverse action owed' },
  { key: 'funded', label: 'Funded', hint: 'money out the door' },
];

/* Vertical filter — driven by the brands the admin endpoint accepts,
 * not a hand-maintained list. Mirrors the BrandEnum in the route. */
const VERTICALS: Array<{ key: SubmittedAppBrand | ''; label: string }> = [
  { key: '', label: 'All verticals' },
  { key: 'medpay', label: 'MedPay' },
  { key: 'tradepay', label: 'TradePay' },
  { key: 'coachpay', label: 'CoachPay' },
];

const BRAND_LABEL: Record<SubmittedAppBrand, string> = {
  medpay: 'MedPay',
  tradepay: 'TradePay',
  coachpay: 'CoachPay',
};

const STATUS_LABEL: Record<AppStatus, string> = {
  submitted: 'Submitted',
  in_review: 'In review',
  approved: 'Approved',
  funded: 'Funded',
  declined: 'Declined',
};

/* Which states earn a discrete badge — terminal or actionable. The
 * in-flight steps (submitted / in_review) render as plain state text;
 * only the states an operator must ACT on or that are DONE get the pill,
 * and the pill's tone says which. A&E palette only: navy/blue fills, no
 * green/red value semantics. */
const BADGE_STATES: AppStatus[] = ['approved', 'funded', 'declined'];
const STATUS_BADGE_CLASS: Record<'approved' | 'funded' | 'declined', string> = {
  // Funded = the win — light-blue accent (the only accent fill).
  funded: 'bg-blue-100 text-ink',
  // Approved = actionable, awaiting funding — navy outline weight.
  approved: 'bg-line2 text-ink',
  // Declined = adverse-action owed — solid ink, the heaviest weight.
  declined: 'bg-ink text-white',
};

const PILL_BASE =
  'inline-flex items-center px-2 py-0.5 rounded-md text-[11px] font-medium tracking-tight whitespace-nowrap';

export default function QueuePage() {
  const router = useRouter();

  /* The current page of applications + cursor stack for prev/next.
   * cursorStack holds the cursor that LOADED each page so "Prev" can
   * pop back; nextCursor is the forward cursor the API handed us. */
  const [rows, setRows] = useState<ApiApplicationRow[]>([]);
  const [source, setSource] = useState<'api' | 'unavailable' | 'loading'>('loading');
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [cursorStack, setCursorStack] = useState<Array<string | null>>([null]);
  const [vertical, setVertical] = useState<SubmittedAppBrand | ''>('');
  const [filter, setFilter] = useState<WorkFilter>('all');
  const PAGE_SIZE = 50;

  /* Real aggregate KPIs — COUNT-by-status over the whole book (optionally
   * narrowed to the active vertical). Honest zeros + "no live data" when
   * the DB / operator session aren't present. */
  const [counts, setCounts] = useState<ApplicationStatusCounts | null>(null);
  const [countsSource, setCountsSource] = useState<'api' | 'unavailable'>('unavailable');

  /* A single ticking "now" so age labels stay live without re-fetching. */
  const [now, setNow] = useState<number>(() => Date.now());
  useEffect(() => {
    const i = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(i);
  }, []);

  /* Load one page. `cursor` is the forward cursor for the page we want;
   * null = first page. We reset the cursor stack whenever the vertical
   * filter changes (different result set). The work-surface filter is
   * applied client-side over the loaded page (see `visible`) so flipping
   * it never costs a round-trip. */
  const loadPage = useCallback(
    async (cursor: string | null, brand: SubmittedAppBrand | '') => {
      setSource('loading');
      const page = await fetchAdminApplicationsPage({
        brand: brand || undefined,
        cursor,
        limit: PAGE_SIZE,
      });
      setRows(page.items);
      setNextCursor(page.nextCursor);
      setSource(page.source);
    },
    [],
  );

  useEffect(() => {
    void loadPage(null, vertical);
    setCursorStack([null]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [vertical]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const { source: s, counts: c } = await fetchAdminStatusCounts({
        brand: vertical || undefined,
      });
      if (cancelled) return;
      setCounts(c);
      setCountsSource(s);
    })();
    return () => {
      cancelled = true;
    };
  }, [vertical]);

  const kpisLive = countsSource === 'api';

  /* Predicate per work-filter — applied over the loaded page. */
  const matchesFilter = useCallback(
    (r: ApiApplicationRow): boolean => {
      switch (filter) {
        case 'needs_review':
          return r.status === 'submitted' || r.status === 'in_review';
        case 'stuck':
          return isAging(r.status, r.createdAt, now);
        case 'declined':
          return r.status === 'declined';
        case 'funded':
          return r.status === 'funded';
        case 'all':
        default:
          return true;
      }
    },
    [filter, now],
  );

  const visible = useMemo(() => rows.filter(matchesFilter), [rows, matchesFilter]);

  /* Inline counts for each filter chip — honest against the loaded page
   * (not the whole book; the chip count reflects what's on this screen).
   * "Stuck" reads the same isAging test the column flag uses. */
  const filterCounts = useMemo(() => {
    const c: Record<WorkFilter, number> = {
      all: rows.length,
      needs_review: 0,
      stuck: 0,
      declined: 0,
      funded: 0,
    };
    for (const r of rows) {
      if (r.status === 'submitted' || r.status === 'in_review') c.needs_review += 1;
      if (isAging(r.status, r.createdAt, now)) c.stuck += 1;
      if (r.status === 'declined') c.declined += 1;
      if (r.status === 'funded') c.funded += 1;
    }
    return c;
  }, [rows, now]);

  function goNext() {
    if (!nextCursor) return;
    setCursorStack((s) => [...s, nextCursor]);
    void loadPage(nextCursor, vertical);
  }
  function goPrev() {
    if (cursorStack.length <= 1) return;
    const stack = cursorStack.slice(0, -1);
    const prevCursor = stack[stack.length - 1] ?? null;
    setCursorStack(stack);
    void loadPage(prevCursor, vertical);
  }

  const pageIndex = cursorStack.length; // 1-based page number

  return (
    <>
      <PageHeader
        breadcrumbs={[{ label: 'Master' }, { label: 'Queue' }]}
        title="Application Queue"
      />
      <PageBody>
        {/* KPI strip — real aggregate counts, money + time framing.
            Honest "no live data" banner + zeros when the DB / operator
            session aren't present. */}
        {!kpisLive && (
          <div
            className="mb-3 inline-flex items-center gap-2 rounded-md border border-line bg-paper px-3 py-1.5 text-[12px] text-muted"
            role="status"
          >
            <ClockIcon size={13} className="text-soft" aria-hidden />
            No live data — connect the application database to populate the queue.
          </div>
        )}
        <div className="grid grid-cols-2 md:grid-cols-4 gap-3 mb-5">
          <KpiTile
            label="In queue"
            value={String((counts?.submitted ?? 0) + (counts?.in_review ?? 0))}
            hint="awaiting a decision"
          />
          <KpiTile label="In review" value={String(counts?.in_review ?? 0)} hint="on the desk now" />
          <KpiTile label="Funded" value={String(counts?.funded ?? 0)} hint="money out the door" />
          <KpiTile
            label="Declined"
            value={String(counts?.declined ?? 0)}
            hint="adverse action owed"
          />
        </div>

        {/* Quiet command bar — work-surface filters with inline counts +
            a vertical selector. Not decorative: each filter is a real
            predicate over the desk. */}
        <div className="flex flex-wrap items-center gap-2 mb-4">
          <div
            className="flex flex-wrap items-center gap-1"
            role="group"
            aria-label="Filter applications by work state"
          >
            {WORK_FILTERS.map((f) => {
              const active = filter === f.key;
              return (
                <button
                  key={f.key}
                  type="button"
                  onClick={() => setFilter(f.key)}
                  aria-pressed={active}
                  title={f.hint}
                  className={`inline-flex items-center gap-1.5 h-8 rounded-md px-3 text-[12px] font-medium tracking-tight transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-border-focus ${
                    active
                      ? 'bg-ink text-white'
                      : 'border border-line bg-surface text-ink2 hover:bg-paper hover:text-ink'
                  }`}
                >
                  {f.label}
                  <span
                    className={`numeric text-[11px] ${active ? 'text-white/70' : 'text-soft'}`}
                  >
                    {filterCounts[f.key]}
                  </span>
                </button>
              );
            })}
          </div>
          <div className="ml-auto">
            <label className="sr-only" htmlFor="queue-vertical">
              Filter by vertical
            </label>
            <select
              id="queue-vertical"
              value={vertical}
              onChange={(e) => setVertical(e.target.value as SubmittedAppBrand | '')}
              aria-label="Filter by vertical"
              className="h-8 rounded-md border border-line bg-surface px-3 text-[12px] text-ink outline-none focus-visible:ring-2 focus-visible:ring-border-focus focus-visible:border-soft"
            >
              {VERTICALS.map((v) => (
                <option key={v.key || 'all'} value={v.key}>
                  {v.label}
                </option>
              ))}
            </select>
          </div>
        </div>

        {/* The queue — dense A&E table, one row per application. Money is
            the hero (right-aligned, tabular, bold). Age is first-class. */}
        <Panel>
          <PanelHeader
            title="Live applications"
            description={
              source === 'loading'
                ? 'Loading…'
                : source === 'unavailable'
                  ? 'No live data'
                  : `${visible.length} on this page${filter === 'all' ? '' : ` · ${WORK_FILTERS.find((f) => f.key === filter)?.label.toLowerCase()}`}`
            }
            action={
              <span className="numeric text-[11px] text-soft">page {pageIndex}</span>
            }
          />
          <table
            className="w-full border-separate border-spacing-0"
            aria-label="Live application queue"
          >
            <thead>
              <tr>
                <Th>Applicant</Th>
                <Th>Vertical</Th>
                <Th className="hidden md:table-cell">Merchant</Th>
                <Th align="right">Amount</Th>
                <Th className="hidden lg:table-cell">Lender</Th>
                <Th>Status</Th>
                <Th align="right">Age</Th>
                <Th align="right">
                  <span className="sr-only">Open case</span>
                </Th>
              </tr>
            </thead>
            <tbody>
              {/* Honest empty / loading / no-data states — never blank,
                  never fabricated rows. */}
              {source === 'loading' && rows.length === 0 && (
                <EmptyRow>Loading applications…</EmptyRow>
              )}
              {source === 'unavailable' && (
                <EmptyRow>
                  No live applications — connect the database and sign in as an operator to populate
                  the queue. Nothing is fabricated here.
                </EmptyRow>
              )}
              {source === 'api' && rows.length === 0 && (
                <EmptyRow>No applications yet. New submissions land here in real time.</EmptyRow>
              )}
              {source === 'api' && rows.length > 0 && visible.length === 0 && (
                <EmptyRow>
                  Nothing matches “{WORK_FILTERS.find((f) => f.key === filter)?.label}” on this page.
                </EmptyRow>
              )}

              {visible.map((r, idx) => {
                const aging = isAging(r.status, r.createdAt, now);
                const partner = findPartner(r.partnerId);
                const merchant = partner?.legalName ?? r.partnerId;
                const last = idx === visible.length - 1;
                const cell = `px-5 py-3 align-middle ${last ? '' : 'border-b border-line2'}`;
                return (
                  <tr
                    key={r.id}
                    onClick={() => router.push(`/queue/${r.id}`)}
                    className="cursor-pointer hover:bg-paper transition-colors"
                  >
                    {/* APPLICANT — masked name + email eyebrow. */}
                    <td className={cell}>
                      <span className="block max-w-[200px] truncate text-[13px] font-semibold leading-tight text-ink">
                        {r.consumer}
                      </span>
                      <span className="eyebrow mt-0.5 block max-w-[200px] truncate normal-case tracking-normal">
                        {r.consumerEmail}
                      </span>
                    </td>
                    {/* VERTICAL — brand. */}
                    <td className={cell}>
                      <span className="text-[12px] text-ink2">{BRAND_LABEL[r.brand]}</span>
                    </td>
                    {/* MERCHANT — partner legal name. */}
                    <td className={`${cell} hidden md:table-cell`}>
                      <span className="block max-w-[180px] truncate text-[12px] text-ink2">
                        {merchant}
                      </span>
                    </td>
                    {/* AMOUNT — the hero. Right, tabular, bold ink. */}
                    <td className={`${cell} text-right`}>
                      <span className="numeric text-[13px] font-bold tracking-tight text-ink">
                        <Money cents={r.amountCents} noFractions />
                      </span>
                    </td>
                    {/* LENDER — null until routed. */}
                    <td className={`${cell} hidden lg:table-cell`}>
                      <span className="text-[12px] text-muted">
                        {r.selectedLender ?? <span className="text-soft">Unrouted</span>}
                      </span>
                    </td>
                    {/* STATUS — state text for in-flight steps; a discrete
                        meaning-bearing badge only for terminal/actionable. */}
                    <td className={cell}>
                      {BADGE_STATES.includes(r.status) ? (
                        <span
                          className={`${PILL_BASE} ${STATUS_BADGE_CLASS[r.status as 'approved' | 'funded' | 'declined']}`}
                        >
                          {STATUS_LABEL[r.status]}
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1.5 text-[12px] text-muted">
                          {aging && (
                            <span
                              className="size-1.5 rounded-full bg-ink"
                              aria-hidden
                              title="Aging past SLA"
                            />
                          )}
                          {STATUS_LABEL[r.status]}
                        </span>
                      )}
                    </td>
                    {/* AGE — first-class time signal; aging rows flag. */}
                    <td className={`${cell} text-right`}>
                      <span
                        className={`numeric text-[12px] ${aging ? 'font-semibold text-ink' : 'text-muted'}`}
                        title={new Date(r.createdAt).toLocaleString()}
                      >
                        {ageLabel(r.createdAt, now)}
                        {aging && (
                          <span className="ml-1 eyebrow text-ink" aria-label="aging past SLA">
                            SLA
                          </span>
                        )}
                      </span>
                    </td>
                    {/* End chevron → case view. */}
                    <td className={`${cell} text-right`}>
                      <ArrowRightIcon size={14} className="text-soft" aria-hidden />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>

          {/* Footer — server-side pagination. Built for thousands. */}
          <div className="flex flex-wrap items-center justify-between gap-2 px-5 py-3 border-t border-line2">
            <p className="text-[12px] text-muted">
              {source === 'api'
                ? `Showing ${visible.length} of ${rows.length} on page ${pageIndex}`
                : '—'}
            </p>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={goPrev}
                disabled={cursorStack.length <= 1 || source === 'loading'}
                className="inline-flex items-center h-8 rounded-md border border-line bg-surface px-3 text-[12px] font-medium text-ink2 hover:bg-paper hover:text-ink disabled:opacity-40 disabled:pointer-events-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-border-focus"
              >
                Prev
              </button>
              <button
                type="button"
                onClick={goNext}
                disabled={!nextCursor || source === 'loading'}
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
/*  Sub-components                                                          */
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

function EmptyRow({ children }: { children: React.ReactNode }) {
  return (
    <tr>
      <td
        colSpan={8}
        role="status"
        className="px-5 py-14 text-center text-[13px] text-muted leading-relaxed"
      >
        {children}
      </td>
    </tr>
  );
}
