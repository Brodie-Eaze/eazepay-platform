/**
 * Client Data — the Highsale enrichment view-model.
 *
 * Brodie's vision: every person who fills in an intake form gets pinged
 * against the Highsale API, which pushes back a JSON of 100+ data points
 * (annual income · available credit · DTI · credit score · lines of
 * credit · delinquency · …). This file maps that (not-yet-wired) JSON
 * into a clean, A&E-shaped view-model so the Client Data pages can render
 * the vision today.
 *
 * HONESTY CONTRACT (the ONE sanctioned mock per Brodie):
 *   • REAL fields come straight off the master applications[] row that
 *     already exists: name, email, FICO, amount requested, status,
 *     vertical, merchant, application date.
 *   • SAMPLE fields (income, DTI, lines, delinquency, utilisation, etc.)
 *     are DERIVED — a PURE, DETERMINISTIC function of the client's REAL
 *     fico + amount. No randomness. The same client always renders the
 *     same numbers, and the numbers are internally consistent (a 740-FICO
 *     applicant doesn't show 9 delinquencies). Every sample field is
 *     labelled "sample · pending Highsale API" at the surface — we never
 *     claim it is live.
 *
 * When the real Highsale integration lands, this module becomes the
 * mapper from the API JSON to the same `ClientProfile` shape and the
 * "sample" labels come off.
 */

import {
  applications,
  type ApplicationRow,
} from './master-data';

/* ----------------------------------------------------------------------- */
/*  FICO bands — kept in lockstep with the Command-Center CreditDonut so a  */
/*  deep-link from a donut segment lands on the matching cohort here.       */
/*  Donut keys: 760+ / 700-759 / 660-699 / 620-659 / <620.                  */
/*  The list page's ?band= filter accepts the four named cohorts the task   */
/*  calls out (prime / near-prime / subprime / deep-subprime) AND folds     */
/*  super-prime (760+) into prime so the top of the ramp deep-links too.    */
/* ----------------------------------------------------------------------- */

export type FicoBandKey = 'prime' | 'near-prime' | 'subprime' | 'deep-subprime';

export interface FicoBand {
  key: FicoBandKey;
  label: string;
  /** Inclusive lower bound; upper is the next band's lower − 1. */
  min: number;
  max: number;
}

/** The four named cohorts the list filter exposes. "Prime" spans 700+ so
 *  it folds the donut's 760+ super-prime segment in (deep-link parity). */
export const FICO_BANDS: FicoBand[] = [
  { key: 'prime', label: 'Prime', min: 700, max: 850 },
  { key: 'near-prime', label: 'Near-prime', min: 660, max: 699 },
  { key: 'subprime', label: 'Subprime', min: 620, max: 659 },
  { key: 'deep-subprime', label: 'Deep subprime', min: 300, max: 619 },
];

/** The deep-subprime floor band — the guaranteed fallback. Non-null by
 *  construction (FICO_BANDS is a non-empty literal). */
const FLOOR_BAND: FicoBand = FICO_BANDS[FICO_BANDS.length - 1]!;

export function bandForFico(fico: number): FicoBand {
  return FICO_BANDS.find((b) => fico >= b.min && fico <= b.max) ?? FLOOR_BAND;
}

export function bandByKey(key: string | null | undefined): FicoBand | null {
  if (!key) return null;
  // The Credit-Insights donut splits the top of the ramp into a 5th
  // "super-prime" (760+) segment, but this list folds super-prime into prime
  // (700–850). Alias the donut's slug so its top slice still deep-links here.
  const normalized = key === 'super-prime' ? 'prime' : key;
  return FICO_BANDS.find((b) => b.key === normalized) ?? null;
}

/* ----------------------------------------------------------------------- */
/*  Vertical (brand) labels — applications[].product → display brand        */
/* ----------------------------------------------------------------------- */

export const PRODUCT_BRAND: Record<ApplicationRow['product'], string> = {
  'med-pay': 'MedPay',
  'trade-pay': 'TradePay',
  'coach-pay': 'CoachPay',
};

export const STATUS_LABEL: Record<ApplicationRow['status'], string> = {
  submitted: 'Submitted',
  in_review: 'In review',
  approved: 'Approved',
  funded: 'Funded',
  declined: 'Declined',
};

/* ----------------------------------------------------------------------- */
/*  Deterministic helpers — pure, seeded off the REAL fico + amountCents.   */
/*  No Math.random anywhere. Same inputs → same outputs, forever.           */
/* ----------------------------------------------------------------------- */

/** A small stable hash of two integers → [0, 1). Pure. */
function unit(a: number, b: number, salt: number): number {
  // xorshift-ish mix of the two seeds + a per-field salt. Deterministic.
  let h = (a * 2654435761) ^ (b * 40503) ^ (salt * 2246822519);
  h = Math.imul(h ^ (h >>> 15), 2246822519);
  h = Math.imul(h ^ (h >>> 13), 3266489917);
  h = (h ^ (h >>> 16)) >>> 0;
  return h / 4294967296;
}

/** Map [0,1) to an integer in [lo, hi]. */
function pick(u: number, lo: number, hi: number): number {
  return lo + Math.round(u * (hi - lo));
}

/** Deterministic pick from a non-empty array — never returns undefined.
 *  (Satisfies noUncheckedIndexedAccess without a non-null assertion.) */
function pickFrom<T>(arr: readonly T[], u: number, fallback: T): T {
  return arr[pick(u, 0, arr.length - 1)] ?? fallback;
}

/** 0..1 quality factor — higher FICO = stronger profile. Pure. */
function ficoQuality(fico: number): number {
  // 580 → 0, 820 → 1, clamped.
  return Math.max(0, Math.min(1, (fico - 580) / (820 - 580)));
}

/* ----------------------------------------------------------------------- */
/*  The mapped profile — the "100+ data points" the Highsale JSON returns.  */
/*  `real: true` fields come off the application row; everything else is    */
/*  deterministic-sample (labelled at the surface).                         */
/* ----------------------------------------------------------------------- */

export interface ClientSummary {
  id: string;
  name: string;
  email: string;
  vertical: string; // brand label
  merchant: string;
  fico: number;
  band: FicoBand;
  status: ApplicationRow['status'];
  date: string;
  amountCents: number;
  /** Sample-derived. */
  annualIncomeCents: number;
  dti: number; // %, e.g. 31
  hasDelinquency: boolean;
}

export interface ClientProfile extends ClientSummary {
  // Identity (mostly real; phone/DOB/address are sample)
  phone: string;
  dobMasked: string;
  addressState: string;
  // Credit
  scoreBandLabel: string;
  inquiries12mo: number;
  oldestAccountMonths: number;
  openAccounts: number;
  // Income & capacity (sample)
  monthlyIncomeCents: number;
  employmentStatus: string;
  availableCreditCents: number;
  utilizationPct: number;
  // Lines of credit (sample)
  revolvingLines: number;
  installmentLines: number;
  totalCreditLimitCents: number;
  totalBalanceCents: number;
  // Risk (sample)
  delinquencies30: number;
  delinquencies60: number;
  delinquencies90: number;
  collections: number;
  publicRecords: number;
  bankruptcies: number;
  // The application (real)
  lender: string;
  product: ApplicationRow['product'];
}

const US_STATES = [
  'CA', 'TX', 'FL', 'NY', 'AZ', 'CO', 'WA', 'MA', 'OR', 'IL',
  'GA', 'NC', 'PA', 'OH', 'MI', 'VA',
];

const EMPLOYMENT = ['W-2 · Full-time', 'W-2 · Full-time', 'Self-employed', '1099 · Contract'];

/** Stable, masked DOB derived from the seeds — always shows masked. */
function dobMasked(seedA: number, seedB: number): string {
  const year = pick(unit(seedA, seedB, 91), 1968, 1999);
  return `••/••/${year}`;
}

function summaryFrom(app: ApplicationRow): ClientSummary {
  const q = ficoQuality(app.fico);
  const amt = app.amountCents;
  const seedA = app.fico;
  const seedB = Math.round(amt / 100);

  // Income scales with FICO quality + a deterministic spread, and is at
  // least ~3× the amount requested so the request reads as serviceable.
  const baseIncome = 38_000 + Math.round(q * 142_000); // $38k..$180k
  const incomeJitter = pick(unit(seedA, seedB, 1), -6_000, 9_000);
  const annualIncome = Math.max(Math.round(amt / 100) * 3, baseIncome + incomeJitter);
  const annualIncomeCents = annualIncome * 100;

  // DTI inversely tracks FICO quality — strong files carry less debt load.
  const dti = pick(unit(seedA, seedB, 2), 12, 48) - Math.round(q * 14); // ~12..48 trending lower with quality

  // Delinquency presence is rare for prime, common deep-subprime.
  const delinqRoll = unit(seedA, seedB, 3);
  const hasDelinquency = delinqRoll > 0.35 + q * 0.55; // ~0% prime → ~65% deep-subprime

  return {
    id: app.id,
    name: app.customer,
    email: app.customerEmail,
    vertical: PRODUCT_BRAND[app.product],
    merchant: app.partner,
    fico: app.fico,
    band: bandForFico(app.fico),
    status: app.status,
    date: app.date,
    amountCents: amt,
    annualIncomeCents,
    dti: Math.max(6, dti),
    hasDelinquency,
  };
}

/** Build the full, dense profile for one application id. Pure + stable. */
export function profileFor(app: ApplicationRow): ClientProfile {
  const s = summaryFrom(app);
  const q = ficoQuality(app.fico);
  const seedA = app.fico;
  const seedB = Math.round(app.amountCents / 100);

  const monthlyIncomeCents = Math.round(s.annualIncomeCents / 12);

  // Credit depth grows with quality.
  const openAccounts = pick(unit(seedA, seedB, 10), 3, 9) + Math.round(q * 6);
  const revolvingLines = pick(unit(seedA, seedB, 11), 2, 5) + Math.round(q * 3);
  const installmentLines = Math.max(0, openAccounts - revolvingLines);
  const oldestAccountMonths = pick(unit(seedA, seedB, 12), 18, 60) + Math.round(q * 180);
  const inquiries12mo = Math.max(0, pick(unit(seedA, seedB, 13), 0, 7) - Math.round(q * 3));

  // Limits / balances. Utilisation falls with quality.
  const totalCreditLimit = (8_000 + Math.round(q * 60_000) + pick(unit(seedA, seedB, 14), 0, 9_000)) * 100;
  const utilizationPct = Math.max(3, pick(unit(seedA, seedB, 15), 14, 72) - Math.round(q * 30));
  const totalBalance = Math.round((totalCreditLimit * utilizationPct) / 100);
  const availableCredit = Math.max(0, totalCreditLimit - totalBalance);

  // Risk markers — gated by the same hasDelinquency signal so they stay
  // self-consistent (no delinquency → zero across the board).
  const delinquencies30 = s.hasDelinquency ? pick(unit(seedA, seedB, 20), 1, 3) : 0;
  const delinquencies60 = s.hasDelinquency && unit(seedA, seedB, 21) > 0.5 ? pick(unit(seedA, seedB, 22), 0, 2) : 0;
  const delinquencies90 = s.hasDelinquency && unit(seedA, seedB, 23) > 0.7 ? pick(unit(seedA, seedB, 24), 0, 1) : 0;
  const collections = s.hasDelinquency && unit(seedA, seedB, 25) > 0.6 ? pick(unit(seedA, seedB, 26), 0, 1) : 0;
  const publicRecords = q < 0.25 && unit(seedA, seedB, 27) > 0.7 ? 1 : 0;
  const bankruptcies = q < 0.18 && unit(seedA, seedB, 28) > 0.85 ? 1 : 0;

  const a = applications.find((x) => x.id === app.id) ?? app;

  return {
    ...s,
    phone: phoneFor(seedA, seedB),
    dobMasked: dobMasked(seedA, seedB),
    addressState: pickFrom(US_STATES, unit(seedA, seedB, 30), 'CA'),
    scoreBandLabel: s.band.label,
    inquiries12mo,
    oldestAccountMonths,
    openAccounts,
    monthlyIncomeCents,
    employmentStatus: pickFrom(EMPLOYMENT, unit(seedA, seedB, 31), 'W-2 · Full-time'),
    availableCreditCents: availableCredit,
    utilizationPct,
    revolvingLines,
    installmentLines,
    totalCreditLimitCents: totalCreditLimit,
    totalBalanceCents: totalBalance,
    delinquencies30,
    delinquencies60,
    delinquencies90,
    collections,
    publicRecords,
    bankruptcies,
    lender: a.lender,
    product: a.product,
  };
}

function phoneFor(seedA: number, seedB: number): string {
  const area = pick(unit(seedA, seedB, 40), 201, 989);
  const mid = pick(unit(seedA, seedB, 41), 200, 999);
  const last = pick(unit(seedA, seedB, 42), 1000, 9999);
  return `(${area}) ${mid}-${last}`;
}

/* ----------------------------------------------------------------------- */
/*  Roster builders — one client per application row.                       */
/* ----------------------------------------------------------------------- */

/** Every client (one per application), as list-shaped summaries. */
export function allClientSummaries(): ClientSummary[] {
  return applications.map(summaryFrom);
}

/** Find one client's full profile by application id. */
export function findClientProfile(id: string): ClientProfile | null {
  const app = applications.find((a) => a.id === id);
  return app ? profileFor(app) : null;
}

/* ----------------------------------------------------------------------- */
/*  CSV export — flat, honest, marks every sample field.                    */
/* ----------------------------------------------------------------------- */

function csvCell(v: string | number): string {
  const s = String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/**
 * One-client CSV: a 3-column sheet (Field, Value, Source) so the export is
 * honest on its face — every row is tagged "real" or "sample (Highsale —
 * pending)". Dollar values export as whole-dollar numbers.
 */
export function profileToCsv(p: ClientProfile): string {
  const usd = (c: number) => Math.round(c / 100);
  const rows: Array<[string, string | number, 'real' | 'sample']> = [
    ['Client name', p.name, 'real'],
    ['Email', p.email, 'real'],
    ['Phone', p.phone, 'sample'],
    ['Date of birth (masked)', p.dobMasked, 'sample'],
    ['State', p.addressState, 'sample'],
    ['Vertical', p.vertical, 'real'],
    ['Merchant', p.merchant, 'real'],
    ['Application date', p.date, 'real'],
    ['Application id', p.id, 'real'],
    ['FICO score', p.fico, 'real'],
    ['Score band', p.scoreBandLabel, 'real'],
    ['Hard inquiries (12mo)', p.inquiries12mo, 'sample'],
    ['Oldest account (months)', p.oldestAccountMonths, 'sample'],
    ['Open accounts', p.openAccounts, 'sample'],
    ['Annual income (USD)', usd(p.annualIncomeCents), 'sample'],
    ['Monthly income (USD)', usd(p.monthlyIncomeCents), 'sample'],
    ['Employment status', p.employmentStatus, 'sample'],
    ['DTI ratio (%)', p.dti, 'sample'],
    ['Available credit (USD)', usd(p.availableCreditCents), 'sample'],
    ['Credit utilisation (%)', p.utilizationPct, 'sample'],
    ['Revolving lines', p.revolvingLines, 'sample'],
    ['Installment lines', p.installmentLines, 'sample'],
    ['Total credit limit (USD)', usd(p.totalCreditLimitCents), 'sample'],
    ['Total balance (USD)', usd(p.totalBalanceCents), 'sample'],
    ['Delinquencies 30d', p.delinquencies30, 'sample'],
    ['Delinquencies 60d', p.delinquencies60, 'sample'],
    ['Delinquencies 90d', p.delinquencies90, 'sample'],
    ['Collections', p.collections, 'sample'],
    ['Public records', p.publicRecords, 'sample'],
    ['Bankruptcies', p.bankruptcies, 'sample'],
    ['Amount requested (USD)', usd(p.amountCents), 'real'],
    ['Lender routed', p.lender, 'real'],
    ['Status', STATUS_LABEL[p.status], 'real'],
  ];
  const header = ['Field', 'Value', 'Source'].map(csvCell).join(',');
  const body = rows
    .map(([f, v, src]) =>
      [
        csvCell(f),
        csvCell(v),
        csvCell(src === 'real' ? 'real' : 'sample (Highsale — pending)'),
      ].join(','),
    )
    .join('\n');
  return `${header}\n${body}\n`;
}
