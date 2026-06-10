'use client';

import { useState } from 'react';

/**
 * Approval-rate trend — CLIENT component (Brodie's reference notes: put a real
 * derived line chart NEXT TO the shrunken credit donut).
 *
 * A&E line styling: a thin navy/accent line over a hairline grid with a tabular
 * axis. The SERVER derives approval-rate-by-month from the application records
 * (approved+funded ÷ decided, per month) and passes the points in here
 * already-shaped; this component owns ONLY the hover readout.
 *
 * Honesty preserved: a month with no DECIDED applications has rate = null and
 * is rendered as a GAP in the line (no point, no fabricated 0%). If no month
 * has any decided application, the server passes nothing and we render an
 * honest-empty card rather than a flat line.
 */

export interface TrendPoint {
  ym: string; // "2026-05"
  short: string; // "May"
  /** Approval rate 0–1, or null when no decided applications that month. */
  rate: number | null;
  /** Pre-formatted tooltip, e.g. "May 2026 · 86% approved · 7 of 8 decided". */
  tooltip: string;
}

const W = 320;
const H = 150;
const PAD_L = 30;
const PAD_R = 8;
const PAD_T = 12;
const PAD_B = 20;

const PLOT_W = W - PAD_L - PAD_R;
const PLOT_H = H - PAD_T - PAD_B;

/** Y for a 0–1 rate (1 at top, 0 at bottom of the plot area). */
function yFor(rate: number): number {
  return PAD_T + (1 - rate) * PLOT_H;
}

export function ApprovalTrendLine({ points }: { points: TrendPoint[] }) {
  const [active, setActive] = useState<number | null>(null);

  const populated = points.filter((p) => p.rate !== null);
  if (populated.length === 0) {
    return (
      <div className="flex h-full flex-col items-center justify-center py-10 text-center">
        <p className="text-sm font-medium text-muted">No approval data yet</p>
        <p className="mt-0.5 text-[11px] text-soft">
          The trend fills as applications are decided.
        </p>
      </div>
    );
  }

  const n = points.length;
  const xFor = (i: number) => PAD_L + (n === 1 ? PLOT_W / 2 : (i / (n - 1)) * PLOT_W);

  // Build the line as segments so a null month becomes a GAP, never a fake 0.
  const segments: string[] = [];
  let run: string[] = [];
  points.forEach((p, i) => {
    if (p.rate === null) {
      if (run.length > 1) segments.push(run.join(' '));
      run = [];
      return;
    }
    run.push(`${xFor(i).toFixed(1)},${yFor(p.rate).toFixed(1)}`);
  });
  if (run.length > 1) segments.push(run.join(' '));

  const gridRates = [0, 0.25, 0.5, 0.75, 1];

  return (
    <div className="w-full">
      <svg
        viewBox={`0 0 ${W} ${H}`}
        className="w-full"
        role="img"
        aria-label="Approval rate by month"
        onMouseLeave={() => setActive(null)}
      >
        {/* Hairline horizontal grid + tabular % axis. */}
        {gridRates.map((r) => {
          const y = yFor(r);
          return (
            <g key={r}>
              <line
                x1={PAD_L}
                y1={y}
                x2={W - PAD_R}
                y2={y}
                stroke="#EEF1F5"
                strokeWidth={1}
              />
              <text
                x={PAD_L - 6}
                y={y + 3}
                textAnchor="end"
                className="numeric"
                fontSize={9}
                fill="#94A3B8"
              >
                {Math.round(r * 100)}
              </text>
            </g>
          );
        })}

        {/* The line — thin navy accent, gapped over undecided months. */}
        {segments.map((seg, i) => (
          <polyline
            key={i}
            points={seg}
            fill="none"
            stroke="#3B82F6"
            strokeWidth={2}
            strokeLinejoin="round"
            strokeLinecap="round"
          />
        ))}

        {/* Points + hover hit-areas. */}
        {points.map((p, i) => {
          if (p.rate === null) return null;
          const cx = xFor(i);
          const cy = yFor(p.rate);
          const isActive = active === i;
          return (
            <g key={p.ym}>
              {/* Wide invisible hit-target for comfortable hover. */}
              <rect
                x={cx - PLOT_W / Math.max(n, 1) / 2}
                y={PAD_T}
                width={PLOT_W / Math.max(n, 1)}
                height={PLOT_H}
                fill="transparent"
                onMouseEnter={() => setActive(i)}
              />
              <circle
                cx={cx}
                cy={cy}
                r={isActive ? 4 : 2.5}
                fill={isActive ? '#1E3A8A' : '#3B82F6'}
                className="transition-all"
              />
            </g>
          );
        })}

        {/* X axis month ticks. */}
        {points.map((p, i) => (
          <text
            key={`${p.ym}-x`}
            x={xFor(i)}
            y={H - 6}
            textAnchor="middle"
            fontSize={8}
            fill={p.rate === null ? '#CBD5E1' : '#94A3B8'}
          >
            {p.short}
          </text>
        ))}
      </svg>

      {/* Quiet readout — reflects the hovered month, defaults to a summary. */}
      <p className="numeric mt-1 min-h-[16px] text-center text-[11px] text-muted">
        {active !== null && points[active]?.rate !== null
          ? points[active]?.tooltip
          : 'hover a month for its approval rate'}
      </p>
    </div>
  );
}
