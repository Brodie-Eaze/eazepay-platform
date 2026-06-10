'use client';
import { useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { useParams, notFound } from 'next/navigation';
import { findPartner, applicationsForPartner } from '../../../lib/master-data';
import {
  readSubmittedAppsForPartner,
  type SubmittedApp,
} from '../../../lib/submitted-applications';
import { PageBody, ChevronDownIcon } from '@eazepay/ui/web';
import { Panel, PanelHeader, PanelBody, KpiTile } from '../../../components/ae-panel';

/**
 * Partner Account — direct port of Lovable's "click a partner from
 * All Applications" drill view.
 *
 *   ← Back to All Partners
 *   PARTNER ACCOUNT eyebrow
 *   Partner name h1 · email · phone · industry
 *
 *   Status filter pills (text-only segmented, counts inline):
 *     [All · N] · [Funded · N] · [Approved · N] · [Declined · N] · [Submitted · N]
 *
 *   3 KPI tiles (A&E KpiTile, no icons): TOTAL APPS · FUNDED · FUNDED VOL.
 *   — the per-status counts live on the filter pills, so dedicated
 *   APPROVED/DECLINED/SUBMITTED tiles would be pure duplication.
 *
 *   "Finance Applications (N)" table:
 *     ID · CLIENT · PRODUCT · AMOUNT · STATUS · DATE
 *   Clicking a row expands inline showing:
 *     CLIENT NAME · LOAN AMOUNT · LOAN TERM · INTEREST RATE
 *     CREDIT SCORE · PURPOSE · PRODUCT · DATE SUBMITTED
 *
 *   Pagination: Showing 1–10 of N · [Prev] [Next]
 */

type Status = 'All' | 'Funded' | 'Approved' | 'Declined' | 'Submitted';
const STATUSES: Status[] = ['All', 'Funded', 'Approved', 'Declined', 'Submitted'];

interface AppRow {
  id: string;
  client: string;
  product: 'MedPay' | 'TradePay' | 'CoachPay';
  amount: number;
  status: Exclude<Status, 'All'>;
  date: string;
  detail: {
    loanTerm: string;
    interestRate: string;
    creditScore: number;
    purpose: string;
    dateSubmitted: string;
  };
}

interface PartnerInfo {
  id: string;
  name: string;
  email: string;
  phone: string;
  industry: string;
  product: 'MedPay' | 'TradePay' | 'CoachPay' | 'Multi-brand';
  apps: AppRow[];
}

const PARTNERS: Record<string, PartnerInfo> = {
  premier: {
    id: 'premier',
    name: 'Premier Coaching Group',
    email: 'sarah@premiercoaching.com',
    phone: '(305) 555-0101',
    industry: 'Coaching',
    product: 'CoachPay',
    apps: [
      {
        id: 'FA-1001',
        client: 'John Martinez',
        product: 'CoachPay',
        amount: 45_000,
        status: 'Funded',
        date: '2026-03-05',
        detail: {
          loanTerm: '24 months',
          interestRate: '8.5%',
          creditScore: 720,
          purpose: 'Business expansion',
          dateSubmitted: '2026-03-05',
        },
      },
      {
        id: 'FA-1002',
        client: 'Lisa Chen',
        product: 'CoachPay',
        amount: 32_000,
        status: 'Funded',
        date: '2026-03-04',
        detail: {
          loanTerm: '36 months',
          interestRate: '9.2%',
          creditScore: 695,
          purpose: 'Coaching program',
          dateSubmitted: '2026-03-04',
        },
      },
      {
        id: 'FA-1003',
        client: 'Robert Davis',
        product: 'CoachPay',
        amount: 78_000,
        status: 'Approved',
        date: '2026-03-03',
        detail: {
          loanTerm: '60 months',
          interestRate: '7.9%',
          creditScore: 745,
          purpose: 'Bootcamp series',
          dateSubmitted: '2026-03-03',
        },
      },
      {
        id: 'FA-1004',
        client: 'Emily Watson',
        product: 'CoachPay',
        amount: 25_000,
        status: 'Submitted',
        date: '2026-03-07',
        detail: {
          loanTerm: '24 months',
          interestRate: '—',
          creditScore: 680,
          purpose: 'Certification',
          dateSubmitted: '2026-03-07',
        },
      },
      {
        id: 'FA-1005',
        client: 'Michael Brown',
        product: 'CoachPay',
        amount: 52_000,
        status: 'Funded',
        date: '2026-02-28',
        detail: {
          loanTerm: '48 months',
          interestRate: '8.7%',
          creditScore: 710,
          purpose: 'Career programs',
          dateSubmitted: '2026-02-28',
        },
      },
      {
        id: 'FA-1006',
        client: 'Amanda Torres',
        product: 'CoachPay',
        amount: 18_000,
        status: 'Submitted',
        date: '2026-03-06',
        detail: {
          loanTerm: '24 months',
          interestRate: '—',
          creditScore: 655,
          purpose: 'Coaching',
          dateSubmitted: '2026-03-06',
        },
      },
      {
        id: 'FA-1007',
        client: 'David Kim',
        product: 'CoachPay',
        amount: 65_000,
        status: 'Approved',
        date: '2026-03-02',
        detail: {
          loanTerm: '48 months',
          interestRate: '8.1%',
          creditScore: 730,
          purpose: 'Bootcamp',
          dateSubmitted: '2026-03-02',
        },
      },
      {
        id: 'FA-1008',
        client: 'Rachel Green',
        product: 'CoachPay',
        amount: 40_000,
        status: 'Funded',
        date: '2026-02-25',
        detail: {
          loanTerm: '36 months',
          interestRate: '8.6%',
          creditScore: 705,
          purpose: 'Coaching',
          dateSubmitted: '2026-02-25',
        },
      },
      {
        id: 'FA-1009',
        client: 'Carlos Rivera',
        product: 'CoachPay',
        amount: 15_000,
        status: 'Declined',
        date: '2026-03-01',
        detail: {
          loanTerm: '12 months',
          interestRate: '—',
          creditScore: 580,
          purpose: 'Specialty courses',
          dateSubmitted: '2026-03-01',
        },
      },
      {
        id: 'FA-1010',
        client: 'Jessica Park',
        product: 'CoachPay',
        amount: 55_000,
        status: 'Approved',
        date: '2026-03-06',
        detail: {
          loanTerm: '60 months',
          interestRate: '7.8%',
          creditScore: 740,
          purpose: 'Executive coaching',
          dateSubmitted: '2026-03-06',
        },
      },
      {
        id: 'FA-1011',
        client: 'Tyler Hughes',
        product: 'CoachPay',
        amount: 37_000,
        status: 'Funded',
        date: '2026-02-27',
        detail: {
          loanTerm: '36 months',
          interestRate: '8.4%',
          creditScore: 715,
          purpose: 'Coaching program',
          dateSubmitted: '2026-02-27',
        },
      },
      {
        id: 'FA-1012',
        client: 'Olivia Chen',
        product: 'CoachPay',
        amount: 22_500,
        status: 'Submitted',
        date: '2026-03-08',
        detail: {
          loanTerm: '24 months',
          interestRate: '—',
          creditScore: 665,
          purpose: 'Certification',
          dateSubmitted: '2026-03-08',
        },
      },
    ],
  },
  medfirst: {
    id: 'medfirst',
    name: 'MedFirst Solutions',
    email: 'james@medfirst.com',
    phone: '(212) 555-0202',
    industry: 'Medical',
    product: 'MedPay',
    apps: Array.from({ length: 8 }).map((_, i) => ({
      id: `MA-100${i + 1}`,
      client: [
        'Maria Santos',
        'Angela White',
        'Robert Taylor',
        'David Park',
        'Robert Kim',
        'James Taylor',
        'Sarah Chen',
        'Emily Rodriguez',
      ][i]!,
      product: 'MedPay' as const,
      amount: [42_000, 28_000, 20_000, 9_500, 15_000, 6_800, 75_000, 50_000][i]!,
      status: [
        'Submitted',
        'Approved',
        'Approved',
        'Funded',
        'Funded',
        'Submitted',
        'Approved',
        'Declined',
      ][i] as Exclude<Status, 'All'>,
      date: '2026-02-15',
      detail: {
        loanTerm: '36 months',
        interestRate: '8.4%',
        creditScore: 690,
        purpose: 'Procedure financing',
        dateSubmitted: '2026-02-15',
      },
    })),
  },
  tradeforce: {
    id: 'tradeforce',
    name: 'TradeForce Pro',
    email: 'mike@tradeforce.com',
    phone: '(415) 555-0303',
    industry: 'Trades',
    product: 'TradePay',
    apps: Array.from({ length: 6 }).map((_, i) => ({
      id: `TA-100${i + 1}`,
      client: [
        'Jake Morrison',
        'Tom Bradley',
        'Carla Ruiz',
        'Sandra Lopez',
        'Lisa Chen',
        'Mike Henderson',
      ][i]!,
      product: 'TradePay' as const,
      amount: [8_500, 12_000, 22_000, 32_000, 45_000, 18_500][i]!,
      status: ['Submitted', 'Submitted', 'Declined', 'Approved', 'Funded', 'Funded'][i] as Exclude<
        Status,
        'All'
      >,
      date: '2026-02-20',
      detail: {
        loanTerm: '48 months',
        interestRate: '9.1%',
        creditScore: 680,
        purpose: 'Project financing',
        dateSubmitted: '2026-02-20',
      },
    })),
  },
  dental: {
    id: 'dental',
    name: 'Dental Care Partners',
    email: 'amy@dentalcarepartners.com',
    phone: '(310) 555-0404',
    industry: 'Dental',
    product: 'MedPay',
    apps: Array.from({ length: 4 }).map((_, i) => ({
      id: `DA-100${i + 1}`,
      client: ['Sandra Lopez', 'Aisha Khan', 'James Taylor', 'Robert Davis'][i]!,
      product: 'MedPay' as const,
      amount: [32_000, 28_000, 6_800, 81_000][i]!,
      status: ['Approved', 'Funded', 'Submitted', 'Approved'][i] as Exclude<Status, 'All'>,
      date: '2026-02-25',
      detail: {
        loanTerm: '24 months',
        interestRate: '8.9%',
        creditScore: 695,
        purpose: 'Dental implants',
        dateSubmitted: '2026-02-25',
      },
    })),
  },
};

/* A&E status pills — navy anchor for Funded, accent-soft for Approved,
 * muted greys otherwise. No dots, no value-semantic colour. */
const PILL_BASE =
  'inline-flex items-center px-2 py-0.5 rounded-md text-[11px] font-medium tracking-tight';
const STATUS_PILL: Record<Exclude<Status, 'All'>, string> = {
  Funded: `${PILL_BASE} bg-ink text-white`,
  Approved: `${PILL_BASE} bg-blue-100 text-ink`,
  Declined: `${PILL_BASE} bg-line text-ink2`,
  Submitted: `${PILL_BASE} bg-line2 text-muted`,
};

/* Table grid — explicit column tracks + gap so columns can never collide
 * (the old grid-cols-12 with no gap rendered "AMOUNTSTATUS"). Chevron
 * gets its own narrow end track. */
const APPS_GRID =
  'grid grid-cols-[110px_minmax(150px,1fr)_90px_110px_110px_90px_28px] gap-x-4 items-center';

const PAGE_SIZE = 10;
const fmt = (n: number) => `$${n.toLocaleString('en-US')}`;
const capitalize = (s: string) =>
  (s.charAt(0).toUpperCase() + s.slice(1)) as
    | 'Submitted'
    | 'Funded'
    | 'Approved'
    | 'Declined'
    | 'Submitted';

export default function PartnerAccountPage() {
  const { partnerId } = useParams<{ partnerId: string }>();
  // Bridge the two id namespaces: legacy slug ('premier') and master id ('p_atlas').
  // First try the local PARTNERS map; if that misses, synthesise a partner shell
  // from the master roster + master applications. The control-panel always
  // links here with the master id so this branch is the common path.
  let partner: PartnerInfo | undefined = PARTNERS[partnerId];
  if (!partner) {
    const master = findPartner(partnerId);
    if (master) {
      const masterApps = applicationsForPartner(master.id);
      const fakeApps: AppRow[] = masterApps.map((a, i) => ({
        id: `FA-${master.id.slice(2).toUpperCase()}-${(i + 1).toString().padStart(3, '0')}`,
        client: a.customer,
        product:
          a.product === 'med-pay' ? 'MedPay' : a.product === 'trade-pay' ? 'TradePay' : 'CoachPay',
        amount: Math.round(a.amountCents / 100),
        status: (a.status === 'in_review' ? 'Submitted' : capitalize(a.status)) as Exclude<
          Status,
          'All'
        >,
        date: a.date,
        detail: {
          loanTerm:
            a.product === 'trade-pay'
              ? '48 months'
              : a.product === 'med-pay'
                ? '36 months'
                : '24 months',
          interestRate: a.status === 'funded' || a.status === 'approved' ? '8.4%' : '—',
          creditScore: a.fico,
          purpose:
            a.product === 'med-pay'
              ? 'Procedure financing'
              : a.product === 'trade-pay'
                ? 'Home improvement project'
                : 'Coaching program',
          dateSubmitted: a.date,
        },
      }));
      partner = {
        id: master.id,
        name: master.legalName,
        email: master.email,
        phone: master.phone ?? '—',
        industry: master.niche.charAt(0).toUpperCase() + master.niche.slice(1),
        product: master.product,
        apps: fakeApps,
      };
    }
  }
  if (!partner) notFound();

  /**
   * Append consumer-submitted apps for this partner. The hardened
   * reader returns [] for an unknown partnerId, so even if a forged
   * URL hits this route with a wrong id, no rows leak across.
   *
   * Sequenced in a useEffect so the localStorage read happens client-
   * side only; the seed rows still hydrate immediately for SSR.
   */
  const [liveApps, setLiveApps] = useState<AppRow[]>([]);
  useEffect(() => {
    if (!partner) return;
    const submitted: SubmittedApp[] = readSubmittedAppsForPartner(partner.id);
    setLiveApps(
      submitted.map((s) => ({
        id: s.id,
        client: s.customer,
        product: s.brand === 'medpay' ? 'MedPay' : s.brand === 'tradepay' ? 'TradePay' : 'CoachPay',
        amount: Math.round(s.amountCents / 100),
        status: (s.status === 'in_review' ? 'Submitted' : capitalize(s.status)) as Exclude<
          Status,
          'All'
        >,
        date: s.submittedAt.slice(0, 10),
        detail: {
          loanTerm:
            s.brand === 'tradepay' ? '48 months' : s.brand === 'medpay' ? '36 months' : '24 months',
          interestRate: '—',
          creditScore:
            s.tier === 'prime_plus'
              ? 760
              : s.tier === 'prime'
                ? 720
                : s.tier === 'near_prime'
                  ? 680
                  : 620,
          purpose:
            s.brand === 'medpay'
              ? 'Procedure financing'
              : s.brand === 'tradepay'
                ? 'Home improvement project'
                : 'Coaching program',
          dateSubmitted: s.submittedAt.slice(0, 10),
        },
      })),
    );
  }, [partner?.id]);
  // Merge: newest submitted first, then the seeded historical rows.
  partner = { ...partner, apps: [...liveApps, ...partner.apps] };

  const [filter, setFilter] = useState<Status>('All');
  const [page, setPage] = useState(1);
  const [openRow, setOpenRow] = useState<string | null>(null);

  const filtered = useMemo(
    () => (filter === 'All' ? partner!.apps : partner!.apps.filter((a) => a.status === filter)),
    [filter, partner],
  );
  const totals = {
    total: partner!.apps.length,
    funded: partner!.apps.filter((a) => a.status === 'Funded').length,
    approved: partner!.apps.filter((a) => a.status === 'Approved').length,
    declined: partner!.apps.filter((a) => a.status === 'Declined').length,
    submitted: partner!.apps.filter((a) => a.status === 'Submitted').length,
    fundedVol: partner!.apps.filter((a) => a.status === 'Funded').reduce((s, a) => s + a.amount, 0),
  };
  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const slice = filtered.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);

  return (
    <div className="px-8 py-6">
      <Link
        href="/applications"
        className="inline-flex items-center gap-1 text-[12px] text-fg-muted hover:text-fg mb-3"
      >
        ← Back to All Partners
      </Link>

      <p className="text-[11px] uppercase tracking-[0.18em] font-semibold text-fg-muted">
        Partner Account
      </p>
      <h1 className="mt-1 text-fg">{partner!.name}</h1>
      <p className="mt-2 text-[13px] text-fg-muted">
        ✉ {partner!.email} &nbsp; · &nbsp; ☎ {partner!.phone} &nbsp; · &nbsp; {partner!.industry}
      </p>

      <PageBody>
        {/* Status filter — text-only segmented controls, counts inline. */}
        <div
          className="flex flex-wrap gap-1.5 mb-5"
          role="group"
          aria-label="Filter applications by status"
        >
          {STATUSES.map((label) => {
            const active = filter === label;
            const count =
              label === 'All'
                ? totals.total
                : totals[label.toLowerCase() as 'funded' | 'approved' | 'declined' | 'submitted'];
            return (
              <button
                key={label}
                type="button"
                aria-pressed={active}
                onClick={() => {
                  setFilter(label);
                  setPage(1);
                }}
                className={
                  'h-8 inline-flex items-center px-3 rounded-md text-[12px] font-medium tracking-tight border transition-colors duration-[120ms] ease-out focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-border-focus ' +
                  (active
                    ? 'bg-ink text-white border-ink'
                    : 'bg-surface text-ink2 border-line hover:bg-paper hover:text-ink')
                }
              >
                {label}
                <span
                  className={`numeric ml-1.5 text-[11px] ${active ? 'text-white/60' : 'text-soft'}`}
                >
                  · {count}
                </span>
              </button>
            );
          })}
        </div>

        {/* KPI strip — A&E tiles: eyebrow → big navy number → muted hint.
         * Per-status counts already live on the pills above. */}
        <div className="grid grid-cols-2 md:grid-cols-3 gap-3 mb-5">
          <KpiTile label="Total apps" value={String(totals.total)} hint="all statuses" />
          <KpiTile
            label="Funded"
            value={String(totals.funded)}
            hint={
              totals.total > 0
                ? `${Math.round((totals.funded / totals.total) * 100)}% of book`
                : 'no applications yet'
            }
          />
          <KpiTile
            label="Funded vol."
            value={fmt(totals.fundedVol)}
            hint="sum of funded principal"
          />
        </div>

        <Panel>
          <PanelHeader
            title="Finance applications"
            description={`${filtered.length} ${filter === 'All' ? 'total' : filter.toLowerCase()} · click a row for full detail`}
            action={
              <span className="numeric text-[11px] text-soft">{filtered.length} shown</span>
            }
          />
          <PanelBody padded={false}>
            <div
              className="overflow-x-auto"
              role="region"
              aria-label="Finance applications"
              tabIndex={0}
            >
              <div className="min-w-[760px]">
                <div
                  className={`${APPS_GRID} px-5 py-3 text-[11px] uppercase tracking-[0.08em] font-medium text-muted border-b border-line2`}
                >
                  <span>ID</span>
                  <span>Client</span>
                  <span>Product</span>
                  <span className="text-right">Amount</span>
                  <span>Status</span>
                  <span className="text-right">Date</span>
                  <span aria-hidden />
                </div>
                {slice.length === 0 ? (
                  <p className="px-5 py-10 text-center text-[13px] text-muted" role="status">
                    No {filter === 'All' ? '' : filter.toLowerCase() + ' '}applications.
                  </p>
                ) : (
                  <ul className="divide-y divide-line2">
                    {slice.map((a) => {
                      const open = openRow === a.id;
                      return (
                        <li key={a.id}>
                          <button
                            type="button"
                            onClick={() => setOpenRow(open ? null : a.id)}
                            aria-expanded={open}
                            className={`w-full ${APPS_GRID} px-5 py-3 text-left transition-colors hover:bg-paper focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-border-focus`}
                          >
                            <span className="font-mono text-[12px] text-muted truncate">
                              {a.id}
                            </span>
                            <span className="text-[13px] font-semibold text-ink truncate">
                              {a.client}
                            </span>
                            <span className="text-[12px] text-ink2">{a.product}</span>
                            <span className="numeric text-right text-[13px] font-bold tracking-tight text-ink">
                              {fmt(a.amount)}
                            </span>
                            <span>
                              <span className={STATUS_PILL[a.status]}>{a.status}</span>
                            </span>
                            <span className="numeric text-right text-[11px] text-muted">
                              {a.date}
                            </span>
                            <span className="flex justify-end text-soft">
                              <ChevronDownIcon
                                size={12}
                                className={'transition-transform ' + (open ? 'rotate-180' : '')}
                                aria-hidden
                              />
                            </span>
                          </button>
                          {open && (
                            <div className="px-5 pb-5 pt-3 grid grid-cols-2 md:grid-cols-4 gap-x-6 gap-y-3 bg-paper/60 border-t border-line2">
                              <Field k="Client Name" v={a.client} />
                              <Field k="Loan Amount" v={fmt(a.amount)} />
                              <Field k="Loan Term" v={a.detail.loanTerm} />
                              <Field k="Interest Rate" v={a.detail.interestRate} />
                              <Field k="Credit Score" v={String(a.detail.creditScore)} />
                              <Field k="Purpose" v={a.detail.purpose} />
                              <Field k="Product" v={a.product} />
                              <Field k="Date Submitted" v={a.detail.dateSubmitted} />
                            </div>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                )}

                {/* Footer — quiet pager, matches the partner-list table close. */}
                <div className="flex items-center justify-between px-5 py-3 border-t border-line2">
                  <p className="numeric text-[12px] text-muted">
                    Showing {filtered.length === 0 ? 0 : (page - 1) * PAGE_SIZE + 1}–
                    {Math.min(filtered.length, page * PAGE_SIZE)} of {filtered.length}
                  </p>
                  <div className="flex gap-1">
                    <button
                      type="button"
                      disabled={page <= 1}
                      onClick={() => setPage((p) => p - 1)}
                      className="h-7 px-2.5 text-[12px] rounded-md text-muted transition-colors duration-[120ms] ease-out hover:bg-paper hover:text-ink disabled:opacity-40 disabled:hover:bg-transparent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-border-focus"
                    >
                      Prev
                    </button>
                    <button
                      type="button"
                      disabled={page >= totalPages}
                      onClick={() => setPage((p) => p + 1)}
                      className="h-7 px-2.5 text-[12px] rounded-md text-muted transition-colors duration-[120ms] ease-out hover:bg-paper hover:text-ink disabled:opacity-40 disabled:hover:bg-transparent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-border-focus"
                    >
                      Next
                    </button>
                  </div>
                </div>
              </div>
            </div>
          </PanelBody>
        </Panel>
      </PageBody>
    </div>
  );
}

function Field({ k, v }: { k: string; v: string }) {
  return (
    <div>
      <dt className="eyebrow">{k}</dt>
      <dd className="text-[13px] text-ink mt-0.5">{v || '—'}</dd>
    </div>
  );
}
