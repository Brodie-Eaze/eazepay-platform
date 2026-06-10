'use client';
import { useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { useParams, notFound } from 'next/navigation';
import {
  PageBody,
  Button as _Button,
  StatusPill,
  Money,
  Apr,
  Tabs,
  ArrowRightIcon,
  ChevronDownIcon,
  CheckIcon,
  AlertIcon,
  ExternalIcon,
  ClockIcon,
  PhoneIcon,
  SendIcon,
  ShieldIcon,
  type ButtonVariant,
  type ButtonSize,
} from '@eazepay/ui/web';
import { Modal } from '../../../components/a11y';
import { Panel, PanelHeader, PanelBody, KpiTile, HealthBar } from '../../../components/ae-panel';
import { pushNotificationWithMasterMirror } from '../../../lib/notifications';

/* Locally-typed Button wrapper to sidestep the codebase-wide
 * upstream-Button JSX-children inference issue. */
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
  type ProductBrand,
  type Niche,
  applications as MASTER_APPS,
  applicationsForPartner,
} from '../../../lib/master-data';
import {
  computeHealthScore,
  invoiceHealthFromOverrides,
  BAND_LABEL,
} from '../../../lib/partner-health';
import type { InvoiceOverride } from '../../../lib/invoicing';
import {
  marketplaces,
  marketplaceLenders,
  partnerAccessOverrides,
  isLenderEnabledForPartner,
} from '../../../lib/marketplace-data';

/**
 * Partner detail — Master operator's single-pane control surface for one
 * partner. Seven tabs (Overview, Users & Roles, Applications, Payouts,
 * Lender Access, Activity, Settings) — all editable with optimistic
 * React state. Backend wiring lands later.
 *
 * Header is the A&E Solutions Intelligence navy hero band: eyebrow line,
 * one huge net-funded figure, and an inline KPI rail — every value is
 * already computed on this page (no invented period filtering).
 */

type TabKey =
  | 'overview'
  | 'users'
  | 'applications'
  | 'billing'
  | 'lender'
  | 'activity'
  | 'settings';

const TAB_ITEMS: Array<{ key: TabKey; label: string }> = [
  { key: 'overview', label: 'Overview' },
  { key: 'users', label: 'Users & Roles' },
  { key: 'applications', label: 'Applications' },
  { key: 'billing', label: 'Billing' },
  { key: 'lender', label: 'Lender Access' },
  { key: 'activity', label: 'Activity' },
  { key: 'settings', label: 'Settings' },
];

/* ----------------------------------------------------------------------- */
/*  Deterministic per-partner seed data                                     */
/* ----------------------------------------------------------------------- */

function hashStr(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return h;
}
function rand(seed: number): () => number {
  let s = seed || 1;
  return () => {
    s = (s * 9301 + 49297) % 233280;
    return s / 233280;
  };
}

interface UserRow {
  id: string;
  name: string;
  email: string;
  role: 'Owner' | 'Admin' | 'Operator' | 'Viewer';
  lastLoginAt: string;
}

function seedUsers(partnerId: string, partnerEmail: string): UserRow[] {
  const r = rand(hashStr(partnerId));
  const firsts = [
    'Alex',
    'Morgan',
    'Casey',
    'Jordan',
    'Riley',
    'Taylor',
    'Sam',
    'Drew',
    'Quinn',
    'Hayden',
  ];
  const lasts = [
    'Reed',
    'Park',
    'Singh',
    'Walsh',
    'Lopez',
    'Chen',
    'Khan',
    'Cole',
    'Hart',
    'Brooks',
  ];
  const owner: UserRow = {
    id: 'u_owner',
    name: 'Operator (Owner)',
    email: partnerEmail,
    role: 'Owner',
    lastLoginAt: '2026-05-14T09:12:00Z',
  };
  const extras = Math.floor(r() * 3) + 2;
  const users: UserRow[] = [owner];
  for (let i = 0; i < extras; i++) {
    const f = firsts[Math.floor(r() * firsts.length)] ?? 'Alex';
    const l = lasts[Math.floor(r() * lasts.length)] ?? 'Reed';
    const role: UserRow['role'] =
      (['Admin', 'Operator', 'Viewer', 'Operator'] as const)[Math.floor(r() * 4)] ?? 'Operator';
    users.push({
      id: `u_${partnerId}_${i}`,
      name: `${f} ${l}`,
      email: `${f.toLowerCase()}.${l.toLowerCase()}@${partnerEmail.split('@')[1] ?? 'example.com'}`,
      role,
      lastLoginAt: new Date(Date.now() - Math.floor(r() * 1000 * 60 * 60 * 24 * 30)).toISOString(),
    });
  }
  return users;
}

interface ActivityEvent {
  ts: string;
  kind: 'status' | 'user' | 'lender' | 'application' | 'payout' | 'note' | 'login';
  text: string;
  actor: string;
}

function seedActivity(partnerId: string): ActivityEvent[] {
  const r = rand(hashStr(partnerId + 'activity'));
  const out: ActivityEvent[] = [];
  const templates: Array<Omit<ActivityEvent, 'ts'>> = [
    {
      kind: 'status',
      text: 'Partner status changed: Pending → Approved',
      actor: 'brodie@amalafinance.com.au',
    },
    { kind: 'user', text: 'Invited new user as Operator', actor: 'brodie@amalafinance.com.au' },
    {
      kind: 'lender',
      text: 'Lender override added: SageHeal disabled — compliance review',
      actor: 'risk@eaze.internal',
    },
    { kind: 'application', text: 'New application submitted — TradePay $19,500', actor: 'system' },
    { kind: 'payout', text: 'Payout settled — $4,820.00 net', actor: 'system' },
    {
      kind: 'note',
      text: 'Quarterly review note added by operator',
      actor: 'brodie@amalafinance.com.au',
    },
    {
      kind: 'login',
      text: 'User signed in from 73.2.18.4 (San Francisco)',
      actor: 'sarah.park@partner.com',
    },
    {
      kind: 'application',
      text: 'Application a_004 transitioned: submitted → in_review',
      actor: 'system',
    },
    { kind: 'lender', text: 'Marketplace sync completed — 36 lenders refreshed', actor: 'system' },
    {
      kind: 'status',
      text: 'Brand assignment changed: MedPay → Multi-brand',
      actor: 'brodie@amalafinance.com.au',
    },
    { kind: 'user', text: 'Role changed: Operator → Admin', actor: 'brodie@amalafinance.com.au' },
    { kind: 'application', text: 'Application a_007 funded — $39,600', actor: 'system' },
    { kind: 'note', text: 'KYB re-verified, expires 2027-01', actor: 'compliance@eaze.internal' },
    { kind: 'payout', text: 'Payout scheduled for T+1 (2026-05-16)', actor: 'system' },
    {
      kind: 'lender',
      text: 'Kestrel Trade Finance toggled OFF for this partner',
      actor: 'brodie@amalafinance.com.au',
    },
    {
      kind: 'login',
      text: 'Master operator viewed sensitive PII field (audited)',
      actor: 'brodie@amalafinance.com.au',
    },
    { kind: 'application', text: 'Application declined — DTI > 50%', actor: 'system' },
    {
      kind: 'status',
      text: 'Commission rate adjusted: 1.4% → 1.6%',
      actor: 'brodie@amalafinance.com.au',
    },
    { kind: 'user', text: 'Removed user (Operator)', actor: 'brodie@amalafinance.com.au' },
    { kind: 'note', text: 'AAN delivery confirmed for declined applicant', actor: 'system' },
  ];
  const now = Date.now();
  for (let i = 0; i < 20; i++) {
    const tpl = templates[Math.floor(r() * templates.length)] ?? templates[0]!;
    out.push({
      ...tpl,
      ts: new Date(
        now - i * 1000 * 60 * 60 * Math.ceil(r() * 18) - Math.floor(r() * 1000 * 60 * 60 * 6),
      ).toISOString(),
    });
  }
  return out.sort((a, b) => (a.ts < b.ts ? 1 : -1));
}

interface ApplicationStub {
  id: string;
  customer: string;
  /** Real where the app comes from MASTER_APPS; synthesized rows carry a
   * deterministic placeholder so the detail panel always has a contact. */
  customerEmail: string;
  product: string;
  amount: number;
  /** Soft-pull FICO from the application row — drives the deterministic
   * offer/decline derivation in the expand panel. */
  fico: number;
  /** Selected lender at the row level (real where present). */
  lender: string;
  status: 'submitted' | 'approved' | 'funded' | 'declined' | 'in_review';
  date: string;
}
function seedApplications(partnerId: string, partnerName: string): ApplicationStub[] {
  // Pull from canonical master apps where the partner column matches; if none, synthesize.
  const real = MASTER_APPS.filter((a) =>
    a.partner.toLowerCase().includes(partnerName.split(' ')[0]!.toLowerCase()),
  )
    .slice(0, 5)
    .map((a) => ({
      id: a.id,
      customer: a.customer,
      customerEmail: a.customerEmail,
      product: a.product,
      amount: a.amountCents,
      fico: a.fico,
      lender: a.lender,
      status: a.status,
      date: a.date,
    }));
  if (real.length >= 3) return real;
  const r = rand(hashStr(partnerId + 'apps'));
  const customers = [
    'Cassidy Wren',
    'Tomas Ibarra',
    'Priya Anand',
    'Markus Hale',
    'Avery Cho',
    'Rosa Delgado',
  ];
  const products: ApplicationStub['product'][] = ['med-pay', 'trade-pay', 'coach-pay'];
  const statuses: ApplicationStub['status'][] = [
    'submitted',
    'approved',
    'funded',
    'declined',
    'in_review',
  ];
  const lenders = ['CrossRiver', 'WebBank', 'FinWise', 'LeadBank', 'CapitalOne'];
  return Array.from({ length: 5 }, (_, i) => {
    const customer = customers[Math.floor(r() * customers.length)] ?? 'Anonymous';
    return {
      id: 'a_synth_' + i,
      customer,
      customerEmail: `${customer.toLowerCase().replace(/[^a-z]/g, '.')}@inbox.test`,
      product: products[Math.floor(r() * products.length)] ?? 'med-pay',
      amount: Math.floor(r() * 50000) * 100 + 500_000,
      fico: 600 + Math.floor(r() * 180),
      lender: lenders[Math.floor(r() * lenders.length)] ?? 'CrossRiver',
      status: statuses[Math.floor(r() * statuses.length)] ?? 'submitted',
      date: new Date(Date.now() - i * 86400000 * 3).toISOString().slice(0, 10),
    };
  });
}

/* ----------------------------------------------------------------------- */
/*  Application detail — the lending-case drill-down                        */
/*                                                                          */
/*  The owner's ask: click an application → see lender, term, loan, APR,    */
/*  monthly, and the outcome (approved / funded / declined / awaiting).     */
/*                                                                          */
/*  Data provenance, matching the house honesty pattern (client-data.ts):  */
/*   • Customer name/email, amount, product, date, id, status, lender,     */
/*     FICO — REAL (off the application row) where the partner maps to      */
/*     canonical MASTER_APPS; deterministic placeholders for synthesized    */
/*     partners.                                                             */
/*   • The OFFER economics (term, APR, monthly payment) and decline         */
/*     reasons are NOT yet in the demo seed — there is no lender-API offer  */
/*     row. We derive them DETERMINISTICALLY from amount + FICO + status    */
/*     (no Math.random) and tag every derived value "sample" at the         */
/*     surface. When the offers table (lib/db/schema.ts → offers: aprBps,   */
/*     termMonths, monthlyPaymentCents, declinedReason) is wired, the       */
/*     sample tags come off with no layout change.                          */
/* ----------------------------------------------------------------------- */

type OfferDetail = {
  lender: string;
  loanCents: number;
  termMonths: number;
  /** APR in basis points to keep the rate integer-safe (offers.apr_bps). */
  aprBps: number;
  monthlyCents: number;
};

type ApplicationDetail =
  | { kind: 'offer'; offer: OfferDetail }
  | { kind: 'declined'; reasons: string[] }
  | { kind: 'pending' };

/** Same decline-reason set used elsewhere in the app (activity feed,
 * onboarding) — credit score / DTI / income thresholds. */
const DECLINE_REASONS = [
  'Credit score below program minimum',
  'Debt-to-income ratio exceeds 50%',
  'Insufficient verifiable income',
  'Thin credit file — fewer than 3 tradelines',
] as const;

/** Amortized monthly payment in integer cents — standard annuity formula,
 * APR in bps. Deterministic; no rounding drift beyond the final cent. */
function monthlyPaymentCents(principalCents: number, aprBps: number, termMonths: number): number {
  const monthlyRate = aprBps / 10_000 / 12;
  if (monthlyRate === 0) return Math.round(principalCents / termMonths);
  const factor = Math.pow(1 + monthlyRate, termMonths);
  return Math.round((principalCents * monthlyRate * factor) / (factor - 1));
}

/**
 * Derive the outcome detail for one application. Pure + deterministic:
 * same input row always yields the same offer/decline, so the panel is
 * stable across renders and safe to memoize.
 */
function deriveApplicationDetail(a: ApplicationStub): ApplicationDetail {
  if (a.status === 'approved' || a.status === 'funded') {
    // Risk-priced APR: better FICO → lower rate. Banded, integer bps.
    const aprBps = a.fico >= 740 ? 1199 : a.fico >= 700 ? 1599 : a.fico >= 660 ? 1999 : 2499;
    // Term scales with ticket size — bigger loans amortize longer.
    const termMonths = a.amount >= 30_000_00 ? 60 : a.amount >= 15_000_00 ? 48 : 36;
    return {
      kind: 'offer',
      offer: {
        lender: a.lender,
        loanCents: a.amount,
        termMonths,
        aprBps,
        monthlyCents: monthlyPaymentCents(a.amount, aprBps, termMonths),
      },
    };
  }
  if (a.status === 'declined') {
    // Pick reasons deterministically from FICO/ticket — never random.
    const reasons: string[] = [];
    if (a.fico < 660) reasons.push(DECLINE_REASONS[0]);
    if (a.amount >= 25_000_00) reasons.push(DECLINE_REASONS[1]);
    reasons.push(a.amount >= 25_000_00 ? DECLINE_REASONS[2] : DECLINE_REASONS[3]);
    // Guarantee at least one reason even for an edge-case row.
    return { kind: 'declined', reasons: reasons.length ? reasons : [DECLINE_REASONS[0]] };
  }
  return { kind: 'pending' };
}

interface PayoutStub {
  id: string;
  date: string;
  grossCents: number;
  feeCents: number;
  netCents: number;
  status: 'pending' | 'settled' | 'paid';
}
function seedPayouts(partnerId: string): PayoutStub[] {
  const r = rand(hashStr(partnerId + 'payouts'));
  return Array.from({ length: 5 }, (_, i) => {
    const gross = Math.floor(r() * 200000) * 100 + 200_000;
    const fee = Math.floor(gross * 0.022);
    return {
      id: 'po_' + partnerId.slice(2) + '_' + i,
      date: new Date(Date.now() - i * 86400000 * 7).toISOString().slice(0, 10),
      grossCents: gross,
      feeCents: fee,
      netCents: gross - fee,
      status: (['paid', 'settled', 'pending'] as const)[Math.min(i, 2)] ?? 'pending',
    };
  });
}

/* ----------------------------------------------------------------------- */
/*  Page                                                                    */
/* ----------------------------------------------------------------------- */

// Synthetic placeholder used to keep the useState initializer total
// when no partner matches the route. The component short-circuits to
// notFound() immediately after the hooks block, so this seed never
// reaches the rendered surface.
const PLACEHOLDER_PARTNER = {
  id: '',
  legalName: '',
  email: 'placeholder@example.com',
  phone: '',
  niche: '',
  product: 'MedPay' as ProductBrand,
};

/** '2026-04-02' → '04/02/2026' for the hero eyebrow. */
function fmtApprovedOn(iso?: string): string | null {
  if (!iso) return null;
  const [y, m, d] = iso.split('-');
  if (!y || !m || !d) return null;
  return `${m}/${d}/${y}`;
}

/** Ghost button on the navy hero band — compact, to sit in the top-right rail. */
const HERO_BTN =
  'inline-flex items-center gap-1.5 text-[11px] px-2.5 py-1 rounded-md border border-white/15 text-white/85 transition hover:bg-white/10 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/60';

function HeroKpi({ label, value, hint }: { label: string; value: React.ReactNode; hint?: string }) {
  return (
    <div>
      <p className="text-[10px] font-medium uppercase tracking-[0.12em] text-white/45">{label}</p>
      <p className="numeric mt-0.5 text-[15px] font-semibold tracking-tight text-white">{value}</p>
      {hint && <p className="mt-px text-[10px] leading-tight text-white/40">{hint}</p>}
    </div>
  );
}

export default function PartnerDetailPage() {
  const params = useParams<{ partnerId: string }>();
  const partnerId = params?.partnerId;
  const base = MASTER_PARTNERS.find((p) => p.id === partnerId);

  // Hooks must run unconditionally to keep the call order stable across
  // renders. We use a synthetic placeholder when the partner row isn't
  // found and short-circuit to `notFound()` below the hooks block.
  const safeBase = base ?? PLACEHOLDER_PARTNER;

  const [tab, setTab] = useState<TabKey>('overview');
  const [toast, setToast] = useState<string | null>(null);
  const [partner, setPartner] = useState(() => ({
    legalName: safeBase.legalName,
    contactName: 'Operator (Owner)',
    email: safeBase.email,
    phone: safeBase.phone ?? '',
    website: 'https://' + safeBase.email.split('@')[1],
    addressLine: '500 Market St',
    city: 'San Francisco',
    state: 'CA',
    zip: '94104',
    ein: '00-' + (1000000 + (hashStr(safeBase.id) % 8999999)),
    structure: 'LLC',
    yearFounded: 2018 + (hashStr(safeBase.id) % 6),
    monthlyRevenueRange: '$100K – $500K',
    niche: safeBase.niche,
    status: 'Approved' as 'Approved' | 'Pending' | 'Suspended',
    brand: safeBase.product,
    commissionPct: 1.6,
    payoutSchedule: 'T+1' as 'T+1' | 'T+2' | 'Weekly',
    notes: '',
  }));

  /* Health chip inputs — reference date captured once per mount; invoice
   * overrides are localStorage-only so they hydrate post-mount (server and
   * first client render both see {} ⇒ no hydration mismatch). The score
   * takes the LIVE partner.status so Suspend/Reactivate drags the chip
   * immediately. */
  const [healthAsOf] = useState(() => new Date());
  const [healthOverrides, setHealthOverrides] = useState<Record<string, InvoiceOverride>>({});
  useEffect(() => {
    setHealthOverrides(readInvoiceOverrides());
  }, []);
  const health = useMemo(
    () =>
      base
        ? computeHealthScore(base, {
            uiStatus: partner.status,
            applications: applicationsForPartner(base.id),
            invoices: invoiceHealthFromOverrides(healthOverrides, base.id),
            asOf: healthAsOf,
          })
        : null,
    [base, partner.status, healthOverrides, healthAsOf],
  );

  if (!base) return notFound();

  function flash(msg: string) {
    setToast(msg);
    setTimeout(() => setToast(null), 3000);
  }

  /* Hero KPI inputs — every figure is already on this page (roster row,
   * application rows, live settings state). No invented period filtering:
   * the page has no period state, so there is no period selector. */
  const decidedApps = applicationsForPartner(base.id).filter(
    (a) => a.status === 'approved' || a.status === 'funded' || a.status === 'declined',
  );
  const approvedApps = decidedApps.filter((a) => a.status !== 'declined').length;
  const approvalRate =
    decidedApps.length > 0 ? `${Math.round((approvedApps / decidedApps.length) * 100)}%` : '—';
  const avgDealCents = base.fundedCount > 0 ? Math.round(base.netCents / base.fundedCount) : null;
  const approvedOn = fmtApprovedOn(base.approvedOn);
  const heroEyebrow = [
    'Partner',
    partner.brand,
    partner.niche,
    approvedOn ? `Approved ${approvedOn}` : partner.status,
  ]
    .join(' · ')
    .toUpperCase();

  return (
    <>
      <div className="px-4 sm:px-7 pt-5">
        {/* Breadcrumbs */}
        <nav
          aria-label="Breadcrumb"
          className="flex items-center gap-1.5 text-[10px] uppercase tracking-[0.1em] text-muted font-semibold mb-3 flex-wrap"
        >
          <span>Master</span>
          <span className="text-soft" aria-hidden>
            /
          </span>
          <Link
            href="/control-panel"
            className="hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-border-focus rounded-sm"
          >
            Control Panel
          </Link>
          <span className="text-soft" aria-hidden>
            /
          </span>
          <span aria-current="page">{partner.legalName}</span>
        </nav>

        {/* Navy hero band — compact A&E mission-control signature, matched to
            the Command Center HeroBand (px-5 py-4, eyebrow, one blue-sheen
            number, hairline KPI rail). Single-partner static — no period. */}
        <section className="relative overflow-hidden rounded-xl border border-ink2 bg-gradient-to-br from-[#0B1220] via-[#111d34] to-[#0F172A] px-5 py-4 text-white">
          {/* ambient grid */}
          <div
            aria-hidden
            className="pointer-events-none absolute inset-0 opacity-[0.05]"
            style={{
              backgroundImage:
                'linear-gradient(rgba(255,255,255,0.4) 1px, transparent 1px), linear-gradient(90deg, rgba(255,255,255,0.4) 1px, transparent 1px)',
              backgroundSize: '34px 34px',
            }}
          />
          {/* glow blob */}
          <div
            aria-hidden
            className="pointer-events-none absolute -right-20 -top-24 h-[260px] w-[260px] rounded-full opacity-20"
            style={{
              background:
                'radial-gradient(circle, rgba(96,165,250,0.7) 0%, rgba(96,165,250,0) 70%)',
            }}
          />
          <div className="relative">
            {/* Top row — headline block (left) + operator actions (right). */}
            <div className="flex items-start justify-between gap-4 flex-wrap">
              <div className="min-w-0">
                <p className="text-[10px] font-semibold uppercase tracking-[0.16em] text-white/45">
                  {heroEyebrow}
                </p>
                <p className="mt-1 flex items-center gap-2 flex-wrap">
                  <span className="text-[12px] font-semibold tracking-tight text-white/85">
                    {partner.legalName}
                  </span>
                  <span
                    className={`inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-medium tracking-tight ${
                      partner.status === 'Approved'
                        ? 'bg-white/10 text-white'
                        : 'bg-white/10 text-white/55'
                    }`}
                  >
                    {partner.status}
                  </span>
                </p>
                {/* The headline number — white→light-blue sheen so it reads
                    premium instead of flat, smaller than before (text-[27px]). */}
                <p className="numeric mt-1.5 bg-gradient-to-b from-white to-[#93C5FD] bg-clip-text text-[27px] font-bold leading-none tracking-tight text-transparent">
                  <Money cents={base.netCents} noFractions />
                </p>
                <p className="mt-1 text-[11px] text-white/40">
                  net funded · all-time — {partner.email} ·{' '}
                  {partner.phone || 'no phone on file'} · partner id {base.id}
                </p>
              </div>
              <div className="shrink-0 flex items-center gap-1.5 flex-wrap justify-end">
                {partner.status !== 'Suspended' ? (
                  <button
                    type="button"
                    className={HERO_BTN}
                    onClick={() => {
                      setPartner((p) => ({ ...p, status: 'Suspended' }));
                      flash('Partner suspended');
                    }}
                  >
                    <AlertIcon size={12} aria-hidden /> Suspend
                  </button>
                ) : (
                  <button
                    type="button"
                    className={HERO_BTN}
                    onClick={() => {
                      setPartner((p) => ({ ...p, status: 'Approved' }));
                      flash('Partner reactivated');
                    }}
                  >
                    <CheckIcon size={12} aria-hidden /> Reactivate
                  </button>
                )}
                <button
                  type="button"
                  className={HERO_BTN}
                  onClick={() => flash('Impersonation token issued (audited)')}
                >
                  <ShieldIcon size={12} aria-hidden /> View as partner
                </button>
                <button
                  type="button"
                  className={HERO_BTN}
                  onClick={() => flash(`Email drafted to ${partner.email}`)}
                >
                  <SendIcon size={12} aria-hidden /> Email
                </button>
                {partner.phone && (
                  <button
                    type="button"
                    className={HERO_BTN}
                    onClick={() => flash(`Calling ${partner.phone}`)}
                  >
                    <PhoneIcon size={12} aria-hidden /> Phone
                  </button>
                )}
              </div>
            </div>

            {/* KPI rail — real figures only, hairline-separated like HeroBand. */}
            <div className="mt-4 grid grid-cols-2 gap-x-6 gap-y-3 border-t border-white/10 pt-3 md:grid-cols-3 lg:grid-cols-6">
              <HeroKpi
                label="Funded deals"
                value={String(base.fundedCount)}
                hint="all-time count"
              />
              <HeroKpi
                label="Approval rate"
                value={approvalRate}
                hint={
                  decidedApps.length > 0
                    ? `${approvedApps}/${decidedApps.length} decided`
                    : 'no decided apps'
                }
              />
              <HeroKpi
                label="Avg deal"
                value={avgDealCents !== null ? <Money cents={avgDealCents} compact /> : '—'}
                hint="net per funded deal"
              />
              <HeroKpi
                label="Commission"
                value={`${partner.commissionPct}%`}
                hint="platform fee"
              />
              <HeroKpi
                label="Payouts"
                value={partner.payoutSchedule}
                hint="settlement cadence"
              />
              {health && (
                <HeroKpi
                  label="Health"
                  value={`${health.score}/100`}
                  hint={BAND_LABEL[health.band]}
                />
              )}
            </div>
          </div>
        </section>

        {/* Health chip — A&E score bar + reasons line, navy/accent only. */}
        {health && (
          <div className="mt-3 mb-1 flex flex-wrap items-center gap-x-3 gap-y-1">
            <span title={health.reasons[0] ?? 'No active risk factors'}>
              <HealthBar score={health.score} band={health.band} width="w-28" />
            </span>
            <span className="text-[11px] text-muted">
              <span className="font-semibold text-ink">{BAND_LABEL[health.band]}</span>
              {health.reasons.length > 0 && <> — {health.reasons.join(' · ')}</>}
            </span>
          </div>
        )}

        <Tabs
          label="Partner sections"
          items={TAB_ITEMS.map((t) => ({ key: t.key, label: t.label }))}
          active={tab}
          onChange={(k: string) => setTab(k as TabKey)}
          className="mt-2 border-line"
        />
      </div>

      <PageBody className="pt-5">
        <div role="tabpanel" id={`tabpanel-${tab}`} aria-labelledby={`tab-${tab}`}>
          {tab === 'overview' && (
            <OverviewTab
              partner={partner}
              setPartner={setPartner}
              flash={flash}
              partnerId={base.id}
            />
          )}
          {tab === 'users' && <UsersTab partnerId={base.id} email={base.email} flash={flash} />}
          {tab === 'applications' && (
            <ApplicationsTab partnerId={base.id} partnerName={base.legalName} />
          )}
          {tab === 'billing' && (
            <BillingTab
              partnerId={base.id}
              partnerName={base.legalName}
              partnerEmail={base.email}
              flash={flash}
            />
          )}
          {tab === 'lender' && <LenderAccessTab partnerId={base.id} flash={flash} />}
          {tab === 'activity' && <ActivityTab partnerId={base.id} />}
          {tab === 'settings' && (
            <SettingsTab
              partner={partner}
              setPartner={setPartner}
              partnerId={base.id}
              flash={flash}
            />
          )}
        </div>
      </PageBody>

      {toast && <Toast message={toast} />}
    </>
  );
}

/* ----------------------------------------------------------------------- */
/*  Tab: Overview                                                           */
/* ----------------------------------------------------------------------- */

function OverviewTab({
  partner,
  setPartner,
  flash,
  partnerId,
}: {
  partner: ReturnType<typeof useState<any>>[0];
  setPartner: ReturnType<typeof useState<any>>[1];
  flash: (m: string) => void;
  partnerId: string;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(partner);

  function startEdit() {
    setDraft(partner);
    setEditing(true);
  }
  function save() {
    setPartner(draft);
    setEditing(false);
    flash('Partner profile saved');
  }
  function cancel() {
    setDraft(partner);
    setEditing(false);
  }

  return (
    <div className="grid grid-cols-1 xl:grid-cols-3 gap-4">
      {/* Profile spans the main column; Send-a-message rides the right rail. */}
      <div className="xl:col-span-2">
        <Panel>
      <PanelHeader
        title="Partner profile"
        action={
          editing ? (
            <div className="flex gap-2">
              <Button size="sm" variant="secondary" onClick={cancel}>
                Cancel
              </Button>
              <Button size="sm" variant="primary" onClick={save}>
                Save changes
              </Button>
            </div>
          ) : (
            <Button size="sm" variant="secondary" onClick={startEdit}>
              Edit
            </Button>
          )
        }
      />
      <PanelBody>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-x-8 gap-y-4">
          <ProfileField
            label="Legal name"
            value={draft.legalName}
            editing={editing}
            onChange={(v) => setDraft({ ...draft, legalName: v })}
          />
          <ProfileField
            label="Contact name"
            value={draft.contactName}
            editing={editing}
            onChange={(v) => setDraft({ ...draft, contactName: v })}
          />
          <ProfileField
            label="Email"
            value={draft.email}
            editing={editing}
            onChange={(v) => setDraft({ ...draft, email: v })}
          />
          <ProfileField
            label="Phone"
            value={draft.phone}
            editing={editing}
            onChange={(v) => setDraft({ ...draft, phone: v })}
          />
          <ProfileField
            label="Website"
            value={draft.website}
            editing={editing}
            onChange={(v) => setDraft({ ...draft, website: v })}
          />
          <ProfileField
            label="EIN"
            value={draft.ein}
            editing={editing}
            onChange={(v) => setDraft({ ...draft, ein: v })}
          />
          <ProfileField
            label="Address"
            value={draft.addressLine}
            editing={editing}
            onChange={(v) => setDraft({ ...draft, addressLine: v })}
          />
          <div className="grid grid-cols-3 gap-3">
            <ProfileField
              label="City"
              value={draft.city}
              editing={editing}
              onChange={(v) => setDraft({ ...draft, city: v })}
            />
            <ProfileField
              label="State"
              value={draft.state}
              editing={editing}
              onChange={(v) => setDraft({ ...draft, state: v })}
            />
            <ProfileField
              label="ZIP"
              value={draft.zip}
              editing={editing}
              onChange={(v) => setDraft({ ...draft, zip: v })}
            />
          </div>
          <ProfileField
            label="Business structure"
            value={draft.structure}
            editing={editing}
            onChange={(v) => setDraft({ ...draft, structure: v })}
            options={['LLC', 'C-Corp', 'S-Corp', 'Sole Proprietor', 'Partnership']}
          />
          <ProfileField
            label="Year founded"
            value={String(draft.yearFounded)}
            editing={editing}
            onChange={(v) => setDraft({ ...draft, yearFounded: Number(v) || draft.yearFounded })}
          />
          <ProfileField
            label="Monthly revenue range"
            value={draft.monthlyRevenueRange}
            editing={editing}
            onChange={(v) => setDraft({ ...draft, monthlyRevenueRange: v })}
            options={[
              '< $10K',
              '$10K – $50K',
              '$50K – $100K',
              '$100K – $500K',
              '$500K – $1M',
              '$1M+',
            ]}
          />
          <ProfileField
            label="Niche"
            value={draft.niche}
            editing={editing}
            onChange={(v) => setDraft({ ...draft, niche: v as Niche })}
            options={['medical', 'trades', 'coaching', 'dental', 'consumer']}
          />
        </div>
      </PanelBody>
        </Panel>
      </div>

      {/* Right rail — operator → merchant comms. */}
      <div className="space-y-4">
        <SendMessageCard partnerId={partnerId} partner={partner} flash={flash} />
      </div>
    </div>
  );
}

/* ----------------------------------------------------------------------- */
/*  Overview right-rail: Send a message (Email · SMS · Push)               */
/* ----------------------------------------------------------------------- */

/**
 * Operator → merchant composer. Mirrors the onboarding-pipeline "Send a
 * message" card structure 1:1 (navy channel pills, templates list, single
 * Send button), but adds a third channel — PUSH — which is only valid here
 * because this merchant has a LIVE partner portal (the onboarding business
 * does not). The three channels route differently:
 *
 *   EMAIL → Resend transactional send                       (TODO: wire)
 *   SMS   → Twilio programmable SMS                          (TODO: wire)
 *   PUSH  → in-portal: lights the merchant's NotificationBell
 *           (red-bubble unread) AND emails them              (bell: LIVE,
 *           email leg: TODO via Resend)
 *
 * Honesty rule: Email/SMS have no backend yet, so the button does NOT fake
 * a "Sent ✓". It renders an explicit "Queued — wiring pending" result with
 * the relevant TODO. PUSH is the one channel that genuinely does something
 * today: it writes to the per-merchant notification store
 * (pushNotificationWithMasterMirror) so the merchant's bell really lights,
 * and the master operator's bell gets the mirror — exactly the model the
 * NotificationBell already reads. The companion email leg is still TODO.
 *
 * ── WIRING TODOs (3) ──────────────────────────────────────────────────
 *   1. EMAIL  → POST /v1/messages/email   → Resend (templates + audit log)
 *   2. SMS    → POST /v1/messages/sms     → Twilio (E.164 + opt-out check)
 *   3. PUSH   → keep the in-portal bell write (live), but add the email
 *              fan-out leg via the same Resend path as #1, and replace the
 *              localStorage store with POST /v1/notifications when the BFF
 *              lands (NotificationBell read surface stays unchanged).
 */
type SendChannel = 'email' | 'sms' | 'push';

function SendMessageCard({
  partnerId,
  partner,
  flash,
}: {
  partnerId: string;
  partner: any;
  flash: (m: string) => void;
}) {
  const [channel, setChannel] = useState<SendChannel>('email');
  const [subject, setSubject] = useState('');
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [result, setResult] = useState<{ tone: 'queued' | 'pushed'; text: string } | null>(null);

  // Operator → merchant templates. Each populates the composer on click —
  // EMAIL fills subject + body, PUSH fills title + body, SMS fills body.
  const templates: Array<{ label: string; subject: string; title: string; body: string }> = [
    {
      label: 'Application update',
      subject: 'Update on your application',
      title: 'Application update',
      body: `Hi ${partner.contactName} — there's an update on one of your applications. Sign in to your ${partner.brand} portal to review the latest status.`,
    },
    {
      label: 'Document needed',
      subject: 'Action needed: document required',
      title: 'Document required',
      body: `We need one more document to keep your application moving. Please upload it in your ${partner.brand} portal at your earliest convenience.`,
    },
    {
      label: 'Welcome / portal access',
      subject: `Welcome to ${partner.brand} — your portal is ready`,
      title: 'Your portal is ready',
      body: `Welcome aboard, ${partner.contactName}. Your ${partner.brand} partner portal is live — sign in to submit applications, track funding, and manage your team.`,
    },
  ];

  function applyTemplate(t: (typeof templates)[number]) {
    setSubject(t.subject);
    setTitle(t.title);
    setBody(t.body);
    setResult(null);
  }

  const canSend =
    body.trim().length > 0 &&
    (channel !== 'email' || subject.trim().length > 0) &&
    (channel !== 'push' || title.trim().length > 0);

  function send(e: React.FormEvent) {
    e.preventDefault();
    if (!canSend) return;

    if (channel === 'push') {
      // LIVE today: write to this merchant's notification store. The
      // merchant's NotificationBell (recipient=<partnerId>) picks this up
      // on its next 5s poll / storage event and lights the red bubble. The
      // master mirror also drops into the operator's own bell.
      pushNotificationWithMasterMirror({
        recipient: partnerId,
        kind: 'system',
        title: title.trim(),
        body: body.trim(),
        masterTitle: `Push sent to ${partner.legalName}: ${title.trim()}`,
      });
      // TODO(email-leg): also send the companion email via Resend (#1/#3).
      setResult({
        tone: 'pushed',
        text: `Push delivered to ${partner.legalName}'s portal bell. Companion email — wiring pending (Resend).`,
      });
      flash('Push sent to partner portal');
    } else {
      // EMAIL / SMS have no transport wired yet. Be honest: queue it,
      // label it, and surface the exact TODO. Never fake a real send.
      setResult({
        tone: 'queued',
        text:
          channel === 'email'
            ? 'Queued — email transport wiring pending (Resend). Nothing sent yet.'
            : 'Queued — SMS transport wiring pending (Twilio). Nothing sent yet.',
      });
      flash(`${channel.toUpperCase()} queued — wiring pending`);
    }

    setSubject('');
    setTitle('');
    setBody('');
  }

  const INPUT =
    'w-full h-9 rounded-md border border-line bg-surface px-3 text-[13px] outline-none focus-visible:ring-2 focus-visible:ring-border-focus focus-visible:border-soft';

  return (
    <Panel>
      {/* No description — this is a daily-use operator tool, not a page
          that needs explaining to our own team. Just the title. */}
      <PanelHeader title="Send a message" />
      <PanelBody>
        {result && (
          <div
            role="status"
            aria-live="polite"
            className="mb-3 rounded-md border border-line bg-paper px-3 py-2 text-[12px] text-ink2"
          >
            <span className="eyebrow mr-1.5 align-middle">
              {result.tone === 'pushed' ? 'Pushed' : 'Queued'}
            </span>
            {result.text}
          </div>
        )}

        {/* Channel toggle — three navy-active pills (Email · SMS · Push). */}
        <div
          className="flex gap-1 mb-3"
          role="tablist"
          aria-label="Message channel"
        >
          {(['email', 'sms', 'push'] as const).map((c) => (
            <button
              key={c}
              type="button"
              role="tab"
              aria-selected={channel === c}
              onClick={() => {
                setChannel(c);
                setResult(null);
              }}
              className={
                'flex-1 h-8 rounded-md text-[11px] uppercase tracking-[0.08em] font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-border-focus ' +
                (channel === c
                  ? 'bg-ink text-white'
                  : 'text-ink2 bg-line2 hover:bg-line')
              }
            >
              {c}
            </button>
          ))}
        </div>

        <form onSubmit={send} className="space-y-2.5">
          {channel === 'email' && (
            <label className="block">
              <span className="sr-only">Email subject</span>
              <input
                placeholder="Subject"
                value={subject}
                onChange={(e) => setSubject(e.target.value)}
                aria-label="Email subject"
                className={INPUT}
              />
            </label>
          )}
          {channel === 'push' && (
            <label className="block">
              <span className="sr-only">Push title</span>
              <input
                placeholder="Notification title"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                aria-label="Push notification title"
                className={INPUT}
              />
            </label>
          )}
          <label className="block">
            <span className="sr-only">Message body</span>
            <textarea
              placeholder={
                channel === 'push'
                  ? 'Notification body — keep under 120 characters'
                  : channel === 'sms'
                    ? '160-character SMS body'
                    : 'Email body'
              }
              value={body}
              onChange={(e) => setBody(e.target.value)}
              rows={channel === 'email' ? 5 : 3}
              aria-label="Message body"
              className="w-full rounded-md border border-line bg-surface px-3 py-2 text-[13px] outline-none focus-visible:ring-2 focus-visible:ring-border-focus focus-visible:border-soft"
            />
          </label>
          <div className="flex items-center justify-between gap-3">
            <p className="text-[10px] text-muted leading-tight">
              {channel === 'push'
                ? 'Lights their portal bell now; email leg pending.'
                : channel === 'email'
                  ? `${partner.email} · via Resend (pending).`
                  : `${partner.phone || 'no phone on file'} · via Twilio (pending).`}
            </p>
            <Button size="sm" type="submit" disabled={!canSend}>
              <SendIcon size={13} aria-hidden /> Send
            </Button>
          </div>
        </form>

        {/* Quick templates — populate the composer on click (real interaction). */}
        <div className="mt-3 pt-3 border-t border-line2">
          <p className="eyebrow mb-2">Quick templates</p>
          <ul className="space-y-1">
            {templates.map((t) => (
              <li key={t.label}>
                <button
                  type="button"
                  onClick={() => applyTemplate(t)}
                  className="text-left w-full text-[12px] text-ink2 hover:text-ink hover:bg-paper px-2 py-1 rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-border-focus"
                >
                  {t.label}
                </button>
              </li>
            ))}
          </ul>
        </div>
      </PanelBody>
    </Panel>
  );
}

function ProfileField({
  label,
  value,
  editing,
  onChange,
  options,
}: {
  label: string;
  value: string;
  editing: boolean;
  onChange: (v: string) => void;
  options?: string[];
}) {
  return (
    <div>
      <p className="eyebrow">{label}</p>
      {editing ? (
        options ? (
          <select
            value={value}
            onChange={(e) => onChange(e.target.value)}
            className="mt-1.5 w-full h-9 rounded-md border border-line bg-surface px-3 text-[13px] outline-none"
          >
            {options.map((o) => (
              <option key={o} value={o}>
                {o}
              </option>
            ))}
          </select>
        ) : (
          <input
            value={value}
            onChange={(e) => onChange(e.target.value)}
            className="mt-1.5 w-full h-9 rounded-md border border-line bg-surface px-3 text-[13px] outline-none focus:border-soft"
          />
        )
      ) : (
        <p className="mt-1.5 text-[13px] text-ink font-medium">
          {value || <span className="text-soft">—</span>}
        </p>
      )}
    </div>
  );
}

/* ----------------------------------------------------------------------- */
/*  Tab: Users & Roles                                                      */
/* ----------------------------------------------------------------------- */

/** A&E table chrome — shared by every grid-table in the tabs below.
 * gap-x-3 keeps adjacent columns from ever colliding (right-aligned
 * Amount used to butt straight into Status with zero separation). */
const TBL_HEAD =
  'grid grid-cols-12 gap-x-3 px-5 py-3 text-[11px] uppercase tracking-[0.08em] font-medium text-muted border-b border-line2';
const TBL_ROW = 'grid grid-cols-12 gap-x-3 items-center px-5 py-3 text-[12px] hover:bg-paper';

function UsersTab({
  partnerId,
  email,
  flash,
}: {
  partnerId: string;
  email: string;
  flash: (m: string) => void;
}) {
  const [users, setUsers] = useState<UserRow[]>(() => seedUsers(partnerId, email));
  const [showInvite, setShowInvite] = useState(false);
  const [removeId, setRemoveId] = useState<string | null>(null);

  function invite(u: { name: string; email: string; role: UserRow['role'] }) {
    setUsers((prev) => [
      ...prev,
      {
        id: 'u_new_' + Date.now().toString(36),
        ...u,
        lastLoginAt: '—',
      },
    ]);
    setShowInvite(false);
    flash(`User invited as ${u.role}`);
  }
  function changeRole(id: string, role: UserRow['role']) {
    setUsers((prev) => prev.map((u) => (u.id === id ? { ...u, role } : u)));
    flash(`Role updated to ${role}`);
  }
  function confirmRemove() {
    if (!removeId) return;
    setUsers((prev) => prev.filter((u) => u.id !== removeId));
    setRemoveId(null);
    flash('User removed from partner');
  }

  return (
    <>
      <Panel>
        <PanelHeader
          title={`Team members (${users.length})`}
          description="Anyone with access to this partner's portal — Owners can add users; only Master can change Owners."
          action={
            <Button size="sm" variant="primary" onClick={() => setShowInvite(true)}>
              + Add User
            </Button>
          }
        />
        <PanelBody padded={false}>
          <div className="overflow-x-auto" role="region" aria-label="Team members" tabIndex={0}>
            <div className="min-w-[640px]">
              <div className={TBL_HEAD}>
                <span className="col-span-3">Name</span>
                <span className="col-span-4">Email</span>
                <span className="col-span-2">Role</span>
                <span className="col-span-2">Last login</span>
                <span className="col-span-1 text-right">Actions</span>
              </div>
              <ul className="divide-y divide-line2" aria-label={`${users.length} team members`}>
                {users.map((u) => (
                  <li key={u.id} className={TBL_ROW}>
                    <div className="col-span-3 font-medium text-ink truncate">{u.name}</div>
                    <div className="col-span-4 text-ink2 truncate">{u.email}</div>
                    <div className="col-span-2">
                      {u.role === 'Owner' ? (
                        <span className="inline-flex items-center px-2 py-0.5 rounded-md bg-blue-100 text-ink text-[11px] font-medium tracking-tight">
                          Owner
                        </span>
                      ) : (
                        <select
                          value={u.role}
                          onChange={(e) => changeRole(u.id, e.target.value as UserRow['role'])}
                          className="h-7 rounded-md border border-line bg-surface px-2 text-[11px] outline-none"
                        >
                          <option value="Admin">Admin</option>
                          <option value="Operator">Operator</option>
                          <option value="Viewer">Viewer</option>
                        </select>
                      )}
                    </div>
                    <div className="col-span-2 numeric text-[11px] text-muted">
                      {formatRelative(u.lastLoginAt)}
                    </div>
                    <div className="col-span-1 text-right">
                      {u.role !== 'Owner' && (
                        <button
                          type="button"
                          onClick={() => setRemoveId(u.id)}
                          aria-label={`Remove ${u.name}`}
                          className="text-[11px] text-muted hover:text-ink hover:underline min-h-[36px] inline-flex items-center px-1 rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-border-focus"
                        >
                          Remove
                        </button>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            </div>
          </div>
        </PanelBody>
      </Panel>

      {showInvite && <InviteUserModal onClose={() => setShowInvite(false)} onAdd={invite} />}
      {removeId && (
        <Modal open onClose={() => setRemoveId(null)} size="sm" title="Remove user?">
          <p className="text-[13px] text-ink2">
            This will revoke {users.find((u) => u.id === removeId)?.name}&apos;s access to this
            partner immediately. They will be signed out of any active sessions.
          </p>
          <div className="flex justify-end gap-2 pt-4 border-t border-line2 mt-4">
            <Button size="sm" variant="secondary" onClick={() => setRemoveId(null)}>
              Cancel
            </Button>
            <Button size="sm" variant="danger" onClick={confirmRemove}>
              Remove user
            </Button>
          </div>
        </Modal>
      )}
    </>
  );
}

function InviteUserModal({
  onClose,
  onAdd,
}: {
  onClose: () => void;
  onAdd: (u: { name: string; email: string; role: UserRow['role'] }) => void;
}) {
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<UserRow['role']>('Operator');
  const [submitting, setSubmitting] = useState(false);
  return (
    <Modal open onClose={onClose} size="sm" title="Invite team member">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          setSubmitting(true);
          setTimeout(() => {
            onAdd({ name, email, role });
            setSubmitting(false);
          }, 250);
        }}
        className="space-y-3"
        aria-busy={submitting}
      >
        <label className="block text-[12px] font-medium text-ink2">
          <span>
            Full name
            <span className="sr-only"> (required)</span>
            <span className="text-muted ml-0.5" aria-hidden>
              *
            </span>
          </span>
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            required
            aria-required="true"
            aria-label="Full name"
            className="mt-1.5 w-full h-10 rounded-md border border-line bg-surface px-3 text-[13px] outline-none focus-visible:ring-2 focus-visible:ring-border-focus focus-visible:border-soft"
          />
        </label>
        <label className="block text-[12px] font-medium text-ink2">
          <span>
            Email
            <span className="sr-only"> (required)</span>
            <span className="text-muted ml-0.5" aria-hidden>
              *
            </span>
          </span>
          <input
            type="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            required
            aria-required="true"
            aria-label="Email"
            className="mt-1.5 w-full h-10 rounded-md border border-line bg-surface px-3 text-[13px] outline-none focus-visible:ring-2 focus-visible:ring-border-focus focus-visible:border-soft"
          />
        </label>
        <label className="block text-[12px] font-medium text-ink2">
          Role
          <select
            value={role}
            onChange={(e) => setRole(e.target.value as UserRow['role'])}
            aria-label="Role"
            className="mt-1.5 w-full h-10 rounded-md border border-line bg-surface px-3 text-[13px] outline-none focus-visible:ring-2 focus-visible:ring-border-focus focus-visible:border-soft"
          >
            <option value="Admin">Admin — manage users + settings</option>
            <option value="Operator">Operator — submit applications</option>
            <option value="Viewer">Viewer — read-only</option>
          </select>
        </label>
        <div className="flex justify-end gap-2 pt-3 border-t border-line2">
          <Button size="sm" variant="secondary" type="button" onClick={onClose}>
            Cancel
          </Button>
          <Button
            size="sm"
            variant="primary"
            type="submit"
            disabled={!name || !email || submitting}
          >
            {submitting ? (
              <>
                <span
                  className="inline-block h-3 w-3 animate-spin rounded-full border-2 border-current border-r-transparent"
                  aria-hidden
                />
                Sending…
              </>
            ) : (
              'Send invite'
            )}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

/* ----------------------------------------------------------------------- */
/*  Tab: Applications                                                       */
/* ----------------------------------------------------------------------- */

/** Outcome status — clean A&E treatment (NO colored pill). Funded/approved
 * read as weighted ink; declined as weighted ink with a hairline ring;
 * pending states stay muted. Matches the hero status chip vocabulary. */
const STATUS_LABEL: Record<ApplicationStub['status'], string> = {
  submitted: 'Submitted',
  in_review: 'In review',
  approved: 'Approved',
  funded: 'Funded',
  declined: 'Declined',
};
function StatusText({ status }: { status: ApplicationStub['status'] }) {
  const decided = status === 'funded' || status === 'approved' || status === 'declined';
  return (
    <span
      className={
        decided
          ? 'inline-flex items-center rounded px-1.5 py-0.5 text-[11px] font-semibold tracking-tight text-ink ring-1 ring-inset ring-line'
          : 'text-[11px] font-medium tracking-tight text-muted'
      }
    >
      {STATUS_LABEL[status]}
    </span>
  );
}

function ApplicationsTab({ partnerId, partnerName }: { partnerId: string; partnerName: string }) {
  const apps = useMemo(() => seedApplications(partnerId, partnerName), [partnerId, partnerName]);
  // Accordion: one open at a time. null = all collapsed.
  const [openId, setOpenId] = useState<string | null>(null);
  return (
    <Panel>
      <PanelHeader
        title="Recent applications"
        description={`Last ${apps.length} applications submitted by this partner.`}
        action={
          <Link
            href={`/applications/${partnerId}`}
            className="text-[12px] text-blue-500 hover:underline inline-flex items-center gap-1"
          >
            View all <ArrowRightIcon size={11} />
          </Link>
        }
      />
      <PanelBody padded={false}>
        <div
          className="overflow-x-auto"
          role="region"
          aria-label="Recent applications"
          tabIndex={0}
        >
          <div className="min-w-[680px]">
            <div className={`${TBL_HEAD} pl-9`}>
              <span className="col-span-2">ID</span>
              <span className="col-span-2">Customer</span>
              <span className="col-span-2">Product</span>
              <span className="col-span-2 text-right">Amount</span>
              <span className="col-span-2">Status</span>
              <span className="col-span-2 text-right">Date</span>
            </div>
            <ul className="divide-y divide-line2" aria-label={`${apps.length} applications`}>
              {apps.map((a) => {
                const open = openId === a.id;
                const panelId = `app-detail-${a.id}`;
                return (
                  <li key={a.id}>
                    {/* The whole row is the toggle — a button so Enter/Space
                        work and the expand state is announced. The caret +
                        pl-9 give the header row its indent. */}
                    <button
                      type="button"
                      onClick={() => setOpenId((cur) => (cur === a.id ? null : a.id))}
                      aria-expanded={open}
                      aria-controls={panelId}
                      className={`${TBL_ROW} w-full text-left relative pl-9 ${
                        open ? 'bg-paper' : ''
                      } focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-border-focus`}
                    >
                      <ChevronDownIcon
                        size={14}
                        className={`absolute left-3.5 top-1/2 -translate-y-1/2 text-soft transition-transform ${
                          open ? '' : '-rotate-90'
                        }`}
                      />
                      <span className="col-span-2 font-mono text-muted truncate">{a.id}</span>
                      <span className="col-span-2 font-medium text-ink truncate">
                        {a.customer}
                      </span>
                      <span className="col-span-2 text-ink2 font-mono text-[11px]">
                        {a.product}
                      </span>
                      <span className="col-span-2 text-right font-semibold numeric text-ink">
                        <Money cents={a.amount} noFractions />
                      </span>
                      <span className="col-span-2">
                        <StatusText status={a.status} />
                      </span>
                      <span className="col-span-2 text-right numeric text-[11px] text-muted">
                        {a.date}
                      </span>
                    </button>
                    {open && (
                      <div id={panelId}>
                        <ApplicationDetailPanel app={a} />
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          </div>
        </div>
      </PanelBody>
    </Panel>
  );
}

/* ----------------------------------------------------------------------- */
/*  Application detail panel — the lending-case drill-down                 */
/* ----------------------------------------------------------------------- */

/** label/value row for the detail dl. `sample` flags a derived value. */
function DetailRow({
  label,
  value,
  sample = false,
  numeric = false,
}: {
  label: string;
  value: React.ReactNode;
  sample?: boolean;
  numeric?: boolean;
}) {
  return (
    <div className="flex items-baseline justify-between gap-3 py-1.5">
      <dt className="flex items-center gap-1.5 text-[11px] text-muted">
        <span>{label}</span>
        {sample && (
          <span className="inline-flex items-center rounded bg-line2 px-1 py-0.5 text-[9px] font-semibold uppercase tracking-[0.06em] text-muted">
            Sample
          </span>
        )}
      </dt>
      <dd
        className={`shrink-0 text-right text-[12px] font-medium text-ink ${
          numeric ? 'numeric' : ''
        }`}
      >
        {value}
      </dd>
    </div>
  );
}

/** A hairline-titled section inside the detail panel. */
function DetailSection({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div>
      <p className="eyebrow mb-1.5 border-b border-line2 pb-1.5">{title}</p>
      <dl>{children}</dl>
    </div>
  );
}

const PRODUCT_LABEL: Record<string, string> = {
  'med-pay': 'MedPay',
  'trade-pay': 'TradePay',
  'coach-pay': 'CoachPay',
};

function ApplicationDetailPanel({ app }: { app: ApplicationStub }) {
  const detail = useMemo(() => deriveApplicationDetail(app), [app]);
  return (
    <div className="border-t border-line2 bg-surface px-9 py-4">
      <div className="grid grid-cols-1 gap-x-10 gap-y-5 md:grid-cols-3">
        <DetailSection title="Customer">
          <DetailRow label="Full name" value={app.customer} />
          <DetailRow label="Email" value={app.customerEmail} />
          <DetailRow label="Soft-pull FICO" value={app.fico} numeric />
        </DetailSection>

        <DetailSection title="Application">
          <DetailRow label="Amount requested" value={<Money cents={app.amount} />} numeric />
          <DetailRow label="Product" value={PRODUCT_LABEL[app.product] ?? app.product} />
          <DetailRow label="Submitted" value={app.date} numeric />
          <DetailRow label="Application ID" value={<span className="font-mono">{app.id}</span>} />
        </DetailSection>

        <DetailSection title="Outcome">
          <div className="mb-2 flex items-center gap-2 py-1.5">
            <StatusText status={app.status} />
          </div>
          {detail.kind === 'offer' && (
            <dl>
              <DetailRow label="Lender" value={detail.offer.lender} />
              <DetailRow
                label="Loan amount"
                value={<Money cents={detail.offer.loanCents} />}
                numeric
              />
              <DetailRow
                label="Term"
                value={`${detail.offer.termMonths} months`}
                numeric
                sample
              />
              <DetailRow label="APR" value={<Apr bps={detail.offer.aprBps} />} numeric sample />
              <DetailRow
                label="Monthly payment"
                value={<Money cents={detail.offer.monthlyCents} />}
                numeric
                sample
              />
            </dl>
          )}
          {detail.kind === 'declined' && (
            <div>
              <p className="mb-1.5 flex items-center gap-1.5 text-[11px] text-muted">
                Decline reasons
                <span className="inline-flex items-center rounded bg-line2 px-1 py-0.5 text-[9px] font-semibold uppercase tracking-[0.06em] text-muted">
                  Sample
                </span>
              </p>
              <ul className="space-y-1">
                {detail.reasons.map((reason) => (
                  <li key={reason} className="flex gap-1.5 text-[12px] text-ink2">
                    <span className="mt-1.5 size-1 shrink-0 rounded-full bg-soft" aria-hidden />
                    {reason}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {detail.kind === 'pending' && (
            <p className="text-[12px] leading-relaxed text-muted">
              Awaiting decision — no offer yet. Lender quotes appear here once the marketplace
              returns a decision.
            </p>
          )}
        </DetailSection>
      </div>
      <p className="mt-4 border-t border-line2 pt-2 text-[10px] text-soft">
        Customer, amount, product, lender and FICO are real application data. Offer economics (term,
        APR, monthly) and decline reasons are <span className="font-semibold">sample</span> ·
        pending lender API.
      </p>
    </div>
  );
}

/* ----------------------------------------------------------------------- */
/*  Tab: Billing                                                            */
/* ----------------------------------------------------------------------- */

import { getBillingConfig, setBillingConfig, type BillingCycle } from '../../../lib/billing-config';
import { readInvoiceOverrides } from '../../../lib/invoicing';
import { partners as MASTER_PARTNERS_ROSTER } from '../../../lib/master-data';
import { computeInvoiceForPartner } from '../../../lib/invoicing';

function BillingTab({
  partnerId,
  partnerName,
  partnerEmail,
  flash,
}: {
  partnerId: string;
  partnerName: string;
  partnerEmail: string;
  flash: (m: string) => void;
}) {
  const [version, setVersion] = useState(0);
  const cfg = useMemo(() => getBillingConfig(partnerId), [partnerId, version]); // eslint-disable-line react-hooks/exhaustive-deps

  // Locate the partner's invoices in localStorage. The invoiceNo
  // convention is `INV-<periodId>-<partnerId>` (set by the generator).
  const invoices = useMemo(() => {
    const overrides = readInvoiceOverrides();
    const partner = MASTER_PARTNERS_ROSTER.find((p) => p.id === partnerId);
    if (!partner) return [];
    return Object.entries(overrides)
      .filter(([id]) => id.endsWith(`-${partnerId}`))
      .map(([invoiceNo, ov]) => {
        const computed = computeInvoiceForPartner({
          partnerId: partner.id,
          product: partner.product,
          fundedNetCents: partner.netCents,
        });
        const amount =
          typeof ov.customFeeCents === 'number' ? ov.customFeeCents : computed.feeAmountCents;
        const paid = (ov.payments ?? []).reduce((s, p) => s + p.amountCents, 0);
        return {
          invoiceNo,
          status: (ov.status ?? 'draft') as 'draft' | 'sent' | 'paid' | 'overdue',
          voided: !!ov.voidedAt,
          dueDate: ov.dueDate ?? '—',
          amountCents: amount,
          paidCents: paid,
          feePct: computed.feePct,
        };
      })
      .sort((a, b) => b.invoiceNo.localeCompare(a.invoiceNo));
  }, [partnerId, version]);

  const totalOutstanding = invoices
    .filter((i) => i.status !== 'paid' && !i.voided)
    .reduce((s, i) => s + Math.max(0, i.amountCents - i.paidCents), 0);
  const totalPaid = invoices
    .filter((i) => i.status === 'paid')
    .reduce((s, i) => s + i.amountCents, 0);

  const updateCfg = (
    patch: Partial<{
      cycle: BillingCycle;
      dayOfPeriod: number;
      sendToEmail?: string;
      autoSend: boolean;
      paymentLinkTemplate?: string;
    }>,
  ) => {
    setBillingConfig({ ...cfg, ...patch, partnerId });
    setVersion((v) => v + 1);
    flash('Billing config updated');
  };

  return (
    <div className="space-y-4">
      {/* Header / stats */}
      <Panel>
        <PanelHeader
          title="Billing"
          description={`Platform-fee invoicing for ${partnerName}. Defaults inherit from the merchant's vertical; edit per-merchant overrides below.`}
          action={
            <Link
              href={`/invoices?merchantId=${encodeURIComponent(partnerId)}`}
              className="text-[12px] text-blue-500 hover:underline inline-flex items-center gap-1"
            >
              Open in billing workspace <ArrowRightIcon size={11} />
            </Link>
          }
        />
        <PanelBody className="grid grid-cols-2 md:grid-cols-4 gap-3">
          <KpiTile label="Outstanding" value={<Money cents={totalOutstanding} />} />
          <KpiTile label="Paid (lifetime)" value={<Money cents={totalPaid} />} />
          <KpiTile label="Cycle" value={<span className="capitalize">{cfg.cycle}</span>} />
          <KpiTile
            label="Auto-send"
            value={
              cfg.autoSend ? (
                <span className="text-ink">On</span>
              ) : (
                <span className="text-muted">Off</span>
              )
            }
          />
        </PanelBody>
      </Panel>

      {/* Per-merchant config */}
      <Panel>
        <PanelHeader
          title="Billing config"
          description="Cycle, day, recipient override, payment-link template, and auto-send. These settings drive what 'Generate from activity' produces for this merchant each period."
        />
        <PanelBody className="grid grid-cols-1 md:grid-cols-2 gap-3">
          <Field label="Cycle">
            <select
              value={cfg.cycle}
              onChange={(e) => updateCfg({ cycle: e.target.value as BillingCycle })}
              className="w-full h-9 rounded-md border border-line bg-surface px-2.5 text-[13px]"
            >
              <option value="monthly">Monthly</option>
              <option value="weekly">Weekly</option>
              <option value="paused">Paused</option>
            </select>
          </Field>
          <Field label={cfg.cycle === 'weekly' ? 'Day of week (0=Sun)' : 'Day of month'}>
            <input
              type="number"
              min={0}
              max={cfg.cycle === 'weekly' ? 6 : 28}
              value={cfg.dayOfPeriod}
              onChange={(e) => updateCfg({ dayOfPeriod: Number(e.target.value) || 1 })}
              className="w-full h-9 rounded-md border border-line bg-surface px-2.5 text-[13px] numeric"
            />
          </Field>
          <Field label="Send-to email (defaults to merchant contact)">
            <input
              type="email"
              value={cfg.sendToEmail ?? ''}
              onChange={(e) => updateCfg({ sendToEmail: e.target.value || undefined })}
              placeholder={partnerEmail}
              className="w-full h-9 rounded-md border border-line bg-surface px-2.5 text-[13px]"
            />
          </Field>
          <Field label="Auto-send drafts on generate">
            <label className="inline-flex items-center gap-2 h-9 text-[13px]">
              <input
                type="checkbox"
                checked={cfg.autoSend}
                onChange={(e) => updateCfg({ autoSend: e.target.checked })}
              />
              {cfg.autoSend ? 'Yes — flip to Sent immediately' : 'No — leave as Draft'}
            </label>
          </Field>
          <div className="md:col-span-2">
            <Field label="Payment-link template ({{invoice}} + {{amount}} placeholders)">
              <input
                type="text"
                value={cfg.paymentLinkTemplate ?? ''}
                onChange={(e) => updateCfg({ paymentLinkTemplate: e.target.value || undefined })}
                placeholder="https://pay.stripe.com/inv/{{invoice}}?amount={{amount}}"
                className="w-full h-9 rounded-md border border-line bg-surface px-2.5 text-[12px] font-mono"
              />
            </Field>
          </div>
        </PanelBody>
      </Panel>

      {/* Invoice list for this merchant */}
      <Panel>
        <PanelHeader
          title="Recent invoices"
          description={`${invoices.length} invoice${invoices.length === 1 ? '' : 's'} on file. Use the billing workspace for full edit / send / payment flows.`}
        />
        <PanelBody padded={false}>
          {invoices.length === 0 ? (
            <div className="px-5 py-10 text-center text-muted text-[13px]">
              No invoices yet. Click <strong>"Generate from activity"</strong> on the master billing
              page to create drafts.
            </div>
          ) : (
            <div
              className="overflow-x-auto"
              role="region"
              aria-label="Recent invoices"
              tabIndex={0}
            >
              <div className="min-w-[640px]">
                <div className={TBL_HEAD}>
                  <span className="col-span-4">Invoice</span>
                  <span className="col-span-2">Due</span>
                  <span className="col-span-2 text-right">Amount</span>
                  <span className="col-span-2 text-right">Paid</span>
                  <span className="col-span-2">Status</span>
                </div>
                <ul className="divide-y divide-line2">
                  {invoices.map((i) => (
                    <li
                      key={i.invoiceNo}
                      className={`${TBL_ROW} ${i.voided ? 'opacity-60' : ''}`}
                    >
                      <div className="col-span-4 font-mono text-ink2 truncate">
                        {i.invoiceNo}
                        {i.voided && <span className="ml-1.5 text-muted font-semibold">VOID</span>}
                      </div>
                      <div className="col-span-2 numeric text-muted">{i.dueDate}</div>
                      <div className="col-span-2 text-right numeric font-semibold text-ink">
                        <Money cents={i.amountCents} />
                      </div>
                      <div className="col-span-2 text-right numeric text-muted">
                        <Money cents={i.paidCents} />
                      </div>
                      <div className="col-span-2">
                        <StatusPill
                          tone={
                            i.status === 'paid'
                              ? 'success'
                              : i.status === 'overdue'
                                ? 'danger'
                                : i.status === 'sent'
                                  ? 'warning'
                                  : 'neutral'
                          }
                        >
                          {i.status}
                        </StatusPill>
                      </div>
                    </li>
                  ))}
                </ul>
              </div>
            </div>
          )}
        </PanelBody>
      </Panel>
    </div>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <span className="eyebrow block mb-1">{label}</span>
      {children}
    </div>
  );
}

/* ----------------------------------------------------------------------- */
/*  Tab: Lender Access                                                      */
/* ----------------------------------------------------------------------- */

function LenderAccessTab({ partnerId, flash }: { partnerId: string; flash: (m: string) => void }) {
  // Bump version on mutate so the in-memory mock store re-renders.
  const [version, setVersion] = useState(0);

  // Toggle the per-partner override for a lender. Default-on means: if no
  // override exists, the row is enabled (assuming global+marketplace are
  // active). First click writes a disabled override; second click flips it
  // back to enabled. To "reset to default" the operator can clear the
  // override via the deeper /lender-marketplace/access editor.
  const toggleLender = (lenderId: string, lenderName: string, currentEnabled: boolean) => {
    const nextEnabled = !currentEnabled;
    const now = new Date().toISOString();
    const idx = partnerAccessOverrides.findIndex(
      (o) => o.merchantId === partnerId && o.marketplaceLenderId === lenderId,
    );
    if (idx >= 0) {
      const prev = partnerAccessOverrides[idx]!;
      partnerAccessOverrides[idx] = {
        ...prev,
        enabled: nextEnabled,
        reason: nextEnabled ? null : (prev.reason ?? 'Partner-level toggle'),
        changedAt: now,
      };
    } else {
      partnerAccessOverrides.push({
        merchantId: partnerId,
        marketplaceLenderId: lenderId,
        enabled: nextEnabled,
        reason: nextEnabled ? null : 'Partner-level toggle',
        changedAt: now,
      });
    }
    setVersion((v) => v + 1);
    flash(`${lenderName} ${nextEnabled ? 'enabled' : 'disabled'} for this partner.`);
  };

  const clearOverride = (lenderId: string, lenderName: string) => {
    const idx = partnerAccessOverrides.findIndex(
      (o) => o.merchantId === partnerId && o.marketplaceLenderId === lenderId,
    );
    if (idx >= 0) {
      partnerAccessOverrides.splice(idx, 1);
      setVersion((v) => v + 1);
      flash(`${lenderName} reset to global default.`);
    }
  };

  const view = useMemo(() => {
    return marketplaceLenders.map((l) => {
      const mkt = marketplaces.find((m) => m.id === l.marketplaceId)!;
      const eff = isLenderEnabledForPartner(partnerId, l, mkt);
      const override = partnerAccessOverrides.find(
        (o) => o.merchantId === partnerId && o.marketplaceLenderId === l.id,
      );
      return { lender: l, marketplace: mkt, effective: eff, override };
    });
    // version dep ensures recompute after toggle
  }, [partnerId, version]);

  const enabled = view.filter((v) => v.effective.enabled).length;
  const overridden = view.filter((v) => v.override).length;

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <KpiTile
          label="Lenders enabled"
          value={String(enabled)}
          hint={`of ${view.length} available`}
        />
        <KpiTile label="Overrides" value={String(overridden)} hint="partner-specific" />
        <KpiTile label="Marketplaces" value={String(marketplaces.length)} hint="active pools" />
        <KpiTile label="Sync freshness" value="4h ago" hint="last marketplace sync" />
      </div>

      <Panel>
        <PanelHeader
          title="Lender access matrix"
          description="Effective access — combines global lender state, marketplace status, and partner-level overrides."
          action={
            <Link
              href="/lender-marketplace/access"
              className="inline-flex items-center gap-1 text-[12px] text-blue-500 hover:underline"
            >
              Edit overrides <ExternalIcon size={11} />
            </Link>
          }
        />
        <PanelBody padded={false}>
          <div
            className="overflow-x-auto"
            role="region"
            aria-label="Lender access matrix"
            tabIndex={0}
          >
            <div className="min-w-[640px]">
              <div className={TBL_HEAD}>
                <span className="col-span-3">Lender</span>
                <span className="col-span-3">Marketplace</span>
                <span className="col-span-2">Tiers</span>
                <span className="col-span-2">Source</span>
                <span className="col-span-2 text-right">Effective</span>
              </div>
              <ul className="divide-y divide-line2" aria-label={`${view.length} lenders`}>
                {view.map((v) => (
                  <li key={v.lender.id} className={TBL_ROW}>
                    <div className="col-span-3 font-medium text-ink truncate">
                      {v.lender.displayName}
                    </div>
                    <div className="col-span-3 text-ink2 truncate">
                      {v.marketplace.displayName}
                    </div>
                    <div className="col-span-2 numeric text-[11px] text-muted">
                      {v.lender.servesTiers.length} tiers
                    </div>
                    <div className="col-span-2 text-[11px]">
                      {v.effective.via === 'override' ? (
                        <span className="text-ink font-medium">Override</span>
                      ) : v.effective.via === 'marketplace-paused' ? (
                        <span className="text-muted">Marketplace paused</span>
                      ) : (
                        <span className="text-muted">Global</span>
                      )}
                    </div>
                    <div className="col-span-2 flex items-center justify-end gap-2">
                      {v.override && (
                        <button
                          type="button"
                          onClick={() => clearOverride(v.lender.id, v.lender.displayName)}
                          className="text-[10px] text-muted hover:text-ink underline-offset-2 hover:underline transition"
                          title={`Reset to global default (${v.lender.globallyEnabled ? 'enabled' : 'disabled'})`}
                        >
                          reset
                        </button>
                      )}
                      <label
                        className={`relative inline-flex items-center gap-2 ${
                          v.effective.via === 'marketplace-paused'
                            ? 'opacity-50 cursor-not-allowed'
                            : 'cursor-pointer'
                        }`}
                        title={
                          v.effective.via === 'marketplace-paused'
                            ? 'Marketplace is paused — cannot toggle.'
                            : v.effective.enabled
                              ? 'Click to disable for this partner'
                              : 'Click to enable for this partner'
                        }
                      >
                        <span
                          className={`text-[11px] numeric font-medium ${
                            v.effective.enabled ? 'text-ink' : 'text-muted'
                          }`}
                          aria-hidden
                        >
                          {v.effective.enabled ? 'On' : 'Off'}
                        </span>
                        <input
                          type="checkbox"
                          checked={v.effective.enabled}
                          disabled={v.effective.via === 'marketplace-paused'}
                          onChange={() =>
                            toggleLender(v.lender.id, v.lender.displayName, v.effective.enabled)
                          }
                          className="peer sr-only"
                          aria-label={`Toggle ${v.lender.displayName} for this partner`}
                        />
                        <span
                          className="relative h-5 w-9 rounded-full bg-line2 ring-1 ring-line transition-colors duration-200 peer-checked:bg-ink peer-checked:ring-ink/40 peer-focus-visible:ring-2 peer-focus-visible:ring-border-focus"
                          aria-hidden
                        >
                          <span
                            className={`absolute top-0.5 left-0.5 h-4 w-4 rounded-full bg-white shadow-sm transition-transform duration-200 ${
                              v.effective.enabled ? 'translate-x-4' : ''
                            }`}
                          />
                        </span>
                      </label>
                    </div>
                  </li>
                ))}
              </ul>
            </div>
          </div>
        </PanelBody>
      </Panel>
    </div>
  );
}

/* ----------------------------------------------------------------------- */
/*  Tab: Activity                                                           */
/* ----------------------------------------------------------------------- */

function ActivityTab({ partnerId }: { partnerId: string }) {
  const events = useMemo(() => seedActivity(partnerId), [partnerId]);
  return (
    <Panel>
      <PanelHeader
        title="Activity feed"
        description="Last 20 audit-relevant events. Append-only; mirrored to the global audit log."
      />
      <PanelBody>
        <ol className="relative border-l border-line2 ml-2 space-y-3">
          {events.map((e, i) => (
            <li key={i} className="pl-4 relative">
              <span
                className={`absolute -left-[5px] top-1.5 size-2.5 rounded-full ${eventDotColor(e.kind)}`}
              />
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="text-[12px] text-ink">{e.text}</p>
                  <p className="text-[10px] text-muted mt-0.5">
                    {e.actor} · <span className="capitalize">{e.kind}</span>
                  </p>
                </div>
                <span className="text-[10px] text-soft numeric shrink-0 inline-flex items-center gap-1">
                  <ClockIcon size={10} />
                  {formatRelative(e.ts)}
                </span>
              </div>
            </li>
          ))}
        </ol>
      </PanelBody>
    </Panel>
  );
}

/** Timeline dot palette — navy / blue / grey only (blue = activity series). */
function eventDotColor(kind: ActivityEvent['kind']): string {
  switch (kind) {
    case 'application':
    case 'payout':
      return 'bg-blue-500';
    case 'status':
    case 'lender':
      return 'bg-ink';
    case 'user':
    case 'login':
    case 'note':
    default:
      return 'bg-soft';
  }
}

/* ----------------------------------------------------------------------- */
/*  Tab: Settings                                                           */
/* ----------------------------------------------------------------------- */

function SettingsTab({
  partner,
  setPartner,
  partnerId,
  flash,
}: {
  partner: any;
  setPartner: any;
  partnerId: string;
  flash: (m: string) => void;
}) {
  const [draft, setDraft] = useState(partner);
  const [showDelete, setShowDelete] = useState(false);
  const [saving, setSaving] = useState(false);

  function save() {
    setSaving(true);
    setTimeout(() => {
      setPartner(draft);
      setSaving(false);
      flash('Settings saved');
    }, 300);
  }

  return (
    <div className="space-y-4">
      <Panel>
        <PanelHeader
          title="Operational settings"
          description="Status, brand assignment, commission, and payout cadence."
        />
        <PanelBody>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-x-8 gap-y-4">
            <div>
              <p className="eyebrow" id="partner-status-label">
                Status
              </p>
              <div
                role="radiogroup"
                aria-labelledby="partner-status-label"
                className="mt-1.5 flex gap-1.5 flex-wrap"
              >
                {(['Approved', 'Pending', 'Suspended'] as const).map((s) => (
                  <button
                    key={s}
                    type="button"
                    role="radio"
                    aria-checked={draft.status === s}
                    onClick={() => setDraft({ ...draft, status: s })}
                    className={`px-3 min-h-[36px] rounded-md text-[12px] font-medium border focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-border-focus ${draft.status === s ? 'bg-ink text-white border-ink' : 'bg-surface text-ink2 border-line'}`}
                  >
                    {s}
                  </button>
                ))}
              </div>
            </div>
            <div>
              <p className="eyebrow">Brand assignment</p>
              <select
                value={draft.brand}
                onChange={(e) => setDraft({ ...draft, brand: e.target.value as ProductBrand })}
                className="mt-1.5 w-full h-9 rounded-md border border-line bg-surface px-3 text-[13px] outline-none"
              >
                <option value="MedPay">MedPay</option>
                <option value="TradePay">TradePay</option>
                <option value="CoachPay">CoachPay</option>
                <option value="Multi-brand">Multi-brand</option>
              </select>
            </div>
            <div>
              <p className="eyebrow">Commission rate (%)</p>
              <input
                type="number"
                step="0.05"
                value={draft.commissionPct}
                onChange={(e) => setDraft({ ...draft, commissionPct: Number(e.target.value) })}
                className="mt-1.5 w-full h-9 rounded-md border border-line bg-surface px-3 text-[13px] outline-none numeric"
              />
            </div>
            <div>
              <p className="eyebrow">Payout schedule</p>
              <select
                value={draft.payoutSchedule}
                onChange={(e) =>
                  setDraft({ ...draft, payoutSchedule: e.target.value as 'T+1' | 'T+2' | 'Weekly' })
                }
                className="mt-1.5 w-full h-9 rounded-md border border-line bg-surface px-3 text-[13px] outline-none"
              >
                <option value="T+1">T+1 (next business day)</option>
                <option value="T+2">T+2</option>
                <option value="Weekly">Weekly (every Friday)</option>
              </select>
            </div>
            <div className="md:col-span-2">
              <p className="eyebrow">Operator notes</p>
              <textarea
                rows={3}
                value={draft.notes}
                onChange={(e) => setDraft({ ...draft, notes: e.target.value })}
                placeholder="Internal-only notes about this partner…"
                className="mt-1.5 w-full rounded-md border border-line bg-surface px-3 py-2 text-[13px] outline-none focus:border-soft"
              />
            </div>
          </div>
          <div className="mt-4 pt-3 border-t border-line2 flex justify-end gap-2">
            <Button
              size="sm"
              variant="secondary"
              onClick={() => setDraft(partner)}
              disabled={saving}
            >
              Reset
            </Button>
            <Button size="sm" variant="primary" onClick={save} disabled={saving} aria-busy={saving}>
              {saving ? (
                <>
                  <span
                    className="inline-block h-3 w-3 animate-spin rounded-full border-2 border-current border-r-transparent"
                    aria-hidden
                  />
                  Saving…
                </>
              ) : (
                'Save settings'
              )}
            </Button>
          </div>
        </PanelBody>
      </Panel>

      <Panel>
        <PanelHeader
          title="Danger zone"
          description="Irreversible actions for this partner — requires Master role + audit log entry."
        />
        <PanelBody>
          <div className="flex items-center justify-between gap-4">
            <div>
              <p className="text-[13px] font-semibold text-ink">Delete partner</p>
              <p className="text-[12px] text-muted">
                Removes partner profile, archives users, soft-deletes applications. Payout history
                retained for 7 years per AU record-keeping rules.
              </p>
            </div>
            <Button size="sm" variant="danger" onClick={() => setShowDelete(true)}>
              Delete partner…
            </Button>
          </div>
        </PanelBody>
      </Panel>

      {showDelete && (
        <Modal open onClose={() => setShowDelete(false)} size="sm" title="Delete partner?">
          <p className="text-[13px] text-ink2">
            Type <span className="font-mono font-bold text-ink">{partnerId}</span> to confirm
            deletion. This action is logged to the master audit trail and cannot be undone from the
            UI.
          </p>
          <ConfirmDelete
            partnerId={partnerId}
            onCancel={() => setShowDelete(false)}
            onConfirm={() => {
              setShowDelete(false);
              flash('Delete request queued — pending dual-control approval');
            }}
          />
        </Modal>
      )}
    </div>
  );
}

function ConfirmDelete({
  partnerId,
  onCancel,
  onConfirm,
}: {
  partnerId: string;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const [v, setV] = useState('');
  return (
    <div className="mt-4">
      <input
        value={v}
        onChange={(e) => setV(e.target.value)}
        placeholder={partnerId}
        className="w-full h-10 rounded-md border border-line bg-surface px-3 text-[13px] font-mono outline-none focus:border-ink"
      />
      <div className="flex justify-end gap-2 pt-4 border-t border-line2 mt-4">
        <Button size="sm" variant="secondary" onClick={onCancel}>
          Cancel
        </Button>
        <Button size="sm" variant="danger" disabled={v !== partnerId} onClick={onConfirm}>
          Delete partner
        </Button>
      </div>
    </div>
  );
}

/* ----------------------------------------------------------------------- */
/*  Shared helpers                                                          */
/* ----------------------------------------------------------------------- */

function formatRelative(iso: string): string {
  if (!iso || iso === '—') return '—';
  const d = new Date(iso).getTime();
  const now = Date.now();
  const diff = Math.max(0, now - d);
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  if (days < 30) return `${days}d ago`;
  return new Date(iso).toISOString().slice(0, 10);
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
