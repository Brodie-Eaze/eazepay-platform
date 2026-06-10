/**
 * Partner Health Score — one deterministic 0–100 number per partner so the
 * operator can scan the Control Panel and see who needs attention without
 * opening nine detail pages.
 *
 * Pure function: every input (roster row, live UI status, applications,
 * invoice state, the reference date) arrives as a parameter. No wall-clock
 * reads, no localStorage, no randomness — same inputs, same output, so the
 * vitest spec stays hermetic and the chip never flickers between renders.
 *
 * Formula
 * -------
 *   score = clamp( min( round(Σ weighted factors), statusCap ), 0, 100 )
 *
 * Status gate (a CAP, not a weight — suspension must dominate volume):
 *   Suspended → 25 · Pending → 60 · Approved → 100
 *
 * Factor A — Funding momentum (30 pts)
 *   20 pts: all-time net funded volume, log-scaled against a $250k anchor
 *           (log scale because the roster spans $0 → $312k; a linear scale
 *           would make everyone below Atlas look dead).
 *   10 pts: funded-deal count, linear to a 10-deal anchor.
 *
 * Factor B — Approval quality (25 pts)
 *   (approved + funded) / decided, where decided = approved + funded +
 *   declined. Pipeline rows (submitted / in_review) are not evidence either
 *   way, so they stay out of the denominator. Zero decided apps ⇒ neutral
 *   credit (see below) — Meridian has zero application rows on purpose.
 *
 * Factor C — Activity recency (25 pts)
 *   Days since the newest application date (fallback: approvedOn). Full
 *   marks ≤ 7 days, linear decay to 0 at 60 days. The reference date is an
 *   injected parameter (`asOf`) — never `new Date()` inside this module.
 *
 * Factor D — Billing health (20 pts)
 *   Starts at full; each live (not voided, not paid, not draft) overdue
 *   invoice burns a fraction of the factor scaled by the collections-lane
 *   dunning stages (1–6d −25%, 7–14d −50%, 15–29d −75%, 30d+ −100%); a
 *   disputed confirm burns −25%. Invoice overrides live ONLY in
 *   localStorage, so callers pass them in and "no invoice data" is the
 *   common case ⇒ FULL credit, never a penalty.
 *
 * Neutral credit: a factor with no underlying data earns 70% of its weight
 * instead of zero — missing data is unknown, not bad.
 *
 * New-partner floor: zero funding history (no funded deals, no volume, no
 * applications) floors the score at 50 — "watch", never "at-risk" — with
 * the reason "No funding history yet". New is unproven, not failing.
 * Suspension still wins over the floor.
 *
 * Bands: ≥80 healthy · 50–79 watch · <50 at-risk — mapped onto the same
 * semantic tones StatusPill already uses (success / warning / danger).
 *
 * Explicitly NOT scored (the data does not exist in master-data — do not
 * invent it): chargebacks, refunds, per-partner webhook health, payout
 * failures, login recency.
 */
import type { ApplicationRow, PartnerSummary } from './master-data';
import type { InvoiceOverride, InvoiceStatus } from './invoicing';
import { daysOverdue } from './billing-collections';

export type HealthBand = 'healthy' | 'watch' | 'at-risk';
export type UiPartnerStatus = 'Approved' | 'Pending' | 'Suspended';

export interface HealthFactor {
  key: 'funding' | 'approval' | 'recency' | 'billing';
  label: string;
  /** Earned points, rounded to 0.1. */
  points: number;
  /** Factor weight (max earnable points). */
  max: number;
  detail: string;
}

export interface PartnerHealth {
  /** 0–100 integer. */
  score: number;
  band: HealthBand;
  /** Human one-liners for the top factors dragging the score. Max 3, most important first. */
  reasons: string[];
  factors: HealthFactor[];
}

/**
 * Minimal invoice shape the score needs — derived from localStorage
 * overrides by the caller (see invoiceHealthFromOverrides) so this module
 * never touches the browser.
 */
export interface InvoiceHealthInput {
  invoiceNo: string;
  status: InvoiceStatus;
  dueDate?: string; // ISO YYYY-MM-DD
  voided: boolean;
  disputed: boolean;
}

export interface HealthContext {
  /** Live UI status (Suspend/Reactivate is session-local React state). Defaults from partner.status. */
  uiStatus?: UiPartnerStatus;
  /** This partner's application rows (applicationsForPartner). Default: none. */
  applications?: ApplicationRow[];
  /** This partner's invoice state from localStorage overrides. Default: no data ⇒ neutral. */
  invoices?: InvoiceHealthInput[];
  /** Reference date for recency/overdue math — REQUIRED so the score is deterministic. */
  asOf: Date | string;
}

/* ----------------------------------------------------------------------- */
/*  Tuning constants                                                        */
/* ----------------------------------------------------------------------- */

const WEIGHTS = { funding: 30, approval: 25, recency: 25, billing: 20 } as const;
const STATUS_CAP: Record<UiPartnerStatus, number> = {
  Approved: 100,
  Pending: 60,
  Suspended: 25,
};
/** A factor with no data earns 70% of its weight — unknown, not bad. */
const NEUTRAL_CREDIT = 0.7;
/** $250k all-time net ≈ full volume marks (top of the current roster). */
const VOLUME_ANCHOR_THOUSANDS = 250;
/** 10 funded deals ≈ full count marks. */
const COUNT_ANCHOR = 10;
const RECENCY_FULL_DAYS = 7;
const RECENCY_ZERO_DAYS = 60;
/** Floor for partners with zero funding history — watch, never at-risk. */
const NEW_PARTNER_FLOOR = 50;

const DAY_MS = 24 * 60 * 60 * 1000;

export const BAND_LABEL: Record<HealthBand, string> = {
  healthy: 'Healthy',
  watch: 'Watch',
  'at-risk': 'At-risk',
};

/** Text-token class per band — the same semantic tones StatusPill uses. */
export const BAND_TEXT_CLASS: Record<HealthBand, string> = {
  healthy: 'text-success',
  watch: 'text-warning',
  'at-risk': 'text-danger',
};

/* ----------------------------------------------------------------------- */
/*  Helpers                                                                 */
/* ----------------------------------------------------------------------- */

function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, n));
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function fmtUsd(cents: number): string {
  const d = cents / 100;
  if (d >= 1_000_000) return `$${(d / 1_000_000).toFixed(1)}M`;
  if (d >= 1_000) return `$${(d / 1_000).toFixed(1)}k`;
  return `$${Math.round(d)}`;
}

function deriveUiStatus(s: PartnerSummary['status']): UiPartnerStatus {
  return s === 'approved' ? 'Approved' : s === 'pending' ? 'Pending' : 'Suspended';
}

/** Fraction of the billing factor one overdue invoice burns, by dunning stage. */
function overduePenalty(days: number): number {
  if (days >= 30) return 1; // escalated
  if (days >= 15) return 0.75; // collections
  if (days >= 7) return 0.5; // reminder_2
  if (days >= 1) return 0.25; // reminder_1
  return 0;
}

function bandFor(score: number): HealthBand {
  if (score >= 80) return 'healthy';
  if (score >= 50) return 'watch';
  return 'at-risk';
}

/**
 * Project localStorage invoice overrides onto the minimal shape the score
 * needs. Same `INV-<periodId>-<partnerId>` suffix match the detail-page
 * BillingTab uses. Pure — the caller reads localStorage (readInvoiceOverrides)
 * and passes the record in.
 */
export function invoiceHealthFromOverrides(
  overrides: Record<string, InvoiceOverride>,
  partnerId: string,
): InvoiceHealthInput[] {
  return Object.entries(overrides)
    .filter(([invoiceNo]) => invoiceNo.endsWith(`-${partnerId}`))
    .map(([invoiceNo, ov]) => ({
      invoiceNo,
      status: ov.status ?? 'draft',
      dueDate: ov.dueDate,
      voided: !!ov.voidedAt,
      disputed: ov.confirm?.state === 'disputed',
    }));
}

/* ----------------------------------------------------------------------- */
/*  Score                                                                   */
/* ----------------------------------------------------------------------- */

export function computeHealthScore(partner: PartnerSummary, ctx: HealthContext): PartnerHealth {
  const uiStatus = ctx.uiStatus ?? deriveUiStatus(partner.status);
  const applications = ctx.applications ?? [];
  const invoices = ctx.invoices ?? [];
  const asOf = ctx.asOf instanceof Date ? ctx.asOf : new Date(ctx.asOf);
  const asOfMs = asOf.getTime();

  /** Reason candidates, ranked by how many points the factor is leaving on the table. */
  const candidates: Array<{ priority: number; text: string }> = [];
  const factors: HealthFactor[] = [];

  const brandNew = partner.fundedCount === 0 && partner.netCents === 0 && applications.length === 0;

  /* -- Factor A: funding momentum ---------------------------------------- */
  const thousands = partner.netCents / 100 / 1000;
  const volumeRatio = clamp(
    Math.log10(thousands + 1) / Math.log10(VOLUME_ANCHOR_THOUSANDS + 1),
    0,
    1,
  );
  const countRatio = clamp(partner.fundedCount / COUNT_ANCHOR, 0, 1);
  const fundingPts = round1(20 * volumeRatio + 10 * countRatio);
  factors.push({
    key: 'funding',
    label: 'Funding momentum',
    points: fundingPts,
    max: WEIGHTS.funding,
    detail: `${fmtUsd(partner.netCents)} all-time net · ${partner.fundedCount} funded`,
  });
  if (fundingPts / WEIGHTS.funding < 0.6) {
    candidates.push({
      priority: WEIGHTS.funding - fundingPts,
      text: brandNew
        ? 'No funding history yet'
        : `Low funding momentum — ${fmtUsd(partner.netCents)} across ${partner.fundedCount} funded deal${partner.fundedCount === 1 ? '' : 's'}`,
    });
  }

  /* -- Factor B: approval quality ----------------------------------------- */
  const decidedRows = applications.filter(
    (a) => a.status === 'approved' || a.status === 'funded' || a.status === 'declined',
  );
  const decided = decidedRows.length;
  let approvalPts: number;
  let approvalDetail: string;
  if (decided === 0) {
    approvalPts = round1(WEIGHTS.approval * NEUTRAL_CREDIT);
    approvalDetail = 'No decided applications — neutral credit';
  } else {
    const positives = decidedRows.filter((a) => a.status !== 'declined').length;
    const rate = positives / decided;
    approvalPts = round1(WEIGHTS.approval * rate);
    approvalDetail = `${positives}/${decided} decided apps approved or funded`;
    if (rate < 0.6) {
      candidates.push({
        priority: WEIGHTS.approval - approvalPts,
        text: `Approval rate ${Math.round(rate * 100)}% across ${decided} decided app${decided === 1 ? '' : 's'}`,
      });
    }
  }
  factors.push({
    key: 'approval',
    label: 'Approval quality',
    points: approvalPts,
    max: WEIGHTS.approval,
    detail: approvalDetail,
  });

  /* -- Factor C: activity recency ------------------------------------------ */
  const dateStrings = applications.map((a) => a.date);
  if (dateStrings.length === 0 && partner.approvedOn) dateStrings.push(partner.approvedOn);
  let recencyPts: number;
  let recencyDetail: string;
  if (dateStrings.length === 0) {
    recencyPts = round1(WEIGHTS.recency * NEUTRAL_CREDIT);
    recencyDetail = 'No activity dates on file — neutral credit';
  } else {
    const lastMs = Math.max(...dateStrings.map((d) => new Date(d).getTime()));
    const daysSince = Math.max(0, Math.floor((asOfMs - lastMs) / DAY_MS));
    const ratio =
      daysSince <= RECENCY_FULL_DAYS
        ? 1
        : daysSince >= RECENCY_ZERO_DAYS
          ? 0
          : 1 - (daysSince - RECENCY_FULL_DAYS) / (RECENCY_ZERO_DAYS - RECENCY_FULL_DAYS);
    recencyPts = round1(WEIGHTS.recency * ratio);
    recencyDetail = `Last activity ${daysSince}d ago`;
    if (daysSince >= 30) {
      candidates.push({
        priority: WEIGHTS.recency - recencyPts,
        text: `No application activity in ${daysSince} days`,
      });
    }
  }
  factors.push({
    key: 'recency',
    label: 'Activity recency',
    points: recencyPts,
    max: WEIGHTS.recency,
    detail: recencyDetail,
  });

  /* -- Factor D: billing health -------------------------------------------- */
  let penalty = 0;
  let overdueCount = 0;
  let worstOverdueDays = 0;
  let disputedCount = 0;
  for (const inv of invoices) {
    if (inv.voided || inv.status === 'paid') continue;
    if (inv.disputed) {
      disputedCount += 1;
      penalty += 0.25;
    }
    if (inv.status === 'draft') continue; // never sent — can't be late
    const days = inv.dueDate ? daysOverdue(inv.dueDate, asOf) : inv.status === 'overdue' ? 1 : 0;
    const p = overduePenalty(days);
    if (p > 0) {
      overdueCount += 1;
      worstOverdueDays = Math.max(worstOverdueDays, days);
      penalty += p;
    }
  }
  const billingPts = round1(WEIGHTS.billing * (1 - clamp(penalty, 0, 1)));
  factors.push({
    key: 'billing',
    label: 'Billing health',
    points: billingPts,
    max: WEIGHTS.billing,
    detail:
      invoices.length === 0
        ? 'No invoice data — assumed current'
        : overdueCount > 0 || disputedCount > 0
          ? `${overdueCount} overdue · ${disputedCount} disputed`
          : 'All invoices current',
  });
  if (overdueCount > 0 || disputedCount > 0) {
    const parts: string[] = [];
    if (overdueCount > 0)
      parts.push(`${overdueCount} overdue invoice${overdueCount === 1 ? '' : 's'}`);
    if (disputedCount > 0)
      parts.push(
        overdueCount > 0
          ? `${disputedCount} disputed`
          : `${disputedCount} disputed invoice${disputedCount === 1 ? '' : 's'}`,
      );
    candidates.push({ priority: WEIGHTS.billing - billingPts, text: parts.join(' · ') });
  }

  /* -- Total, cap, floor, band --------------------------------------------- */
  const raw = clamp(Math.round(factors.reduce((s, f) => s + f.points, 0)), 0, 100);
  let score = Math.min(raw, STATUS_CAP[uiStatus]);
  if (brandNew && uiStatus !== 'Suspended') score = Math.max(score, NEW_PARTNER_FLOOR);

  /* -- Reasons: status gate first, then biggest point shortfalls ----------- */
  const reasons: string[] = [];
  if (uiStatus === 'Suspended') reasons.push('Partner suspended — score capped');
  else if (uiStatus === 'Pending') reasons.push('Approval pending — score capped');
  candidates.sort((a, b) => b.priority - a.priority);
  for (const c of candidates) {
    if (reasons.length >= 3) break;
    reasons.push(c.text);
  }

  return { score, band: bandFor(score), reasons, factors };
}
