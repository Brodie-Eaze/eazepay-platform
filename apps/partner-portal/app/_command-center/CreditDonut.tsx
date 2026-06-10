'use client';

import { useState } from 'react';

/**
 * Credit Insights donut — CLIENT component (Brodie ask #2: rebuild the donut
 * REAL, with hover-%).
 *
 * The rebuild removed the old donut because it was fabricated (center "35"
 * while a legend summed to 44). This brings it back done right: the server
 * page derives a real FICO-band distribution from applications[].fico and
 * passes the segments in here. Hovering a colored segment surfaces that
 * band's % and count. Brodie's intent: "that circle should change daily
 * based on the credit actually being checked through the application flows."
 * The segments are 100% data-driven — this component hardcodes NOTHING about
 * the distribution.
 *
 * Honest-empty: if there are no scored applications, the server passes an
 * empty segment list and this renders "No credit data yet" instead of a ring.
 *
 * Palette: navy → light-blue ramp ONLY (no green/red, no rainbow). Highest
 * band (760+) is the lightest blue, lowest band (<620) is navy — the strong
 * end of the same ramp.
 */

export interface DonutSegment {
  /** Band key, e.g. "760+" */
  key: string;
  /** Display label, e.g. "760+ · Super-prime" */
  label: string;
  count: number;
  /** Fraction of scored applications (0–1). */
  fraction: number;
  /** Stroke color from the A&E navy→light-blue ramp. */
  color: string;
}

const RADIUS = 52;
const STROKE = 18;
const CIRC = 2 * Math.PI * RADIUS;

export function CreditDonut({
  segments,
  total,
}: {
  segments: DonutSegment[];
  total: number;
}) {
  const [active, setActive] = useState<string | null>(null);

  if (total === 0 || segments.length === 0) {
    // Honest-empty — no scored applications on record.
    return (
      <div className="flex flex-col items-center justify-center py-10 text-center">
        <div
          className="mb-3 h-20 w-20 rounded-full"
          style={{ boxShadow: 'inset 0 0 0 18px #EEF1F5' }}
          aria-hidden
        />
        <p className="text-sm font-medium text-muted">No credit data yet</p>
        <p className="mt-0.5 text-[11px] text-soft">
          The ring fills as applications carry a credit score.
        </p>
      </div>
    );
  }

  const activeSeg = segments.find((s) => s.key === active) ?? null;

  // Walk the ring, accumulating offsets so each arc starts where the last ended.
  let cursor = 0;

  return (
    <div className="flex flex-col items-center gap-4 sm:flex-row sm:items-center sm:gap-6">
      <div
        className="relative shrink-0"
        style={{ width: 140, height: 140 }}
        onMouseLeave={() => setActive(null)}
      >
        <svg width={140} height={140} viewBox="0 0 140 140" className="-rotate-90">
          {/* Track */}
          <circle
            cx={70}
            cy={70}
            r={RADIUS}
            fill="none"
            stroke="#EEF1F5"
            strokeWidth={STROKE}
          />
          {segments.map((s) => {
            const len = s.fraction * CIRC;
            const offset = cursor;
            cursor += len;
            const isActive = active === s.key;
            return (
              <circle
                key={s.key}
                cx={70}
                cy={70}
                r={RADIUS}
                fill="none"
                stroke={s.color}
                strokeWidth={isActive ? STROKE + 4 : STROKE}
                strokeDasharray={`${Math.max(len - 1, 0)} ${CIRC}`}
                strokeDashoffset={-offset}
                className="cursor-pointer transition-[stroke-width] duration-150"
                onMouseEnter={() => setActive(s.key)}
                role="img"
                aria-label={`${s.label}: ${Math.round(s.fraction * 100)} percent, ${s.count} applications`}
              />
            );
          })}
        </svg>
        {/* Center readout — defaults to total; reflects the hovered band. */}
        <div className="absolute inset-0 flex flex-col items-center justify-center text-center">
          {activeSeg ? (
            <>
              <span className="numeric text-[20px] font-bold leading-none tracking-tight text-ink">
                {Math.round(activeSeg.fraction * 100)}%
              </span>
              <span className="numeric mt-0.5 text-[10px] text-muted">
                {activeSeg.count} {activeSeg.count === 1 ? 'app' : 'apps'}
              </span>
            </>
          ) : (
            <>
              <span className="numeric text-[22px] font-bold leading-none tracking-tight text-ink">
                {total}
              </span>
              <span className="mt-0.5 text-[9px] uppercase tracking-[0.1em] text-soft">scored</span>
            </>
          )}
        </div>
      </div>

      {/* Legend — hover a row to drive the same active state as the arcs. */}
      <ul className="min-w-0 flex-1 space-y-1.5" role="list">
        {segments.map((s) => {
          const isActive = active === s.key;
          return (
            <li
              key={s.key}
              className={`flex items-center gap-2.5 rounded-md px-1.5 py-1 transition-colors ${
                isActive ? 'bg-paper' : ''
              }`}
              onMouseEnter={() => setActive(s.key)}
              onMouseLeave={() => setActive(null)}
            >
              <span
                className="h-2.5 w-2.5 shrink-0 rounded-sm"
                style={{ background: s.color }}
                aria-hidden
              />
              <span className="min-w-0 flex-1 truncate text-[12px] text-ink2">{s.label}</span>
              <span className="numeric text-[12px] font-semibold tabular-nums text-ink">
                {Math.round(s.fraction * 100)}%
              </span>
              <span className="numeric w-8 text-right text-[11px] text-muted">{s.count}</span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
