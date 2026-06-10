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
 * Palette (Brodie's reference rework #1 — "fuller, darker grey, light up on
 * hover"): bars rest at a SUBSTANTIAL slate-300 (#CBD5E1) so a full 12-month
 * series reads as a solid, alive chart rather than two faint ticks. On hover /
 * focus a bar LIGHTS UP to the light-blue accent (#3B82F6) with a smooth
 * colour transition, and surfaces the A&E value tooltip. No green/red here
 * (that's KPI-deltas only).
 *
 * The axis is a FULL trailing-12-months span (server-built, ending the current
 * month). Most months are now backfilled with SANCTIONED sample history (see
 * page.tsx) so the chart is full; any genuinely empty month still renders a
 * hairline baseline tick, never a fabricated bar. The panel footer carries an
 * honest "sample history" note when sample months are present.
 */

export interface MonthPoint {
  ym: string; // "2026-05"
  label: string; // "May 2026"
  short: string; // "May"
  /** Whether this month has ANY value (real OR sample) — drives clickable + tooltip. */
  populated: boolean;
  /** TRUE when this month's figure is sanctioned sample history, not live. */
  sample: boolean;
  /** Bar height in px (0 for empty months) — pre-computed server-side. */
  heightPx: number;
  /** Short on-bar value label, e.g. "12" or "$22K". */
  valueShort: string;
  /** Full tooltip phrase, e.g. "Mar 2026 · 1,000 submissions". */
  tooltip: string;
}

export function MonthlyChart({
  points,
  sampleNote,
}: {
  points: MonthPoint[];
  /** One short honest provenance line (e.g. "Representative sample · pending live data"). */
  sampleNote?: string;
}) {
  const [active, setActive] = useState<string | null>(null);
  const chartH = 168;

  return (
    <div>
      <div className="relative flex items-end gap-2" style={{ height: chartH }} role="list">
        {points.map((p) => {
          const isActive = active === p.ym;
          /* Only REAL months drill through — sample months have no records to
             open, so they show the bar + tooltip but aren't clickable. */
          const clickable = p.populated && !p.sample;
          const barInner = (
            <>
              {/* Value label sits in a soft grey chip so a full 12-bar series
                  isn't a wall of navy text (Brodie: "make the number background
                  grey, easier on the eyes"). */}
              <span
                className={`numeric rounded px-1 py-px text-[10px] leading-none transition-colors ${
                  !p.populated
                    ? 'text-transparent'
                    : isActive
                      ? 'bg-ink/10 text-ink'
                      : 'bg-line2 text-muted'
                }`}
              >
                {p.populated ? p.valueShort : ''}
              </span>
              {p.populated ? (
                <span
                  className={`w-full rounded-t-[2px] transition-colors duration-150 ${
                    isActive ? 'bg-ink' : 'bg-slate-300'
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

              {clickable ? (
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
                  aria-label={
                    p.populated ? `${p.tooltip}` : `${p.label}: no records`
                  }
                  tabIndex={p.populated ? 0 : undefined}
                  onFocus={() => p.populated && setActive(p.ym)}
                  onBlur={() => setActive((cur) => (cur === p.ym ? null : cur))}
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

      {sampleNote && (
        <p className="mt-2 text-[10.5px] text-soft">{sampleNote}</p>
      )}
    </div>
  );
}
