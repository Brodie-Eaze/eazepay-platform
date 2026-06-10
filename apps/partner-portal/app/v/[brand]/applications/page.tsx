'use client';
import { useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { notFound, useParams, useRouter } from 'next/navigation';
import {
  Button,
  Input,
  Money,
  SearchIcon,
} from '@eazepay/ui/web';
import { BRANDS, BRAND_ORDER, type BrandCode } from '@eazepay/shared-types';
import { Panel, PanelHeader, KpiTile } from '../../../../components/ae-panel';
import { FilterDropdown } from '../../../_components/FilterDropdown';
import {
  applicationsForPartner,
  findPartner,
  type ApplicationRow,
} from '../../../../lib/master-data';
import {
  DEMO_PARTNER_BY_BRAND,
  readCurrentPartnerIdFromDemoCookie,
  readSubmittedAppsForPartner,
  toLegacyRow,
  type SubmittedAppBrand,
} from '../../../../lib/submitted-applications';
import { fetchApplicationsForPartner } from '../../../../lib/applications-client';

/* ─── Live-tracking shapes — mirror the BFF status route response.
 * Duplicated locally rather than importing from the server-only store
 * so the client bundle stays slim. */
type LiveStatus =
  | 'invite_sent'
  | 'form_started'
  | 'consent_captured'
  | 'soft_pull_initiated'
  | 'soft_pull_returned'
  | 'orchestration_running'
  | 'offers_available'
  | 'offer_accepted'
  | 'contract_signed'
  | 'funded';

const LIVE_STATUS_LABEL: Record<LiveStatus, string> = {
  invite_sent: 'Invite sent',
  form_started: 'Form started',
  consent_captured: 'Consent captured',
  soft_pull_initiated: 'Soft pull',
  soft_pull_returned: 'Soft pull back',
  orchestration_running: 'Routing',
  offers_available: 'Offers ready',
  offer_accepted: 'Offer accepted',
  contract_signed: 'Contract signed',
  funded: 'Funded',
};


interface ConsumerInviteRow {
  token: string;
  applicationId: string | null;
  salespersonEmail: string;
}

/* Demo salesperson — same constant the send-link page uses for the
 * "Show only my invites" chip until Clerk lands. */
const DEMO_SALESPERSON_EMAIL = 'sales@partner.test';

function timeAgoShort(iso: string): string {
  const ms = Date.now() - new Date(iso).getTime();
  if (ms < 0) return 'just now';
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h`;
  return `${Math.floor(h / 24)}d`;
}

const slugToBrand = (slug: string): BrandCode | null =>
  BRAND_ORDER.find((c) => BRANDS[c].slug === slug) ?? null;

const productCodeForBrand = (b: BrandCode): 'med-pay' | 'trade-pay' | 'coach-pay' | null => {
  if (b === 'medpay') return 'med-pay';
  if (b === 'tradepay') return 'trade-pay';
  if (b === 'coachpay') return 'coach-pay';
  return null;
};

/* Clean status treatment — A&E discipline: navy/grey text, NO colored
 * pills, NO dots. The status word carries the meaning. */
const STATUS_LABEL: Record<ApplicationRow['status'], string> = {
  submitted: 'Submitted',
  in_review: 'In review',
  approved: 'Approved',
  funded: 'Funded',
  declined: 'Declined',
};

export default function VerticalApplicationsPage() {
  const { brand: brandSlug } = useParams<{ brand: string }>();
  const router = useRouter();
  const brand = slugToBrand(brandSlug);
  if (!brand) notFound();
  const spec = BRANDS[brand];

  const code = productCodeForBrand(brand);

  /**
   * Resolve the current session's partner identity, then scope the
   * application list to that partner. This is the hardening boundary
   * for PII isolation on this page: partner A must NEVER see partner
   * B's applications.
   *
   * Resolution order:
   *   1. The `eazepay_demo` cookie's brand → DEMO_PARTNER_BY_BRAND
   *      binding (medpay → p_helio, tradepay → p_orion, coachpay → p_atlas).
   *   2. Fallback: the brand's demo partner, so a freshly-loaded page
   *      that hasn't seen the cookie yet still scopes correctly.
   *
   * In production, this read comes from the BFF (`/api/me`) which
   * returns the merchantId bound to the session — never the URL,
   * query string, or any user-supplied input. See ADR-0016 / 0017.
   */
  const [currentPartnerId, setCurrentPartnerId] = useState<string>(() => {
    if (brand === 'medpay' || brand === 'tradepay' || brand === 'coachpay') {
      return DEMO_PARTNER_BY_BRAND[brand];
    }
    return '';
  });
  useEffect(() => {
    const fromCookie = readCurrentPartnerIdFromDemoCookie();
    if (fromCookie) setCurrentPartnerId(fromCookie);
  }, []);

  // Submitted apps for THIS partner only. Hardened reader chain:
  //   1. Try the server-side API (/api/v/<brand>/applications) — DB-
  //      backed, canonical source once Postgres is provisioned.
  //   2. Fall back to localStorage-backed `readSubmittedAppsForPartner`
  //      when the API responds 503 db_unavailable or any network error.
  // Both paths are partner-scoped: the API filters server-side using
  // the session cookie; localStorage filters via the strict-equality
  // reader. No cross-partner leakage in either branch.
  const [submittedForPartner, setSubmittedForPartner] = useState<ApplicationRow[]>([]);
  const [submittedSource, setSubmittedSource] = useState<'api' | 'local'>('local');
  useEffect(() => {
    if (!currentPartnerId || !code) {
      setSubmittedForPartner([]);
      return;
    }
    let cancelled = false;
    const brandSubmittedBrand = brand as SubmittedAppBrand;
    void (async () => {
      const { source, rows } = await fetchApplicationsForPartner(
        brandSubmittedBrand,
        currentPartnerId,
      );
      if (cancelled) return;
      setSubmittedSource(source);
      setSubmittedForPartner(
        rows.map(
          (r): ApplicationRow => ({
            id: r.id,
            customer: r.customer,
            customerEmail: r.customerEmail,
            partner: r.partner,
            product: r.product,
            amountCents: r.amountCents,
            fico: r.fico,
            lender: r.lender,
            status: r.status,
            date: r.date,
          }),
        ),
      );
    })();
    return () => {
      cancelled = true;
    };
  }, [currentPartnerId, code, brand]);
  /* Mute lint: submittedSource is consumed by a follow-up PR that adds
     a "demo data" banner. Wired now so the data plumbing is testable. */
  void submittedSource;
  void readSubmittedAppsForPartner;
  void toLegacyRow;

  // Final row set: this partner's submitted apps (newest first) +
  // their seeded historical apps, filtered to this brand.
  const seedRows = code
    ? applicationsForPartner(currentPartnerId).filter((a) => a.product === code)
    : [];
  const rows: ApplicationRow[] = [...submittedForPartner, ...seedRows];

  const [query, setQuery] = useState('');
  const [tab, setTab] = useState('all');
  const [toast, setToast] = useState<string | null>(null);
  const [onlyMyInvites, setOnlyMyInvites] = useState(false);

  /* Pull invites the current salesperson minted for this brand — used
   * by the "Show only my invites" chip + to know which applications
   * to show live-tracking pulses for. */
  const consumerBrandSlug = brand === 'direct' ? null : brand;
  const [myInvites, setMyInvites] = useState<ConsumerInviteRow[]>([]);
  useEffect(() => {
    if (!consumerBrandSlug) return;
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetch(
          `/api/v/${consumerBrandSlug}/consumer-invites?salespersonEmail=${encodeURIComponent(DEMO_SALESPERSON_EMAIL)}`,
          { credentials: 'include' },
        );
        if (!res.ok) return;
        const body = (await res.json()) as { invites: ConsumerInviteRow[] };
        if (!cancelled) setMyInvites(body.invites ?? []);
      } catch {
        /* ignore — list stays empty */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [consumerBrandSlug]);

  /* Set of applicationIds that the current salesperson invited. */
  const myAppIds = useMemo(() => {
    const s = new Set<string>();
    for (const inv of myInvites) if (inv.applicationId) s.add(inv.applicationId);
    return s;
  }, [myInvites]);

  /* Poll live status for every application visible in the table.
   * Capped at the brand's filtered roster so we don't fan out across
   * the whole canonical seed. */
  const [liveStatusById, setLiveStatusById] = useState<
    Record<string, { status: LiveStatus; lastUpdatedAt: string }>
  >({});
  const [liveStatusError, setLiveStatusError] = useState(false);
  function exportCsv() {
    if (typeof window !== 'undefined') {
      try {
        const csv = [
          'id,customer,partner,amount_cents,fico,lender,status,date',
          ...rows.map((a) =>
            [
              a.id,
              a.customer,
              a.partner.replace(/,/g, ''),
              a.amountCents,
              a.fico,
              a.lender,
              a.status,
              a.date,
            ].join(','),
          ),
        ].join('\n');
        const blob = new Blob([csv], { type: 'text/csv' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `${spec.slug}-applications-${new Date().toISOString().slice(0, 10)}.csv`;
        a.click();
        URL.revokeObjectURL(url);
      } catch {
        /* fall-through */
      }
    }
    setToast(`Exported ${rows.length} rows`);
    setTimeout(() => setToast(null), 3000);
  }

  const filtered = rows.filter((a) => {
    if (tab !== 'all' && a.status !== tab) return false;
    if (onlyMyInvites && !myAppIds.has(a.id)) return false;
    if (query) {
      const q = query.toLowerCase();
      return (
        a.customer.toLowerCase().includes(q) ||
        a.partner.toLowerCase().includes(q) ||
        a.id.toLowerCase().includes(q) ||
        a.lender.toLowerCase().includes(q)
      );
    }
    return true;
  });

  /* Live-status polling — visible rows only, every 15s. Errors are
   * surfaced once (banner row above the table) instead of console-spam. */
  useEffect(() => {
    if (!consumerBrandSlug) return;
    const targets = filtered.map((a) => a.id);
    if (targets.length === 0) return;
    let cancelled = false;
    const tick = async () => {
      const updates: Record<string, { status: LiveStatus; lastUpdatedAt: string }> = {};
      let hadError = false;
      await Promise.all(
        targets.map(async (id) => {
          try {
            const res = await fetch(
              `/api/v/${consumerBrandSlug}/applications/${encodeURIComponent(id)}/status`,
              { credentials: 'include' },
            );
            if (!res.ok) {
              hadError = true;
              return;
            }
            const body = (await res.json()) as { status: LiveStatus; lastUpdatedAt: string };
            updates[id] = { status: body.status, lastUpdatedAt: body.lastUpdatedAt };
          } catch {
            hadError = true;
          }
        }),
      );
      if (cancelled) return;
      if (Object.keys(updates).length) {
        setLiveStatusById((prev) => ({ ...prev, ...updates }));
      }
      setLiveStatusError(hadError && Object.keys(updates).length === 0);
    };
    void tick();
    const interval = window.setInterval(tick, 15_000);
    return () => {
      cancelled = true;
      window.clearInterval(interval);
    };
    /* Re-arm when the filtered roster changes (eg. user toggles tabs);
     * we depend on the id list rather than the array ref so the effect
     * isn't reborn on every keystroke. */
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [consumerBrandSlug, filtered.map((a) => a.id).join(',')]);

  const tabs = [
    { key: 'all', label: 'All', count: rows.length },
    { key: 'funded', label: 'Funded', count: rows.filter((a) => a.status === 'funded').length },
    {
      key: 'approved',
      label: 'Approved',
      count: rows.filter((a) => a.status === 'approved').length,
    },
    {
      key: 'submitted',
      label: 'Submitted',
      count: rows.filter((a) => a.status === 'submitted').length,
    },
    {
      key: 'declined',
      label: 'Declined',
      count: rows.filter((a) => a.status === 'declined').length,
    },
  ];

  const fundedCount = rows.filter((a) => a.status === 'funded').length;
  const approvedCount = rows.filter((a) => a.status === 'approved').length;
  const submittedCount = rows.filter((a) => a.status === 'submitted').length;
  const fundedVolCents = rows
    .filter((a) => a.status === 'funded')
    .reduce((s, a) => s + a.amountCents, 0);

  return (
    <div className="px-4 sm:px-7 pt-5 pb-8 space-y-4">
      {/* Breadcrumbs — A&E chrome, same as the master command-centre. */}
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <nav
          aria-label="Breadcrumb"
          className="flex items-center gap-1.5 text-[10px] uppercase tracking-[0.1em] text-muted font-semibold flex-wrap"
        >
          <Link href={`/v/${spec.slug}`} className="hover:text-ink">
            {spec.name}
          </Link>
          <span className="text-soft" aria-hidden>
            /
          </span>
          <span aria-current="page">Applications</span>
        </nav>
        <Button onClick={exportCsv}>Export CSV</Button>
      </div>

      {/* KPI rail — A&E KpiTile (navy tabular numbers, no deltas/dots). */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
        <KpiTile label="Funded" value={fundedCount} hint="status = funded" />
        <KpiTile label="Approved" value={approvedCount} hint="awaiting funding" />
        <KpiTile label="Submitted" value={submittedCount} hint="in pipeline" />
        <KpiTile
          label="Funded volume"
          value={<Money cents={fundedVolCents} compact />}
          hint="across funded loans"
        />
      </div>

      {/* Filters — house-style controls (FilterDropdown, not native select). */}
      <Panel className="p-5">
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-3">
          <Input
            leadingIcon={<SearchIcon size={14} />}
            placeholder="Search by customer, partner, lender…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            className="lg:col-span-2"
          />
          <FilterDropdown
            label="Filter by status"
            value={tab}
            onChange={setTab}
            options={tabs.map((t) => ({ value: t.key, label: `${t.label} (${t.count})` }))}
          />
        </div>
        <div className="mt-3 flex items-center justify-between flex-wrap gap-3">
          <button
            type="button"
            onClick={() => setOnlyMyInvites((v) => !v)}
            className={
              'inline-flex items-center gap-2 rounded-full border px-3 py-1 text-[12px] font-medium transition-colors ' +
              (onlyMyInvites
                ? 'border-blue-500/40 bg-blue-50 text-ink'
                : 'border-line bg-surface text-muted hover:bg-paper')
            }
            aria-pressed={onlyMyInvites}
          >
            Show only my invites
            <span className="numeric text-soft">({myAppIds.size})</span>
          </button>
          {liveStatusError && (
            <p className="text-[11px] text-muted font-medium">
              Live updates paused. Refresh the page to retry.
            </p>
          )}
        </div>
      </Panel>

      {/* Applications table — A&E grid, clean status (no colored pills/dots),
          tabular-nums. One explicit template drives head + rows so the
          columns line up exactly (master-portfolio pattern). */}
      <Panel>
        <PanelHeader
          title="Applications"
          action={<span className="numeric text-[11px] text-soft">{rows.length} total</span>}
        />
        {filtered.length === 0 ? (
          <p className="px-5 py-6 text-sm text-soft">No {spec.name} applications match.</p>
        ) : (
          <div className="overflow-x-auto">
            <div className="min-w-[820px]">
              <div
                className={`${APP_COLS} py-3 text-[11px] uppercase tracking-[0.08em] font-medium text-muted border-b border-line2`}
              >
                <div>Customer</div>
                <div className="text-right">Amount</div>
                <div className="text-right">Credit</div>
                <div>Lender</div>
                <div>Status</div>
                <div>Live tracking</div>
                <div className="text-right">Date</div>
              </div>
              {filtered.map((a) => {
                const live = liveStatusById[a.id];
                return (
                  <button
                    key={a.id}
                    type="button"
                    onClick={() => router.push(`/v/${spec.slug}/applications/${a.id}`)}
                    className={`${APP_COLS} w-full py-3 text-left text-[12px] border-b border-line2 last:border-b-0 hover:bg-paper/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-border-focus`}
                  >
                    {/* CUSTOMER */}
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        {myAppIds.has(a.id) && (
                          <span
                            className="shrink-0 text-[10px] font-semibold uppercase tracking-[0.08em] text-blue-500"
                            title="You sent this consumer the financing link"
                          >
                            Yours
                          </span>
                        )}
                        <span className="truncate text-[12.5px] font-medium text-ink">
                          {a.customer}
                        </span>
                      </div>
                      <span className="block truncate text-[11px] text-muted">
                        {a.customerEmail}
                      </span>
                    </div>
                    {/* AMOUNT */}
                    <div className="numeric text-right font-semibold text-ink">
                      <Money cents={a.amountCents} noFractions />
                    </div>
                    {/* CREDIT */}
                    <div className="numeric text-right text-ink2">{a.fico}</div>
                    {/* LENDER */}
                    <div className="truncate text-ink2">{a.lender}</div>
                    {/* STATUS — text only, no pill. */}
                    <div className="text-ink2">{STATUS_LABEL[a.status]}</div>
                    {/* LIVE TRACKING — clean text, no colored pill. */}
                    <div className="min-w-0">
                      {live ? (
                        <span className="flex items-center gap-1.5">
                          <span className="truncate text-ink2">
                            {LIVE_STATUS_LABEL[live.status]}
                          </span>
                          <span className="numeric shrink-0 text-[10px] text-soft">
                            {timeAgoShort(live.lastUpdatedAt)}
                          </span>
                        </span>
                      ) : (
                        <span className="text-soft">waiting</span>
                      )}
                    </div>
                    {/* DATE */}
                    <div className="numeric text-right text-muted">{a.date}</div>
                  </button>
                );
              })}
            </div>
          </div>
        )}
      </Panel>

      {toast && (
        <div className="fixed bottom-6 left-1/2 -translate-x-1/2 z-50 rounded-lg border border-line bg-ink text-white px-4 py-2 text-[12px] shadow-lg">
          {toast}
        </div>
      )}
    </div>
  );
}

/* One explicit grid template so HEAD + ROW cells stay in lockstep
   (master-portfolio pattern). */
const APP_COLS =
  'grid items-center gap-4 grid-cols-[minmax(0,1.4fr)_110px_72px_minmax(0,0.9fr)_96px_minmax(0,1fr)_92px] px-5';
