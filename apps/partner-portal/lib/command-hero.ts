import type { ApplicationRow } from './master-data';
import type { PeriodKey, PeriodMetrics, HeroDelta } from '../app/_command-center/HeroBand';

/**
 * Shared command-hero derivation — the SINGLE source of the seven period
 * buckets the HeroBand consumes (Today · WTD · MTD · QTD · YTD · T12 · All).
 *
 * Extracted verbatim from the Master Command Center (app/page.tsx) so the
 * Command Center and Insights heroes are ONE treatment, not two near-copies
 * that drift. Both pages call deriveCommandHero(applications) and feed the
 * result straight into <HeroBand>; the layout, period selector, and six KPI
 * columns are identical by construction.
 *
 * The ONE honesty rule carries through untouched: every figure is DERIVED at
 * render from the application records the platform actually has. A window with
 * no records yields 0 / "—" — honest, never fabricated.
 *
 * "now" is anchored to the LATEST application date (not wall-clock) so the demo
 * data (~Apr–May 2026) is always live against the relative periods; the eyebrow
 * shows this anchor date so nothing is misrepresented.
 */

/* ----------------------------------------------------------------------- */
/*  Formatting helpers — reuse the /insights money form; date helpers.      */
/* ----------------------------------------------------------------------- */

const fmtUsd = (cents: number) => `$${Math.round(cents / 100).toLocaleString('en-US')}`;
const fmtPct = (n: number, decimals = 1) => `${(n * 100).toFixed(decimals)}%`;

const MONTH_ABBR = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTH_TITLE = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];
/** Date → "Tuesday, June 10" for the hero eyebrow. */
export function fmtEyebrowDate(d: Date): string {
  return `${WEEKDAYS[d.getUTCDay()]}, ${MONTH_TITLE[d.getUTCMonth()]} ${d.getUTCDate()}`;
}
/** Date → "May 9" — for compact window labels. */
function fmtShortDay(d: Date): string {
  return `${MONTH_ABBR[d.getUTCMonth()]} ${d.getUTCDate()}`;
}

/** Parse an application ISO date ("2026-05-04") to a UTC Date. */
function parseDay(iso: string): Date {
  return new Date(`${iso}T00:00:00Z`);
}

/* ----------------------------------------------------------------------- */
/*  Period windows — derived from the real application dates.               */
/*                                                                          */
/*  Each period resolves to an inclusive [start, end] UTC window relative   */
/*  to NOW (the records anchor). The caller slices applications[] per window */
/*  and computes a full metrics bucket; the client HeroBand switches between */
/*  them. A window with no applications yields 0 / "—" — honest, never faked. */
/* ----------------------------------------------------------------------- */

function startOfWeek(d: Date): Date {
  // Week starts Monday (ISO-ish): back up to the most recent Monday.
  const day = d.getUTCDay(); // 0 = Sun
  const diff = (day + 6) % 7; // days since Monday
  const s = new Date(d);
  s.setUTCDate(d.getUTCDate() - diff);
  return s;
}
function startOfQuarter(d: Date): Date {
  const qStartMonth = Math.floor(d.getUTCMonth() / 3) * 3;
  return new Date(Date.UTC(d.getUTCFullYear(), qStartMonth, 1));
}
function monthsBack(d: Date, n: number): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - n, d.getUTCDate()));
}

function periodWindow(
  key: PeriodKey,
  now: Date,
  firstDate: string | undefined,
): { start: Date; end: Date } {
  const end = now;
  switch (key) {
    case 'today':
      return { start: now, end };
    case 'wtd':
      return { start: startOfWeek(now), end };
    case 'mtd':
      return { start: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)), end };
    case 'qtd':
      return { start: startOfQuarter(now), end };
    case 'ytd':
      return { start: new Date(Date.UTC(now.getUTCFullYear(), 0, 1)), end };
    case 't12':
      return { start: monthsBack(now, 12), end };
    case 'all':
    default:
      return { start: firstDate ? parseDay(firstDate) : new Date('1970-01-01T00:00:00Z'), end };
  }
}

interface RawMetrics {
  total: number;
  approvedPlus: number;
  declined: number;
  decided: number;
  fundedCount: number;
  fundedCents: number;
  approvalRate: number | null;
  avgDealCents: number | null;
  pullThrough: number | null;
  start: Date;
  end: Date;
}

function metricsForWindow(rows: ApplicationRow[], start: Date, end: Date): RawMetrics {
  const inWindow = rows.filter((a) => {
    const d = parseDay(a.date);
    return d >= start && d <= end;
  });
  const funded = inWindow.filter((a) => a.status === 'funded');
  const fundedCount = funded.length;
  const fundedCents = funded.reduce((s, a) => s + a.amountCents, 0);
  const approvedPlus = inWindow.filter((a) => a.status === 'approved' || a.status === 'funded').length;
  const declined = inWindow.filter((a) => a.status === 'declined').length;
  const decided = approvedPlus + declined;
  return {
    total: inWindow.length,
    approvedPlus,
    declined,
    decided,
    fundedCount,
    fundedCents,
    approvalRate: decided > 0 ? approvedPlus / decided : null,
    avgDealCents: fundedCount > 0 ? Math.round(fundedCents / fundedCount) : null,
    pullThrough: inWindow.length > 0 ? fundedCount / inWindow.length : null,
    start,
    end,
  };
}

/* Build the six KPI columns Brodie named, in display order, for a window:
   Applications received · Approval rate · Funded loans · Avg deal ·
   Pull-through · Declined. Deltas pass undefined (no prior period on record). */
function buildKpis(m: RawMetrics): PeriodMetrics['kpis'] {
  const noDelta: HeroDelta | null = null; // seam for real prior-period history.
  return [
    {
      label: 'Applications received',
      value: String(m.total),
      sub: m.total === 1 ? '1 record in period' : `${m.total} records in period`,
      delta: noDelta,
    },
    {
      label: 'Approval rate',
      value: m.approvalRate !== null ? fmtPct(m.approvalRate) : '—',
      sub: m.decided > 0 ? `${m.approvedPlus} of ${m.decided} decided` : 'no decided apps',
      delta: noDelta,
    },
    {
      label: 'Funded loans',
      value: String(m.fundedCount),
      sub: 'status = funded',
      delta: noDelta,
    },
    {
      label: 'Avg deal',
      value: m.avgDealCents !== null ? fmtUsd(m.avgDealCents) : '—',
      sub: 'per funded loan',
      delta: noDelta,
    },
    {
      label: 'Pull-through',
      value: m.pullThrough !== null ? fmtPct(m.pullThrough) : '—',
      sub: `${m.fundedCount} funded of ${m.total} received`,
      delta: noDelta,
    },
    {
      label: 'Declined',
      value: String(m.declined),
      sub: m.decided > 0 ? `${fmtPct(m.decided > 0 ? m.declined / m.decided : 0, 0)} of decided` : 'none decided',
      delta: noDelta,
    },
  ];
}

function windowLabel(m: RawMetrics, key: PeriodKey): string {
  if (m.total === 0) return 'no records in this period';
  const loans = `${m.fundedCount} ${m.fundedCount === 1 ? 'loan' : 'loans'}`;
  if (key === 'today') return `${fmtShortDay(m.end)} · ${loans}`;
  return `${fmtShortDay(m.start)} – ${fmtShortDay(m.end)} · ${loans}`;
}

const PERIOD_KEYS: PeriodKey[] = ['today', 'wtd', 'mtd', 'qtd', 'ytd', 't12', 'all'];

/* Default to the period that actually shows the demo data. The records sit in
   the trailing 12 months, so default = T12 (never empty on load); every other
   selector still functions and is honest. */
export const DEFAULT_PERIOD: PeriodKey = 't12';

/** The derived hero payload both pages hand straight to <HeroBand>. */
export interface CommandHero {
  /** "Tuesday, June 10" — the records-anchor date, formatted. */
  eyebrowDate: string;
  /** The seven period buckets the HeroBand switches between. */
  buckets: Record<PeriodKey, PeriodMetrics>;
}

/**
 * deriveCommandHero — the one function. Given the raw application records,
 * anchor "now" to the latest record date and compute every period bucket.
 * The Command Center and Insights pages both call this; the hero is identical
 * by construction.
 */
export function deriveCommandHero(rows: ApplicationRow[]): CommandHero {
  const sortedDates = rows.map((a) => a.date).sort();
  const firstDate = sortedDates[0];
  const lastDate = sortedDates[sortedDates.length - 1];

  const now = lastDate ? new Date(`${lastDate}T00:00:00Z`) : new Date('2026-05-09T00:00:00Z');

  const buckets = PERIOD_KEYS.reduce((acc, key) => {
    const { start, end } = periodWindow(key, now, firstDate);
    const m = metricsForWindow(rows, start, end);
    acc[key] = {
      windowLabel: windowLabel(m, key),
      fundedVolume: fmtUsd(m.fundedCents),
      kpis: buildKpis(m),
    };
    return acc;
  }, {} as Record<PeriodKey, PeriodMetrics>);

  return { eyebrowDate: fmtEyebrowDate(now), buckets };
}
