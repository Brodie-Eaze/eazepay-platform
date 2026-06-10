/**
 * Financing-performance derivation — the master Reports "Financing
 * Performance" report computes everything here, honestly, off the
 * canonical master application + partner seed (no synthesised figures).
 *
 * A pure module so the buckets/KPIs/exports are unit-testable without
 * mounting React. All money is integer cents; periods are bucketed in
 * UTC off the application `date` (YYYY-MM-DD).
 */
import {
  applications,
  partners,
  type ApplicationRow,
  type PartnerSummary,
} from './master-data';

export type Vertical = 'All' | 'MedPay' | 'TradePay' | 'CoachPay';
export type RangeKey = 'daily' | 'weekly' | 'biweekly' | 'monthly' | '3m' | '6m' | '12m';

export const RANGE_OPTIONS: Array<[RangeKey, string]> = [
  ['daily', 'Daily'],
  ['weekly', 'Weekly'],
  ['biweekly', 'Bi-weekly'],
  ['monthly', 'Monthly'],
  ['3m', '3 months'],
  ['6m', '6 months'],
  ['12m', '12 months'],
];

export const VERTICAL_OPTIONS: Array<[Vertical, string]> = [
  ['All', 'All verticals'],
  ['MedPay', 'MedPay'],
  ['TradePay', 'TradePay'],
  ['CoachPay', 'CoachPay'],
];

/** Map a vertical filter to the canonical application product slug. */
const VERTICAL_PRODUCT: Record<Exclude<Vertical, 'All'>, ApplicationRow['product']> = {
  MedPay: 'med-pay',
  TradePay: 'trade-pay',
  CoachPay: 'coach-pay',
};
const PRODUCT_VERTICAL: Record<ApplicationRow['product'], Exclude<Vertical, 'All'>> = {
  'med-pay': 'MedPay',
  'trade-pay': 'TradePay',
  'coach-pay': 'CoachPay',
};

const FUNDED: ApplicationRow['status'] = 'funded';
const APPROVED_STATES: ReadonlySet<ApplicationRow['status']> = new Set(['approved', 'funded']);

/**
 * Reference "now" for windowing. The seed application set spans a fixed
 * historical window, so anchoring to the latest application date (rather
 * than the wall clock) keeps every range non-empty and deterministic.
 */
function referenceDate(): Date {
  const max = applications.reduce(
    (acc, a) => (a.date > acc ? a.date : acc),
    applications[0]?.date ?? '2026-05-09',
  );
  return new Date(`${max}T00:00:00Z`);
}

interface RangeShape {
  /** Number of buckets rendered on the chart. */
  buckets: number;
  /** Days per bucket. */
  stepDays: number;
  /** Format a bucket-start date into an axis label. */
  label: (start: Date) => string;
}

/** Non-daily shapes; `daily` is bucketed inline in `bucketBounds`. */
function rangeShape(range: Exclude<RangeKey, 'daily'>): RangeShape {
  switch (range) {
    case 'weekly':
      return { buckets: 8, stepDays: 7, label: weekLabel };
    case 'biweekly':
      return { buckets: 8, stepDays: 14, label: weekLabel };
    case 'monthly':
      return { buckets: 6, stepDays: 30, label: monthLabel };
    case '3m':
      return { buckets: 3, stepDays: 30, label: monthLabel };
    case '6m':
      return { buckets: 6, stepDays: 30, label: monthLabel };
    case '12m':
      return { buckets: 12, stepDays: 30, label: monthLabel };
  }
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function monthLabel(d: Date): string {
  return `${MONTHS[d.getUTCMonth()]}`;
}
function dayLabel(d: Date): string {
  return `${d.getUTCMonth() + 1}/${d.getUTCDate()}`;
}
function weekLabel(d: Date): string {
  return dayLabel(d);
}

function addDays(d: Date, days: number): Date {
  const out = new Date(d);
  out.setUTCDate(out.getUTCDate() + days);
  return out;
}

export interface FpBucket {
  label: string;
  startIso: string;
  endIso: string;
  /** Funded volume (cents) per vertical line + total. */
  medpayCents: number;
  tradepayCents: number;
  coachpayCents: number;
  totalCents: number;
}

export interface FpWindow {
  startIso: string;
  endIso: string;
  buckets: FpBucket[];
  /** Funded applications inside the window, after vertical/partner filters. */
  fundedApps: ApplicationRow[];
  /** All applications inside the window, after vertical/partner filters. */
  windowedApps: ApplicationRow[];
}

export interface FpFilters {
  range: RangeKey;
  vertical: Vertical;
  /** Partner id (`p_*`) or 'all'. */
  partner: string;
}

function partnerLegalName(partnerId: string): string | null {
  const p = partners.find((x) => x.id === partnerId);
  return p ? p.legalName : null;
}

/** Bucket boundaries for the selected range, oldest → newest. */
function bucketBounds(range: RangeKey): Array<{ start: Date; end: Date; label: string }> {
  const end = addDays(referenceDate(), 1); // inclusive of the latest day
  if (range === 'daily') {
    const buckets = 14;
    return Array.from({ length: buckets }, (_, i) => {
      const start = addDays(end, -(buckets - i));
      const next = addDays(start, 1);
      return { start, end: next, label: dayLabel(start) };
    });
  }
  const shape = rangeShape(range);
  return Array.from({ length: shape.buckets }, (_, i) => {
    const start = addDays(end, -shape.stepDays * (shape.buckets - i));
    const next = addDays(start, shape.stepDays);
    return { start, end: next, label: shape.label(start) };
  });
}

/**
 * Build the windowed dataset for the Financing Performance report. The
 * chart buckets, the KPI strip, and the CSV/PDF exports all read from
 * this single derivation so they can never disagree.
 */
export function buildFinancingWindow(filters: FpFilters): FpWindow {
  const bounds = bucketBounds(filters.range);
  const startIso = bounds[0]!.start.toISOString().slice(0, 10);
  const endIso = addDays(bounds[bounds.length - 1]!.end, -1).toISOString().slice(0, 10);

  const wantedLegal =
    filters.partner === 'all' ? null : partnerLegalName(filters.partner)?.toLowerCase() ?? '∅';
  const wantedProduct = filters.vertical === 'All' ? null : VERTICAL_PRODUCT[filters.vertical];

  const windowedApps = applications.filter((a) => {
    if (a.date < startIso || a.date > endIso) return false;
    if (wantedProduct && a.product !== wantedProduct) return false;
    if (wantedLegal && a.partner.toLowerCase() !== wantedLegal) return false;
    return true;
  });

  const buckets: FpBucket[] = bounds.map((b) => {
    const bStart = b.start.toISOString().slice(0, 10);
    const bEnd = b.end.toISOString().slice(0, 10);
    const acc = { medpayCents: 0, tradepayCents: 0, coachpayCents: 0, totalCents: 0 };
    for (const a of windowedApps) {
      if (a.status !== FUNDED) continue;
      if (a.date < bStart || a.date >= bEnd) continue;
      acc.totalCents += a.amountCents;
      const v = PRODUCT_VERTICAL[a.product];
      if (v === 'MedPay') acc.medpayCents += a.amountCents;
      else if (v === 'TradePay') acc.tradepayCents += a.amountCents;
      else acc.coachpayCents += a.amountCents;
    }
    return { label: b.label, startIso: bStart, endIso: bEnd, ...acc };
  });

  return {
    startIso,
    endIso,
    buckets,
    windowedApps,
    fundedApps: windowedApps.filter((a) => a.status === FUNDED),
  };
}

export interface FpKpis {
  fundedVolumeCents: number;
  avgTicketCents: number;
  fundedApps: number;
  approvalRatePct: number;
  topPartner: string;
}

/** KPI strip — all five boxes derived from the same window. */
export function computeFpKpis(win: FpWindow): FpKpis {
  const fundedVolumeCents = win.fundedApps.reduce((s, a) => s + a.amountCents, 0);
  const fundedApps = win.fundedApps.length;
  const avgTicketCents = fundedApps === 0 ? 0 : Math.round(fundedVolumeCents / fundedApps);

  const decisioned = win.windowedApps.filter((a) => a.status !== 'submitted');
  const approved = decisioned.filter((a) => APPROVED_STATES.has(a.status)).length;
  const approvalRatePct =
    decisioned.length === 0 ? 0 : Math.round((approved / decisioned.length) * 100);

  // Top partner by funded volume in-window.
  const byPartner = new Map<string, number>();
  for (const a of win.fundedApps) {
    byPartner.set(a.partner, (byPartner.get(a.partner) ?? 0) + a.amountCents);
  }
  let topPartner = '—';
  let topCents = -1;
  for (const [name, cents] of byPartner) {
    if (cents > topCents) {
      topCents = cents;
      topPartner = name;
    }
  }

  return { fundedVolumeCents, avgTicketCents, fundedApps, approvalRatePct, topPartner };
}

export interface PartnerVolumeRow {
  partnerId: string;
  partner: string;
  vertical: string;
  apps: number;
  funded: number;
  fundedVolumeCents: number;
  approvalRatePct: number;
}

/**
 * Per-partner roll-up for the selected window — the basis for the
 * "all partners — volume" CSV and the on-screen table.
 */
export function partnerVolumeRows(filters: FpFilters): PartnerVolumeRow[] {
  const win = buildFinancingWindow({ ...filters, partner: 'all' });
  const rows = partners
    .filter((p) => filters.partner === 'all' || p.id === filters.partner)
    .map((p) => {
      const legal = p.legalName.toLowerCase();
      const mine = win.windowedApps.filter((a) => a.partner.toLowerCase() === legal);
      const funded = mine.filter((a) => a.status === FUNDED);
      const decisioned = mine.filter((a) => a.status !== 'submitted');
      const approved = decisioned.filter((a) => APPROVED_STATES.has(a.status)).length;
      return {
        partnerId: p.id,
        partner: p.legalName,
        vertical: verticalOfPartner(p),
        apps: mine.length,
        funded: funded.length,
        fundedVolumeCents: funded.reduce((s, a) => s + a.amountCents, 0),
        approvalRatePct:
          decisioned.length === 0 ? 0 : Math.round((approved / decisioned.length) * 100),
      };
    })
    .filter((r) => r.apps > 0)
    .sort((a, b) => b.fundedVolumeCents - a.fundedVolumeCents);
  return rows;
}

function verticalOfPartner(p: PartnerSummary): string {
  return p.product;
}

/* ----------------------------------------------------------------------- */
/*  Exports — honest, client-side, reflect the current filters             */
/* ----------------------------------------------------------------------- */

function csvEscape(value: string | number): string {
  const s = String(value);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function dollars(cents: number): string {
  return (cents / 100).toFixed(2);
}

/** CSV (i): every partner + funded volume/apps/approval over the window. */
export function allPartnersVolumeCsv(filters: FpFilters): string {
  const rows = partnerVolumeRows({ ...filters, partner: 'all' });
  const header = [
    'partner_id',
    'partner',
    'vertical',
    'apps',
    'funded_apps',
    'funded_volume_usd',
    'approval_rate_pct',
  ];
  const lines = [header.join(',')];
  for (const r of rows) {
    lines.push(
      [
        r.partnerId,
        r.partner,
        r.vertical,
        r.apps,
        r.funded,
        dollars(r.fundedVolumeCents),
        r.approvalRatePct,
      ]
        .map(csvEscape)
        .join(','),
    );
  }
  return lines.join('\n');
}

/** CSV (ii): one partner's applications + outcomes over the window. */
export function partnerApplicationsCsv(filters: FpFilters): string {
  const win = buildFinancingWindow(filters);
  const header = [
    'application_id',
    'date',
    'customer',
    'customer_email',
    'partner',
    'vertical',
    'amount_usd',
    'fico',
    'lender',
    'outcome',
  ];
  const lines = [header.join(',')];
  for (const a of [...win.windowedApps].sort((x, y) => (x.date < y.date ? 1 : -1))) {
    lines.push(
      [
        a.id,
        a.date,
        a.customer,
        a.customerEmail,
        a.partner,
        PRODUCT_VERTICAL[a.product],
        dollars(a.amountCents),
        a.fico,
        a.lender,
        a.status,
      ]
        .map(csvEscape)
        .join(','),
    );
  }
  return lines.join('\n');
}

export function downloadBlob(filename: string, contents: string, mime: string): void {
  if (typeof window === 'undefined') return;
  const blob = new Blob([contents], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function rangeLabel(range: RangeKey): string {
  return RANGE_OPTIONS.find(([k]) => k === range)?.[1] ?? range;
}
