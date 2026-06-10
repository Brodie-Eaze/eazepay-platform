/**
 * One age/relative-time helper — shared by the live queue (/queue) and
 * the lifecycle case view (/queue/[appId]). TIME is a first-class signal
 * on every operational surface (THE-EDGE: "show MONEY and TIME on every
 * operational surface — what's funding, what's aging, what's at risk").
 *
 * Deliberately ONE helper so we don't grow a 17th formatter. The
 * deal-detail page keeps its own `fmtRel` for the second-by-second
 * real-time stream tail; this module is the operator-surface ("2h",
 * "3d") form plus the SLA-aging classification the queue's "Stuck"
 * filter and the aging flag both read from.
 */

/** ms in an hour / day — named so the call sites read clearly. */
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/**
 * Compact age label for a timestamp: "just now", "2h", "3d".
 * Minutes resolve to "Nm" under an hour; hours to "Nh" under a day;
 * days thereafter. Sub-minute reads as "just now" — the operator
 * doesn't need second precision on a work queue.
 */
export function ageLabel(fromIso: string | Date, now: number = Date.now()): string {
  const from = typeof fromIso === 'string' ? new Date(fromIso).getTime() : fromIso.getTime();
  const ms = now - from;
  if (!Number.isFinite(ms) || ms < 60_000) return 'just now';
  const mins = Math.floor(ms / 60_000);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(ms / HOUR_MS);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(ms / DAY_MS);
  return `${days}d`;
}

/** Whole hours since `fromIso` — the raw signal the SLA test reads. */
export function ageHours(fromIso: string | Date, now: number = Date.now()): number {
  const from = typeof fromIso === 'string' ? new Date(fromIso).getTime() : fromIso.getTime();
  return (now - from) / HOUR_MS;
}

/** Default SLA window for "stuck" — an undecided application older than
 *  this many hours is aging past the desk's response target. 48h is the
 *  conservative ops default; the real per-vertical SLA lands with the
 *  decisioning service. */
export const STUCK_SLA_HOURS = 48;

/**
 * An application is "aging" when it's still open (not terminal) and has
 * sat longer than the SLA window. Terminal states (funded / declined)
 * are never aging — the work is done. This is the single source of
 * truth for both the "Stuck" filter count and the per-row aging flag.
 */
export function isAging(
  status: 'submitted' | 'in_review' | 'approved' | 'funded' | 'declined',
  createdAtIso: string | Date,
  now: number = Date.now(),
): boolean {
  if (status === 'funded' || status === 'declined') return false;
  return ageHours(createdAtIso, now) > STUCK_SLA_HOURS;
}
