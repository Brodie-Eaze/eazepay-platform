'use client';

import Link from 'next/link';
import { useState } from 'react';

/**
 * Command Center monthly chart — CLIENT component (Brodie ask #1: hover a
 * bar → see its number).
 *
 * The server page derives the month buckets (real application dates) and
 * passes them in already-formatted. This component owns ONLY the hover
 * interactivity: pointing at / focusing a populated bar surfaces a small
 * A&E tooltip with that month's exact value (e.g. "Mar 2026 · 1,000
 * submissions" / "Feb 2026 · $22,000 funded").
 *
 * Honesty rules preserved from the server original:
 *   - Each populated bar is still a click-through Link → /applications?month=YYYY-MM.
 *   - Empty months stay INERT: no bar, no tooltip, no fabricated value — a
 *     hairline dashed baseline tick only.
 *
 * Palette: bars are LIGHT GREY (Brodie's reference note — "blue is a bit too
 * much, use light grey"): slate-200 (#E2E8F0) resting, a touch darker
 * (slate-300 / #CBD5E1) on hover. Tooltip is a hairline card, tabular
 * numerics, navy text. No blue, no green/red here (that's KPI-deltas only).
 *
 * The axis is a FULL trailing-12-months span (server-built, ending the current
 * month), so every chart shows 12 columns even when a month has zero records —
 * those render a hairline baseline tick, never a fabricated bar.
 */

export interface MonthPoint {
  ym: string; // "2026-05"
  label: string; // "May 2026"
  short: string; // "May"
  /** Whether this month has ANY application records (drives clickable + tooltip). */
  populated: boolean;
  /** Bar height in px (0 for empty months) — pre-computed server-side. */
  heightPx: number;
  /** Short on-bar value label, e.g. "12" or "$22K". */
  valueShort: string;
  /** Full tooltip phrase, e.g. "Mar 2026 · 1,000 submissions". */
  tooltip: string;
}

export function MonthlyChart({
  points,
  metricNote,
}: {
  points: MonthPoint[];
  metricNote: string;
}) {
  const [active, setActive] = useState<string | null>(null);
  const chartH = 168;

  return (
    <div>
      <div className="relative flex items-end gap-2" style={{ height: chartH }} role="list">
        {points.map((p) => {
          const isActive = active === p.ym;
          const barInner = (
            <>
              <span
                className={`numeric text-[10px] leading-none ${p.populated ? 'text-ink2' : 'text-soft/60'}`}
              >
                {p.populated ? p.valueShort : ''}
              </span>
              {p.populated ? (
                <span
                  className={`w-full rounded-t-sm transition-colors ${
                    isActive ? 'bg-slate-300' : 'bg-slate-200'
                  }`}
                  style={{ height: Math.max(p.heightPx, 3) }}
                />
              ) : (
                /* Empty month — a hairline baseline tick, never a fake bar. */
                <span className="w-full border-t border-dashed border-line" />
              )}
            </>
          );

          return (
            <div
              key={p.ym}
              role="listitem"
              className="relative flex-1 min-w-0 flex flex-col items-center justify-end gap-1 h-full"
              onMouseEnter={() => p.populated && setActive(p.ym)}
              onMouseLeave={() => setActive((cur) => (cur === p.ym ? null : cur))}
            >
              {/* Hover/focus tooltip — A&E hairline card, only for populated months. */}
              {p.populated && isActive && (
                <div
                  role="tooltip"
                  className="numeric pointer-events-none absolute bottom-full left-1/2 z-10 mb-1.5 -translate-x-1/2 whitespace-nowrap rounded-md bg-white px-2.5 py-1.5 text-[11px] font-medium tracking-tight text-ink"
                  style={{ boxShadow: '0 1px 0 rgba(15,23,42,0.04), 0 0 0 1px rgba(15,23,42,0.08)' }}
                >
                  {p.tooltip}
                </div>
              )}

              {p.populated ? (
                <Link
                  href={`/applications?month=${p.ym}`}
                  title={`${p.tooltip} — open ${p.label} applications`}
                  aria-label={`${p.tooltip}. Open ${p.label} applications.`}
                  onFocus={() => setActive(p.ym)}
                  onBlur={() => setActive((cur) => (cur === p.ym ? null : cur))}
                  className="group flex flex-col items-center justify-end gap-1 w-full h-full rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-border-focus"
                >
                  {barInner}
                </Link>
              ) : (
                <div
                  className="flex flex-col items-center justify-end gap-1 w-full h-full"
                  aria-label={`${p.label}: no records`}
                >
                  {barInner}
                </div>
              )}
            </div>
          );
        })}
      </div>

      <div className="mt-2 flex gap-2 border-t border-line2 pt-2">
        {points.map((p) => (
          <div
            key={p.ym}
            className={`flex-1 min-w-0 text-center text-[10px] ${p.populated ? 'text-muted' : 'text-soft/60'}`}
          >
            {p.short}
          </div>
        ))}
      </div>

      <p className="mt-2 text-[10.5px] text-soft">
        {metricNote} · hover a month for its exact value · click to open its applications · empty
        months carry no records.
      </p>
    </div>
  );
}
