'use client';
import { useMemo, useState, useSyncExternalStore } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { PageHeader, PageBody, SearchIcon, XIcon } from '@eazepay/ui/web';
import { BRANDS, BRAND_ORDER, type BrandCode } from '@eazepay/shared-types';
import { Panel, PanelHeader } from '../../components/ae-panel';
import { partners as MASTER_PARTNERS, type PartnerSummary } from '../../lib/master-data';
import { subscribe, snapshot, serverSnapshot } from '../../lib/onboarding-status-store';

/**
 * Partner Directory — the approved roster as a dense A&E table.
 *
 * Every partner on this page is already approved (intake/decline lives in
 * the onboarding pipeline), so the per-row "Approved" pill was retired as
 * redundant noise — the page IS the approved set.
 *
 * Three surfaces sit above the table:
 *   • a vertical segmented control (registry-driven, see VERTICALS below),
 *   • a name/email search box,
 *   • a 10-per-page pager with a live "Showing X–Y of N" count.
 *
 * Data is the canonical master roster (lib/master-data `partners`) — the
 * same source the Control Panel reads — never a hand-keyed stub. Rows click
 * straight through to /control-panel/[partnerId].
 */

/* Vertical filter is driven off the canonical brand registry
 * (@eazepay/shared-types BRAND_ORDER / BRANDS) so a new vertical — e.g.
 * VetPay, once it lands in the BrandCode enum — appears here automatically
 * with no edit to this file. We drop `direct` (EazePay Direct is the
 * consumer-originated surface, not a partner-facing vertical) and prepend
 * an explicit "All" segment.
 *
 * Each registry brand's display name (BRANDS[code].name → "MedPay",
 * "TradePay", "CoachPay") matches the master-data `product` string exactly,
 * which is how a partner is bucketed into a vertical below. */
const PARTNER_BRAND_ORDER: BrandCode[] = BRAND_ORDER.filter((c) => c !== 'direct');

type VerticalKey = 'all' | BrandCode;

interface VerticalOption {
  key: VerticalKey;
  label: string;
}

const VERTICALS: VerticalOption[] = [
  { key: 'all', label: 'All' },
  ...PARTNER_BRAND_ORDER.map((code): VerticalOption => ({ key: code, label: BRANDS[code].name })),
];

/* Does a partner belong to the given registry brand? Single-brand partners
 * match on the exact product string; "Multi-brand" partners surface under
 * every vertical so an operator filtering on MedPay still sees the cross-sell
 * accounts. "All" short-circuits to true. */
function partnerInVertical(p: PartnerSummary, key: VerticalKey): boolean {
  if (key === 'all') return true;
  if (p.product === 'Multi-brand') return true;
  return p.product === BRANDS[key].name;
}

const PAGE_SIZE = 10;

/* Master roster stores approvedOn as an ISO date (YYYY-MM-DD); render it in
 * the locale's medium form, falling back to an em-dash when absent. */
function formatApprovedOn(iso: string | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: '2-digit' });
}

/* Initials from a legal name — mirrors the master roster's `initials`
 * field so a promoted row renders consistently if that surface is added. */
function initialsOf(legalName: string): string {
  return legalName
    .split(/\s+/)
    .map((p) => p[0])
    .join('')
    .slice(0, 2)
    .toUpperCase();
}

export default function PartnerDirectoryPage() {
  const router = useRouter();
  const [search, setSearch] = useState('');
  const [vertical, setVertical] = useState<VerticalKey>('all');
  const [page, setPage] = useState(0);

  /* Businesses just approved into the directory from the onboarding detail
   * page appear here immediately, concatenated ahead of the seed roster.
   * Reload-safe via the localStorage store.
   * TODO(DB): real version reads /v1/partners — the partner row is minted
   * server-side on POST /v1/onboarding/{id}/approve, so this client store
   * (and the concat) goes away. */
  const store = useSyncExternalStore(subscribe, snapshot, serverSnapshot);
  const roster = useMemo<PartnerSummary[]>(() => {
    const promoted: PartnerSummary[] = store.promoted.map((p) => ({
      id: p.id,
      initials: initialsOf(p.legalName),
      legalName: p.legalName,
      email: p.email,
      phone: p.phone,
      // Synthetic niche — not rendered on this page; the directory buckets
      // by `product`, not `niche`.
      niche: 'consumer',
      product: p.product,
      status: 'approved',
      approvedOn: p.approvedOn,
      fundedCount: 0,
      netCents: 0,
    }));
    /* De-dupe: a promoted business that already exists in the seed roster
     * (re-approval after the demo was seeded) shouldn't double-row. */
    const seedIds = new Set(MASTER_PARTNERS.map((p) => p.id));
    return [...promoted.filter((p) => !seedIds.has(p.id)), ...MASTER_PARTNERS];
  }, [store]);

  /* Vertical + search compose; resetting page to 0 on either change keeps
   * the pager from stranding the user on an empty trailing page. */
  function selectVertical(key: VerticalKey) {
    setVertical(key);
    setPage(0);
  }
  function changeSearch(value: string) {
    setSearch(value);
    setPage(0);
  }

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return roster.filter((p) => {
      if (!partnerInVertical(p, vertical)) return false;
      if (q && !p.legalName.toLowerCase().includes(q) && !p.email.toLowerCase().includes(q))
        return false;
      return true;
    });
  }, [search, vertical, roster]);

  const total = filtered.length;
  const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE));
  /* Clamp the current page in case the active filter shrank the list below
   * the page we were on (e.g. searching after paging forward). */
  const safePage = Math.min(page, pageCount - 1);
  const start = safePage * PAGE_SIZE;
  const pageRows = filtered.slice(start, start + PAGE_SIZE);
  /* Human 1-indexed range for the count line; empty result shows 0–0. */
  const rangeFrom = total === 0 ? 0 : start + 1;
  const rangeTo = Math.min(start + PAGE_SIZE, total);

  return (
    <>
      <PageHeader breadcrumbs={[{ label: 'Master' }]} title="Partner Directory" />
      <PageBody>
        {/* Vertical segmented control — registry-driven (see VERTICALS). */}
        <div
          className="flex flex-wrap items-center gap-1 mb-3"
          role="tablist"
          aria-label="Filter by vertical"
        >
          {VERTICALS.map((v) => {
            const active = vertical === v.key;
            return (
              <button
                key={v.key}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => selectVertical(v.key)}
                className={`h-8 px-3 rounded-md text-[12px] font-medium tracking-tight border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-border-focus ${
                  active
                    ? 'bg-ink text-white border-ink'
                    : 'bg-surface text-ink2 border-line hover:bg-paper hover:text-ink'
                }`}
              >
                {v.label}
              </button>
            );
          })}
        </div>

        {/* Search — composes with the vertical filter above. */}
        <div
          className="flex flex-wrap items-stretch gap-2 mb-3"
          role="search"
          aria-label="Search partners"
        >
          <label className="flex items-center gap-2 rounded-lg border border-line bg-surface px-3 h-10 flex-1 min-w-[220px] sm:min-w-[260px] max-w-md focus-within:border-soft focus-within:ring-2 focus-within:ring-border-focus/30">
            <SearchIcon size={14} className="text-soft" aria-hidden />
            <span className="sr-only">Search partners by name or email</span>
            <input
              placeholder="Search by partner name or email…"
              value={search}
              onChange={(e) => changeSearch(e.target.value)}
              aria-label="Search partners by name or email"
              className="flex-1 bg-transparent outline-none text-[13px] text-ink placeholder:text-soft"
            />
            {search && (
              <button
                type="button"
                onClick={() => changeSearch('')}
                aria-label="Clear search"
                className="inline-flex items-center justify-center h-7 w-7 -mr-1.5 rounded text-soft hover:text-ink hover:bg-paper focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-border-focus"
              >
                <XIcon size={12} />
              </button>
            )}
          </label>
        </div>

        <p className="text-[12px] text-muted mb-4" role="status" aria-live="polite">
          {total} partner{total === 1 ? '' : 's'}
        </p>

        {/* Approved-partner table — A&E panel chrome, one row per partner.
         * No status pill (the page is the approved set) and no inline-expand
         * drill: the row navigates to the control panel for the detail. */}
        <Panel>
          <PanelHeader
            title="Approved partners"
            description={
              vertical === 'all'
                ? 'All verticals'
                : `${VERTICALS.find((v) => v.key === vertical)?.label} partners`
            }
            action={
              <span className="numeric text-[11px] text-soft">
                {total === 0 ? '0 of 0' : `${rangeFrom}–${rangeTo} of ${total}`}
              </span>
            }
          />
          <table
            className="w-full border-separate border-spacing-0"
            aria-label={`${total} approved partners`}
          >
            <thead>
              <tr>
                <Th>Partner</Th>
                <Th>Vertical</Th>
                <Th align="right">Approved</Th>
              </tr>
            </thead>
            <tbody>
              {pageRows.length === 0 && (
                <tr>
                  <td
                    colSpan={3}
                    role="status"
                    className="px-5 py-14 text-center text-[13px] text-muted"
                  >
                    No partners match —{' '}
                    <button
                      type="button"
                      onClick={() => {
                        changeSearch('');
                        selectVertical('all');
                      }}
                      className="text-blue-500 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-border-focus rounded"
                    >
                      clear filters
                    </button>
                  </td>
                </tr>
              )}
              {pageRows.map((p, idx) => {
                /* Last row borderless — the footer's border-t closes the table. */
                const cell = `px-5 py-3 align-middle ${
                  idx === pageRows.length - 1 ? '' : 'border-b border-line2'
                }`;
                return (
                  <tr
                    key={p.id}
                    onClick={() => router.push(`/control-panel/${p.id}`)}
                    className="cursor-pointer hover:bg-paper transition-colors"
                  >
                    {/* PARTNER — name + contact eyebrow. The Link keeps keyboard
                     * navigation while the row handles pointer clicks. */}
                    <td className={cell}>
                      <Link
                        href={`/control-panel/${p.id}`}
                        onClick={(e) => e.stopPropagation()}
                        className="focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-border-focus rounded"
                      >
                        <span className="block max-w-[320px] truncate text-[13px] font-semibold leading-tight text-ink">
                          {p.legalName}
                        </span>
                      </Link>
                      <span className="eyebrow mt-0.5 block normal-case tracking-normal">
                        {p.email}
                        {p.phone ? ` · ${p.phone}` : ''}
                      </span>
                    </td>
                    <td className={cell}>
                      <span className="text-[13px] text-ink2">{p.product}</span>
                    </td>
                    <td className={`${cell} text-right`}>
                      <span className="numeric text-[13px] text-ink2">
                        {formatApprovedOn(p.approvedOn)}
                      </span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>

          {/* Footer pager — 10 rows per page, Prev/Next, live range count. */}
          <div className="flex flex-wrap items-center justify-between gap-2 px-5 py-3 border-t border-line2">
            <p className="text-[12px] text-muted">
              {total === 0
                ? 'No partners to show'
                : `Showing ${rangeFrom}–${rangeTo} of ${total} partner${total === 1 ? '' : 's'}`}
            </p>
            <div className="flex items-center gap-2">
              <span className="text-[11px] text-soft numeric">
                Page {safePage + 1} of {pageCount}
              </span>
              <button
                type="button"
                onClick={() => setPage((pg) => Math.max(0, pg - 1))}
                disabled={safePage === 0}
                className="h-8 px-3 rounded-md border border-line bg-surface text-[12px] font-medium text-ink2 hover:bg-paper hover:text-ink disabled:opacity-40 disabled:pointer-events-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-border-focus"
              >
                Prev
              </button>
              <button
                type="button"
                onClick={() => setPage((pg) => Math.min(pageCount - 1, pg + 1))}
                disabled={safePage >= pageCount - 1}
                className="h-8 px-3 rounded-md border border-line bg-surface text-[12px] font-medium text-ink2 hover:bg-paper hover:text-ink disabled:opacity-40 disabled:pointer-events-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-border-focus"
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

/* Header cell — A&E 11px uppercase tracked, hairline underline. */
function Th({
  children,
  align = 'left',
}: {
  children: React.ReactNode;
  align?: 'left' | 'right';
}) {
  return (
    <th
      scope="col"
      className={`bg-surface px-5 py-3 text-[11px] font-medium uppercase tracking-[0.08em] text-muted border-b border-line2 whitespace-nowrap ${
        align === 'right' ? 'text-right' : 'text-left'
      }`}
    >
      {children}
    </th>
  );
}
