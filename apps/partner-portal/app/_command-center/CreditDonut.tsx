'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';

/**
 * Credit Insights donut — CLIENT component. The server page derives a real
 * FICO-band distribution from applications[].fico and passes the segments in;
 * this component hardcodes NOTHING about the distribution.
 *
 * INTERACTION (Brodie's reference rework #3 — "instead of hovering I want to
 * CLICK Prime / Subprime / etc and it redirects me to a separate page"): each
 * band is now a LINK to /clients?band=<slug> — both the ARC segment AND its
 * legend row navigate there. The legend rows are real <Link>s (keyboard-native,
 * semantic). The SVG arcs aren't valid <a> children, so they navigate via the
 * router with role="link", tabIndex, aria-label and Enter/Space handling — fully
 * keyboard-reachable. Hover still gives the restrained highlight + cursor-pointer
 * so the click affordance reads. The /clients page (built by another agent)
 * receives ?band= and shows that band's clients.
 *
 * Honest-empty: if there are no scored applications, the server passes an empty
 * segment list and this renders "No credit data yet" instead of a ring.
 *
 * Palette: navy → light-blue ramp ONLY (no green/red, no rainbow). Highest band
 * (760+) is the lightest blue, lowest band (<620) is navy. Compact geometry so
 * it sits in a corner beside the approval-trend line.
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
  /** Destination for the band → its clients (e.g. "/clients?band=prime"). */
  href: string;
}

/* Geometry — a touch bigger than the original 108 (Brodie: "make it a little
   bit bigger within the box, tidier — keep the text the same"). The ring scales;
   the center readout + legend text sizes are unchanged. */
const SIZE = 132;
const CENTER = SIZE / 2;
const RADIUS = 50;
const STROKE = 17;
const CIRC = 2 * Math.PI * RADIUS;

export function CreditDonut({
  segments,
  total,
}: {
  segments: DonutSegment[];
  total: number;
}) {
  const router = useRouter();
  const [active, setActive] = useState<string | null>(null);

  if (total === 0 || segments.length === 0) {
    // Honest-empty — no scored applications on record.
    return (
      <div className="flex flex-col items-center justify-center py-8 text-center">
        <div
          className="mb-3 h-16 w-16 rounded-full"
          style={{ boxShadow: 'inset 0 0 0 14px #EEF1F5' }}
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
    <div className="flex flex-row items-center gap-5">
      <div
        className="relative shrink-0"
        style={{ width: SIZE, height: SIZE }}
        onMouseLeave={() => setActive(null)}
      >
        <svg width={SIZE} height={SIZE} viewBox={`0 0 ${SIZE} ${SIZE}`} className="-rotate-90">
          {/* Track */}
          <circle
            cx={CENTER}
            cy={CENTER}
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
            const dim = active !== null && !isActive;
            const pct = Math.round(s.fraction * 100);
            return (
              <circle
                key={s.key}
                cx={CENTER}
                cy={CENTER}
                r={RADIUS}
                fill="none"
                stroke={s.color}
                /* Restrained hover: NO arc-thickening. Highlight is a gentle
                   +1px on the active arc and a quiet dim on the rest. */
                strokeWidth={isActive ? STROKE + 1 : STROKE}
                strokeOpacity={dim ? 0.45 : 1}
                strokeDasharray={`${Math.max(len - 1, 0)} ${CIRC}`}
                strokeDashoffset={-offset}
                className="cursor-pointer transition-[stroke-opacity,stroke-width] duration-150 focus:outline-none"
                /* CLICK-to-navigate (Brodie ask #3). SVG arcs can't be <a>
                   children, so route imperatively but stay keyboard-reachable. */
                role="link"
                tabIndex={0}
                aria-label={`${s.label}: ${pct} percent, ${s.count} ${s.count === 1 ? 'application' : 'applications'}. Open these clients.`}
                onMouseEnter={() => setActive(s.key)}
                onClick={() => router.push(s.href)}
                onFocus={() => setActive(s.key)}
                onBlur={() => setActive((cur) => (cur === s.key ? null : cur))}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    router.push(s.href);
                  }
                }}
              />
            );
          })}
        </svg>
        {/* Center readout — quiet. The total stays put; on hover only the small
            sub-line swaps to the band's % (no big jumpy number swap). */}
        <div className="absolute inset-0 flex flex-col items-center justify-center text-center">
          <span className="numeric text-[18px] font-bold leading-none tracking-tight text-ink">
            {activeSeg ? `${Math.round(activeSeg.fraction * 100)}%` : total}
          </span>
          <span className="mt-0.5 text-[9px] uppercase tracking-[0.1em] text-soft">
            {activeSeg ? `${activeSeg.count} ${activeSeg.count === 1 ? 'app' : 'apps'}` : 'scored'}
          </span>
        </div>
      </div>

      {/* Legend — each row is a real LINK to that band's clients (keyboard-native).
          Hover drives the same active state as the arcs + a paper highlight. */}
      <ul className="min-w-0 flex-1 space-y-0.5" role="list">
        {segments.map((s) => {
          const isActive = active === s.key;
          return (
            <li key={s.key}>
              <Link
                href={s.href}
                aria-label={`${s.label}: ${Math.round(s.fraction * 100)} percent, ${s.count} ${s.count === 1 ? 'application' : 'applications'}. Open these clients.`}
                className={`flex items-center gap-2.5 rounded-md px-1.5 py-1 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-border-focus ${
                  isActive ? 'bg-paper' : 'hover:bg-paper'
                }`}
                onMouseEnter={() => setActive(s.key)}
                onMouseLeave={() => setActive(null)}
                onFocus={() => setActive(s.key)}
                onBlur={() => setActive((cur) => (cur === s.key ? null : cur))}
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
              </Link>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
