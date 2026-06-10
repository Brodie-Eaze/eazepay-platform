'use client';
import { useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import {
  PageHeader,
  PageBody,
  Button as _Button,
  Money,
  ArrowRightIcon,
  SearchIcon,
  ExternalIcon,
  XIcon,
  CheckIcon,
  AlertIcon,
  type ButtonVariant,
  type ButtonSize,
} from '@eazepay/ui/web';
import { Modal, ErrorBanner } from '../../components/a11y';
import {
  Panel,
  PanelHeader,
  KpiTile,
  HealthBar,
  STATUS_PILL_CLASS,
} from '../../components/ae-panel';

/* Local typed re-export — the upstream Button declares its props via a
 * destructured function signature, which strict TS JSX inference doesn't
 * pick `children` up from. Wrap it in a typed FC so call sites compile. */
type ButtonProps = {
  variant?: ButtonVariant;
  size?: ButtonSize;
  type?: 'button' | 'submit' | 'reset';
  onClick?: () => void;
  disabled?: boolean;
  children?: React.ReactNode;
  className?: string;
};
const Button: React.FC<ButtonProps> = (props) => <_Button {...(props as any)} />;
import {
  partners as MASTER_PARTNERS,
  applicationsForPartner,
  type PartnerSummary,
  type Niche,
  type ProductBrand,
  type ApprovalStatus,
} from '../../lib/master-data';
import {
  computeHealthScore,
  invoiceHealthFromOverrides,
  type PartnerHealth,
} from '../../lib/partner-health';
import { readInvoiceOverrides, type InvoiceOverride } from '../../lib/invoicing';

/**
 * Control Panel — operational list of every partner on the platform,
 * rendered as a dense A&E enterprise table (Stripe-customers density in
 * A&E chrome). The business-card grid was retired: at thousands of
 * partners a grid stops making sense as an operational surface.
 *
 *  - Real master roster from lib/master-data.ts (no more 3-row stub).
 *  - Rows click through to /control-panel/[partnerId]; the kebab cell is
 *    a non-navigating zone.
 *  - Client-side column sort (partner / funded / approval / net funded /
 *    health), default net-funded desc. Sticky header + footer scaffold so
 *    server-side sort + pagination slot in when the real API lands.
 *  - Each row has a kebab popover with quick actions (Suspend, Reactivate,
 *    View applications, View payouts, Lender access).
 *  - Primary action is "Review onboarding queue" → /onboarding-pipeline:
 *    partners arrive via the onboarding pipeline + KYB, not hand-keyed here.
 *    The Add Partner modal survives as a quiet ghost action for the rare
 *    manual case (engineer wires backend later).
 *  - KPI strip at the top: total partners, active, suspended, funded volume.
 */

type LocalPartner = PartnerSummary & {
  /** Allow status to expand beyond the master tristate so we can flag suspended UI-side. */
  uiStatus: 'Approved' | 'Pending' | 'Suspended';
};

const nicheLabel: Record<Niche, string> = {
  coaching: 'Coaching',
  medical: 'Medical',
  trades: 'Trades',
  dental: 'Dental',
  consumer: 'Consumer',
};

/* Hydrate the master roster into local state shape. */
function seed(): LocalPartner[] {
  return MASTER_PARTNERS.map((p) => ({
    ...p,
    uiStatus: (p.status === 'approved'
      ? 'Approved'
      : p.status === 'pending'
        ? 'Pending'
        : 'Suspended') as LocalPartner['uiStatus'],
  }));
}

/** Decided-application approval rate — null when nothing has been decided. */
function approvalRate(partnerId: string): number | null {
  const decided = applicationsForPartner(partnerId).filter(
    (a) => a.status === 'approved' || a.status === 'funded' || a.status === 'declined',
  );
  if (decided.length === 0) return null;
  const positives = decided.filter((a) => a.status !== 'declined').length;
  return Math.round((positives / decided.length) * 100);
}

/** Display form — em-dash when the rate is undecidable. */
function approvalRateLabel(partnerId: string): string {
  const rate = approvalRate(partnerId);
  return rate === null ? '—' : `${rate}%`;
}

/* Column sort — client-side over the filtered array. When the live API
 * paginates server-side, sortKey/sortDir become query params instead. */
type SortKey = 'partner' | 'funded' | 'approval' | 'net' | 'health';
type SortDir = 'asc' | 'desc';

const SORT_LABEL: Record<SortKey, string> = {
  partner: 'partner name',
  funded: 'funded count',
  approval: 'approval rate',
  net: 'net funded',
  health: 'health score',
};

/* Client-side page size. Pagination runs over the *sorted+filtered* array,
 * so it's purely presentational here; when the live API paginates
 * server-side this becomes the `limit` query param and `page` the offset. */
const PAGE_SIZE = 10;

export default function ControlPanelPage() {
  const router = useRouter();
  const [rows, setRows] = useState<LocalPartner[]>(seed);
  const [search, setSearch] = useState('');
  const [niche, setNiche] = useState<Niche | ''>('');
  const [status, setStatus] = useState<LocalPartner['uiStatus'] | ''>('');
  const [sortKey, setSortKey] = useState<SortKey>('net');
  const [sortDir, setSortDir] = useState<SortDir>('desc');
  /* Current page (1-indexed). Resets to 1 whenever the filtered set changes
   * so the operator never lands on an empty page after narrowing a search. */
  const [page, setPage] = useState(1);
  const [openKebab, setOpenKebab] = useState<string | null>(null);
  const [showAdd, setShowAdd] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  /* Health-score inputs. Reference date is captured once per mount; invoice
   * overrides are localStorage-only, so hydrate them post-mount to keep the
   * first client render identical to the server render. */
  const [healthAsOf] = useState(() => new Date());
  const [invoiceOverrides, setInvoiceOverrides] = useState<Record<string, InvoiceOverride>>({});
  useEffect(() => {
    setInvoiceOverrides(readInvoiceOverrides());
  }, []);

  function flash(msg: string) {
    setToast(msg);
    setTimeout(() => setToast(null), 3000);
  }

  /* Filtered list — column sort is applied downstream in `sorted`. */
  const filtered = useMemo(() => {
    return rows.filter((p) => {
      if (search) {
        const q = search.toLowerCase();
        if (!p.legalName.toLowerCase().includes(q) && !p.email.toLowerCase().includes(q))
          return false;
      }
      if (niche && p.niche !== niche) return false;
      if (status && p.uiStatus !== status) return false;
      return true;
    });
  }, [rows, search, niche, status]);

  /* Any filter change snaps the view back to page 1 — paging into a slice
   * that no longer exists after a narrow would show a blank table. */
  useEffect(() => {
    setPage(1);
  }, [search, niche, status]);

  /* Health score per partner — pure compute, reacts to live Suspend/Reactivate
   * uiStatus and to invoice overrides once they hydrate. */
  const healthById = useMemo(() => {
    const m = new Map<string, PartnerHealth>();
    for (const p of rows) {
      m.set(
        p.id,
        computeHealthScore(p, {
          uiStatus: p.uiStatus,
          applications: applicationsForPartner(p.id),
          invoices: invoiceHealthFromOverrides(invoiceOverrides, p.id),
          asOf: healthAsOf,
        }),
      );
    }
    return m;
  }, [rows, invoiceOverrides, healthAsOf]);

  /* Column sort over the filtered array — default net funded desc. Nulls
   * (undecided approval, missing health) sink to the bottom either way. */
  const sorted = useMemo(() => {
    const dir = sortDir === 'asc' ? 1 : -1;
    const val = (p: LocalPartner): number | string => {
      switch (sortKey) {
        case 'partner':
          return p.legalName.toLowerCase();
        case 'funded':
          return p.fundedCount;
        case 'approval':
          return approvalRate(p.id) ?? (dir === 1 ? Infinity : -Infinity);
        case 'net':
          return p.netCents;
        case 'health':
          return healthById.get(p.id)?.score ?? (dir === 1 ? Infinity : -Infinity);
      }
    };
    return [...filtered].sort((a, b) => {
      const va = val(a);
      const vb = val(b);
      if (va < vb) return -1 * dir;
      if (va > vb) return 1 * dir;
      return 0;
    });
  }, [filtered, sortKey, sortDir, healthById]);

  /* Pagination — slice the sorted+filtered array into the current page.
   * `pageCount` floors at 1 so an empty result still reads "page 1 of 1".
   * `safePage` clamps in case `sorted` shrank under the current page
   * (e.g. a Suspend removed the only row on the last page). */
  const pageCount = Math.max(1, Math.ceil(sorted.length / PAGE_SIZE));
  const safePage = Math.min(page, pageCount);
  const pageStart = (safePage - 1) * PAGE_SIZE;
  const paged = useMemo(
    () => sorted.slice(pageStart, pageStart + PAGE_SIZE),
    [sorted, pageStart],
  );
  /* 1-indexed display bounds for the "Showing X–Y of N" footer. */
  const rangeFrom = sorted.length === 0 ? 0 : pageStart + 1;
  const rangeTo = Math.min(pageStart + PAGE_SIZE, sorted.length);

  function toggleSort(key: SortKey) {
    if (key === sortKey) {
      setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortKey(key);
      // Text sorts read naturally ascending; metrics lead with the biggest.
      setSortDir(key === 'partner' ? 'asc' : 'desc');
    }
  }

  /* Stats. */
  const stats = useMemo(() => {
    const active = rows.filter((p) => p.uiStatus === 'Approved').length;
    const suspended = rows.filter((p) => p.uiStatus === 'Suspended').length;
    const totalFunded = rows.reduce((s, p) => s + p.netCents, 0);
    return { total: rows.length, active, suspended, totalFunded };
  }, [rows]);

  function toggleStatus(id: string, next: LocalPartner['uiStatus']) {
    setRows((prev) => prev.map((p) => (p.id === id ? { ...p, uiStatus: next } : p)));
    setOpenKebab(null);
    flash(
      `Partner ${next === 'Approved' ? 'reactivated' : next === 'Suspended' ? 'suspended' : 'moved to pending'}`,
    );
  }

  function addPartner(p: Omit<LocalPartner, 'fundedCount' | 'netCents' | 'approvedOn' | 'status'>) {
    setRows((prev) => [
      {
        ...p,
        fundedCount: 0,
        netCents: 0,
        approvedOn: new Date().toISOString().slice(0, 10),
        status: 'approved' as ApprovalStatus,
      },
      ...prev,
    ]);
    setShowAdd(false);
    flash(`Partner "${p.legalName}" added`);
  }

  function clearFilters() {
    setSearch('');
    setNiche('');
    setStatus('');
  }

  return (
    <>
      <PageHeader
        breadcrumbs={[{ label: 'Master' }, { label: 'Control Panel' }]}
        title="Control Panel"
        actions={
          /* Primary action routes to the onboarding queue — partners arrive via
           * the pipeline + KYB, not hand-keyed here. Add Partner stays as a quiet
           * ghost action for the rare manual case. */
          <div className="flex items-center gap-2 flex-wrap">
            <Link
              href="/onboarding-pipeline"
              className="inline-flex items-center gap-1.5 h-8 rounded-md bg-ink px-3 text-[12px] font-medium text-white hover:bg-ink2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-border-focus"
            >
              Review onboarding queue
              <ArrowRightIcon size={14} aria-hidden />
            </Link>
            <Button size="sm" variant="ghost" onClick={() => setShowAdd(true)}>
              Add partner manually
            </Button>
          </div>
        }
      />
      <PageBody>
        {/* KPI strip — A&E metric tiles: eyebrow, big navy number, muted sub. */}
        <div className="grid grid-cols-2 md:grid-cols-4 gap-3 mb-5">
          <KpiTile label="Total partners" value={String(stats.total)} hint="across all brands" />
          <KpiTile label="Active" value={String(stats.active)} hint="approved & live" />
          <KpiTile label="Suspended" value={String(stats.suspended)} hint="blocked from intake" />
          <KpiTile
            label="Funded volume"
            value={<Money cents={stats.totalFunded} compact />}
            hint="all-time net"
          />
        </div>

        {/* Filter bar */}
        <div
          className="flex flex-wrap items-stretch gap-2 mb-3"
          role="search"
          aria-label="Filter partners"
        >
          <label className="flex items-center gap-2 rounded-lg border border-line bg-surface px-3 h-10 flex-1 min-w-[220px] sm:min-w-[260px] max-w-md focus-within:border-soft focus-within:ring-2 focus-within:ring-border-focus/30">
            <SearchIcon size={14} className="text-soft" aria-hidden />
            <span className="sr-only">Search partners</span>
            <input
              placeholder="Search by partner name or email…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              aria-label="Search partners by name or email"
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
          <label className="sr-only" htmlFor="filter-niche">
            Niche
          </label>
          <select
            id="filter-niche"
            value={niche}
            onChange={(e) => setNiche(e.target.value as Niche | '')}
            aria-label="Filter by niche"
            className="h-10 rounded-lg border border-line bg-surface px-3 text-[13px] text-ink outline-none focus-visible:ring-2 focus-visible:ring-border-focus focus-visible:border-soft flex-1 sm:flex-none min-w-[140px]"
          >
            <option value="">All niches</option>
            <option value="medical">Medical</option>
            <option value="trades">Trades</option>
            <option value="coaching">Coaching</option>
            <option value="dental">Dental</option>
            <option value="consumer">Consumer</option>
          </select>
          <label className="sr-only" htmlFor="filter-status">
            Status
          </label>
          <select
            id="filter-status"
            value={status}
            onChange={(e) => setStatus(e.target.value as LocalPartner['uiStatus'] | '')}
            aria-label="Filter by status"
            className="h-10 rounded-lg border border-line bg-surface px-3 text-[13px] text-ink outline-none focus-visible:ring-2 focus-visible:ring-border-focus focus-visible:border-soft flex-1 sm:flex-none min-w-[140px]"
          >
            <option value="">All statuses</option>
            <option value="Approved">Approved</option>
            <option value="Pending">Pending</option>
            <option value="Suspended">Suspended</option>
          </select>
        </div>

        <p className="text-[12px] text-muted mb-4" role="status" aria-live="polite">
          {filtered.length} partner{filtered.length === 1 ? '' : 's'} found
          {(search || niche || status) && (
            <button
              type="button"
              onClick={clearFilters}
              className="ml-2 text-blue-500 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-border-focus rounded"
            >
              Clear filters
            </button>
          )}
        </p>

        {/* Partner table — A&E panel chrome, Stripe-customers density.
         * Sticky header + footer scaffold are sized for thousands of rows;
         * the demo roster of 9 just doesn't exercise them yet. */}
        <Panel>
          <PanelHeader
            title="All partners"
            description={`${stats.active} active · sorted by ${SORT_LABEL[sortKey]}`}
            action={<span className="numeric text-[11px] text-soft">{sorted.length} shown</span>}
          />
          <table
            className="w-full border-separate border-spacing-0"
            aria-label={`${sorted.length} partners`}
          >
            <thead>
              <tr>
                <SortableTh
                  label="Partner"
                  active={sortKey === 'partner'}
                  dir={sortDir}
                  onSort={() => toggleSort('partner')}
                />
                <StaticTh>Status</StaticTh>
                <SortableTh
                  label="Funded"
                  active={sortKey === 'funded'}
                  dir={sortDir}
                  onSort={() => toggleSort('funded')}
                  align="right"
                  className="hidden sm:table-cell"
                />
                <SortableTh
                  label="Approval"
                  active={sortKey === 'approval'}
                  dir={sortDir}
                  onSort={() => toggleSort('approval')}
                  align="right"
                  className="hidden md:table-cell"
                />
                <StaticTh align="right" className="hidden md:table-cell">
                  Avg deal
                </StaticTh>
                <SortableTh
                  label="Net funded"
                  active={sortKey === 'net'}
                  dir={sortDir}
                  onSort={() => toggleSort('net')}
                  align="right"
                />
                <SortableTh
                  label="Health"
                  active={sortKey === 'health'}
                  dir={sortDir}
                  onSort={() => toggleSort('health')}
                  className="hidden sm:table-cell"
                />
                <StaticTh align="right">
                  <span className="sr-only">Actions</span>
                </StaticTh>
              </tr>
            </thead>
            <tbody>
              {sorted.length === 0 && (
                <tr>
                  <td
                    colSpan={8}
                    role="status"
                    className="px-5 py-14 text-center text-[13px] text-muted"
                  >
                    No partners match —{' '}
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
              {paged.map((p, idx) => {
                const health = healthById.get(p.id);
                /* Last row borderless — the footer's border-t draws the close. */
                const cell = `px-5 py-3 align-middle ${
                  idx === paged.length - 1 ? '' : 'border-b border-line2'
                }`;
                return (
                  <tr
                    key={p.id}
                    onClick={() => router.push(`/control-panel/${p.id}`)}
                    className="cursor-pointer hover:bg-paper transition-colors"
                  >
                    {/* PARTNER — name + product·niche eyebrow; the Link keeps
                     * keyboard navigation while the row handles pointer clicks. */}
                    <td className={cell}>
                      <Link
                        href={`/control-panel/${p.id}`}
                        onClick={(e) => e.stopPropagation()}
                        className="focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-border-focus rounded"
                      >
                        <span className="block max-w-[280px] truncate text-[13px] font-semibold leading-tight text-ink">
                          {p.legalName}
                        </span>
                      </Link>
                      <span className="eyebrow mt-0.5 block">
                        {p.product} · {nicheLabel[p.niche]}
                      </span>
                    </td>
                    <td className={cell}>
                      <span className={STATUS_PILL_CLASS[p.uiStatus]}>{p.uiStatus}</span>
                    </td>
                    <td className={`${cell} hidden text-right sm:table-cell`}>
                      <span className="numeric text-[13px] text-ink2">{p.fundedCount}</span>
                    </td>
                    <td className={`${cell} hidden text-right md:table-cell`}>
                      <span className="numeric text-[13px] text-ink2">
                        {approvalRateLabel(p.id)}
                      </span>
                    </td>
                    <td className={`${cell} hidden text-right md:table-cell`}>
                      <span className="numeric text-[13px] text-ink2">
                        {p.fundedCount > 0 ? (
                          <Money cents={Math.round(p.netCents / p.fundedCount)} compact />
                        ) : (
                          '—'
                        )}
                      </span>
                    </td>
                    {/* NET FUNDED — the anchor metric, bold ink. */}
                    <td className={`${cell} text-right`}>
                      <span className="numeric text-[13px] font-bold tracking-tight text-ink">
                        <Money cents={p.netCents} compact />
                      </span>
                    </td>
                    <td
                      className={`${cell} hidden sm:table-cell`}
                      title={health?.reasons[0] ?? 'No active risk factors'}
                    >
                      {health && <HealthBar score={health.score} band={health.band} width="w-14" />}
                    </td>
                    {/* Kebab — non-navigating zone; stop the row click here. */}
                    <td className={`${cell} text-right`} onClick={(e) => e.stopPropagation()}>
                      <div className="relative inline-block">
                        <button
                          type="button"
                          aria-label={`Quick actions for ${p.legalName}`}
                          aria-haspopup="menu"
                          aria-expanded={openKebab === p.id}
                          onClick={() => setOpenKebab((k) => (k === p.id ? null : p.id))}
                          className="h-7 w-7 rounded-md text-soft hover:text-ink hover:bg-paper inline-flex items-center justify-center focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-border-focus"
                        >
                          <svg
                            width="14"
                            height="14"
                            viewBox="0 0 24 24"
                            fill="currentColor"
                            aria-hidden
                          >
                            <circle cx="5" cy="12" r="1.6" />
                            <circle cx="12" cy="12" r="1.6" />
                            <circle cx="19" cy="12" r="1.6" />
                          </svg>
                        </button>
                        {openKebab === p.id && (
                          <>
                            <button
                              type="button"
                              className="fixed inset-0 z-20"
                              aria-label="Close menu"
                              onClick={() => setOpenKebab(null)}
                            />
                            <div
                              role="menu"
                              aria-label={`Actions for ${p.legalName}`}
                              className="absolute right-0 top-8 z-30 w-56 rounded-lg border border-line bg-surface shadow-lg py-1 text-[12px] text-left"
                            >
                              {p.uiStatus !== 'Suspended' && (
                                <KebabItem
                                  onClick={() => toggleStatus(p.id, 'Suspended')}
                                  icon={<AlertIcon size={12} />}
                                  danger
                                >
                                  Suspend
                                </KebabItem>
                              )}
                              {p.uiStatus === 'Suspended' && (
                                <KebabItem
                                  onClick={() => toggleStatus(p.id, 'Approved')}
                                  icon={<CheckIcon size={12} />}
                                >
                                  Reactivate
                                </KebabItem>
                              )}
                              <KebabLink
                                href={`/applications/${p.id}`}
                                icon={<ExternalIcon size={12} />}
                              >
                                View applications
                              </KebabLink>
                              <KebabLink
                                href={`/payouts/${p.id}`}
                                icon={<ExternalIcon size={12} />}
                              >
                                View payouts
                              </KebabLink>
                              <KebabLink
                                href="/lender-marketplace/access"
                                icon={<ExternalIcon size={12} />}
                              >
                                Lender access
                              </KebabLink>
                              <div className="border-t border-line2 my-1" role="separator" />
                              <KebabLink
                                href={`/control-panel/${p.id}`}
                                icon={<ArrowRightIcon size={12} />}
                              >
                                Open detail page
                              </KebabLink>
                            </div>
                          </>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {/* Footer — client-side pagination, 10 per page. The math runs over
           * the sorted+filtered array; when the live API paginates server-side
           * Prev/Next become offset bumps and N comes from the response total. */}
          <div className="flex flex-wrap items-center justify-between gap-2 px-5 py-3 border-t border-line2">
            <p className="text-[12px] text-muted" role="status" aria-live="polite">
              Showing{' '}
              <span className="numeric text-ink2">
                {rangeFrom}–{rangeTo}
              </span>{' '}
              of <span className="numeric text-ink2">{sorted.length}</span>
            </p>
            <div className="flex items-center gap-2">
              <span className="text-[11px] text-soft numeric" aria-hidden>
                Page {safePage} / {pageCount}
              </span>
              <Button
                size="sm"
                variant="secondary"
                onClick={() => setPage((pg) => Math.max(1, pg - 1))}
                disabled={safePage <= 1}
              >
                Prev
              </Button>
              <Button
                size="sm"
                variant="secondary"
                onClick={() => setPage((pg) => Math.min(pageCount, pg + 1))}
                disabled={safePage >= pageCount}
              >
                Next
              </Button>
            </div>
          </div>
        </Panel>
      </PageBody>

      {showAdd && <AddPartnerModal onClose={() => setShowAdd(false)} onAdd={addPartner} />}
      {toast && <Toast message={toast} />}
    </>
  );
}

/* ----------------------------------------------------------------------- */
/*  Sub-components                                                          */
/* ----------------------------------------------------------------------- */

/* Header cells — 11px uppercase tracked, sticky so the header holds when
 * the roster is thousands of rows deep. White bg covers rows sliding under. */
const TH_BASE =
  'sticky top-0 z-10 bg-surface px-5 py-3 text-[11px] font-medium uppercase tracking-[0.08em] border-b border-line2 whitespace-nowrap';

function SortableTh({
  label,
  active,
  dir,
  onSort,
  align = 'left',
  className = '',
}: {
  label: string;
  active: boolean;
  dir: SortDir;
  onSort: () => void;
  align?: 'left' | 'right';
  className?: string;
}) {
  return (
    <th
      scope="col"
      aria-sort={active ? (dir === 'asc' ? 'ascending' : 'descending') : undefined}
      className={`${TH_BASE} ${align === 'right' ? 'text-right' : 'text-left'} ${className}`}
    >
      <button
        type="button"
        onClick={onSort}
        className={`inline-flex items-center gap-1 uppercase tracking-[0.08em] rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-border-focus ${
          active ? 'text-ink' : 'text-muted hover:text-ink'
        }`}
      >
        {label}
        {/* Invisible (not absent) when inactive — keeps column widths stable. */}
        <span aria-hidden className={`text-[8px] leading-none ${active ? '' : 'invisible'}`}>
          {active && dir === 'asc' ? '▲' : '▼'}
        </span>
      </button>
    </th>
  );
}

function StaticTh({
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
      className={`${TH_BASE} text-muted ${align === 'right' ? 'text-right' : 'text-left'} ${className}`}
    >
      {children}
    </th>
  );
}

function KebabItem({
  onClick,
  children,
  icon,
  danger,
}: {
  onClick: () => void;
  children: React.ReactNode;
  icon?: React.ReactNode;
  danger?: boolean;
}) {
  return (
    <button
      type="button"
      role="menuitem"
      onClick={onClick}
      className={`w-full text-left px-3 py-2 flex items-center gap-2 focus-visible:outline-none focus-visible:bg-paper ${danger ? 'text-ink font-medium hover:bg-paper' : 'text-ink2 hover:bg-paper hover:text-ink'}`}
    >
      <span aria-hidden>{icon}</span>
      {children}
    </button>
  );
}

function KebabLink({
  href,
  children,
  icon,
}: {
  href: string;
  children: React.ReactNode;
  icon?: React.ReactNode;
}) {
  return (
    <Link
      href={href}
      role="menuitem"
      className="w-full text-left px-3 py-2 flex items-center gap-2 text-ink2 hover:bg-paper hover:text-ink focus-visible:outline-none focus-visible:bg-paper"
    >
      <span aria-hidden>{icon}</span>
      {children}
    </Link>
  );
}

function AddPartnerModal({
  onClose,
  onAdd,
}: {
  onClose: () => void;
  onAdd: (p: Omit<LocalPartner, 'fundedCount' | 'netCents' | 'approvedOn' | 'status'>) => void;
}) {
  const [legalName, setLegalName] = useState('');
  const [email, setEmail] = useState('');
  const [phone, setPhone] = useState('');
  const [niche, setNiche] = useState<Niche>('medical');
  const [product, setProduct] = useState<ProductBrand>('MedPay');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function submit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      const initials = legalName
        .split(/\s+/)
        .filter(Boolean)
        .slice(0, 2)
        .map((w) => w[0]?.toUpperCase() ?? '')
        .join('');
      const id =
        'p_' +
        (legalName
          .toLowerCase()
          .replace(/[^a-z]/g, '')
          .slice(0, 8) || Date.now().toString(36));
      onAdd({
        id,
        initials: initials || 'NP',
        legalName,
        email,
        phone: phone || undefined,
        niche,
        product,
        uiStatus: 'Approved',
      });
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : 'Could not create partner.');
      setSubmitting(false);
    }
  }

  return (
    <Modal open onClose={onClose} title="Add Partner" size="sm">
      <form onSubmit={submit} className="space-y-3" aria-busy={submitting}>
        {error && <ErrorBanner onDismiss={() => setError(null)}>{error}</ErrorBanner>}
        <Field label="Legal name" value={legalName} onChange={setLegalName} required />
        <Field label="Contact email" value={email} onChange={setEmail} type="email" required />
        <Field label="Phone" value={phone} onChange={setPhone} />
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <label className="block text-[12px] font-medium text-ink2">
            Niche
            <select
              value={niche}
              onChange={(e) => setNiche(e.target.value as Niche)}
              aria-label="Niche"
              className="mt-1.5 w-full h-10 rounded-md border border-line bg-surface px-3 text-[13px] outline-none focus-visible:ring-2 focus-visible:ring-border-focus focus-visible:border-soft"
            >
              <option value="medical">Medical</option>
              <option value="trades">Trades</option>
              <option value="coaching">Coaching</option>
              <option value="dental">Dental</option>
              <option value="consumer">Consumer</option>
            </select>
          </label>
          <label className="block text-[12px] font-medium text-ink2">
            Initial brand
            <select
              value={product}
              onChange={(e) => setProduct(e.target.value as ProductBrand)}
              aria-label="Initial brand"
              className="mt-1.5 w-full h-10 rounded-md border border-line bg-surface px-3 text-[13px] outline-none focus-visible:ring-2 focus-visible:ring-border-focus focus-visible:border-soft"
            >
              <option value="MedPay">MedPay</option>
              <option value="TradePay">TradePay</option>
              <option value="CoachPay">CoachPay</option>
              <option value="Multi-brand">Multi-brand</option>
            </select>
          </label>
        </div>
        <div className="flex items-center justify-end gap-2 pt-3 border-t border-line2">
          <Button size="sm" variant="secondary" type="button" onClick={onClose}>
            Cancel
          </Button>
          <Button
            size="sm"
            variant="primary"
            type="submit"
            disabled={!legalName || !email || submitting}
          >
            {submitting ? 'Creating…' : 'Create partner'}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

function Field({
  label,
  value,
  onChange,
  type = 'text',
  required,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  type?: string;
  required?: boolean;
}) {
  return (
    <label className="block text-[12px] font-medium text-ink2">
      <span>
        {label}
        {required && (
          <>
            <span className="text-muted ml-0.5" aria-hidden>
              *
            </span>
            <span className="sr-only"> (required)</span>
          </>
        )}
      </span>
      <input
        type={type}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        required={required}
        aria-required={required}
        className="mt-1.5 w-full h-10 rounded-md border border-line bg-surface px-3 text-[13px] outline-none focus-visible:ring-2 focus-visible:ring-border-focus focus-visible:border-soft"
      />
    </label>
  );
}

function Toast({ message }: { message: string }) {
  return (
    <div
      role="status"
      aria-live="polite"
      aria-atomic="true"
      className="fixed bottom-6 left-1/2 -translate-x-1/2 z-50 rounded-lg bg-ink text-white px-4 py-2 text-[12px] shadow-lg flex items-center gap-2"
    >
      <CheckIcon size={14} aria-hidden />
      {message}
    </div>
  );
}
