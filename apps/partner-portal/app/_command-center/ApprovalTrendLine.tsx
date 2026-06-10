'use client';

import { useState } from 'react';

/**
 * Group approval-rate trend — CLIENT component, rebuilt to the A&E Solutions
 * Intelligence line-chart standard (Brodie's reference rework #2: "the old one
 * was very zoomed in, doesn't make sense — make it a proper clean line chart").
 *
 * WHAT IT IS: the COLLECTIVE approval rate by month across all verticals — the
 * group rate, framed in the panel header as "Group approval rate · trailing 12".
 * It is NOT a single vertical and NOT a zoomed-in two-point spike: the server
 * derives (approved + funded) ÷ decided per month across the full trailing-12
 * axis, so the line reads as a real year-long trend.
 *
 * A&E line anatomy (clean, neat, sits well):
 *   - full trailing-12 month x-axis with tabular month ticks
 *   - y-axis fixed 0–100% with hairline horizontal gridlines + % labels
 *   - a smooth light-blue (#3B82F6) polyline over the data
 *   - a SOFT light-blue area fill under the line (very light, ~8% — gives the
 *     chart body without shouting)
 *   - subtle dots at each month; the hovered dot lifts to navy
 *   - hover surfaces that month's exact rate in a quiet readout below
 *
 * Honesty: most months are sanctioned SAMPLE history (see page.tsx) so the
 * trend is full; sample points are tagged in the tooltip. A month with no
 * decided applications stays rate = null and breaks the line into a GAP (no
 * point, no fabricated 0%). If NO month is decided at all, render honest-empty.
 */

export interface TrendPoint {
  ym: string; // "2026-05"
  short: string; // "May"
  /** Approval rate 0–1, or null when no decided applications that month. */
  rate: number | null;
  /** TRUE when this month's rate is sanctioned sample history, not live. */
  sample?: boolean;
  /** Pre-formatted tooltip, e.g. "May 2026 · 86% approved · 7 of 8 decided". */
  tooltip: string;
}

/* Large viewBox so the chart reads ZOOMED OUT (Brodie: "the numbers and the
   wording at the bottom are so big — zoom out"). A bigger coordinate space means
   the fixed-size axis/tick text renders proportionally SMALLER against the chart.
   The x-axis always spans the full trailing-12 width. */
const W = 500;
const H = 220;
const PAD_L = 26; // room for the % axis labels
const PAD_R = 12;
const PAD_T = 14;
const PAD_B = 24; // room for the month ticks

const PLOT_W = W - PAD_L - PAD_R;
const PLOT_H = H - PAD_T - PAD_B;

/** Y for a 0–1 rate (1 → top of plot, 0 → bottom). */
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

  /* Build line + area as runs so a null month becomes a GAP, never a fake 0.
     Each contiguous run of populated months yields one polyline and one filled
     area polygon (down to the baseline and back). */
  interface Run {
    line: string; // "x,y x,y …"
    area: string; // closed polygon points
  }
  const runs: Run[] = [];
  let pts: Array<{ x: number; y: number }> = [];
  const flush = () => {
    const first = pts[0];
    const last = pts[pts.length - 1];
    if (pts.length >= 2 && first && last) {
      const line = pts.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');
      const baseY = yFor(0);
      const area = `${first.x.toFixed(1)},${baseY.toFixed(1)} ${line} ${last.x.toFixed(1)},${baseY.toFixed(1)}`;
      runs.push({ line, area });
    }
    pts = [];
  };
  points.forEach((p, i) => {
    if (p.rate === null) {
      flush();
      return;
    }
    pts.push({ x: xFor(i), y: yFor(p.rate) });
  });
  flush();

  const gridRates = [0, 0.25, 0.5, 0.75, 1];
  const fillId = 'approval-area-fill';

  return (
    <div className="w-full">
      <svg
        viewBox={`0 0 ${W} ${H}`}
        className="w-full"
        role="img"
        aria-label="Group approval rate by month, trailing twelve months"
        onMouseLeave={() => setActive(null)}
      >
        <defs>
          {/* Soft navy area wash — gives the line a body without shouting. */}
          <linearGradient id={fillId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#0F172A" stopOpacity={0.1} />
            <stop offset="100%" stopColor="#0F172A" stopOpacity={0.01} />
          </linearGradient>
        </defs>

        {/* Hairline horizontal gridlines + tabular % axis. */}
        {gridRates.map((r) => {
          const y = yFor(r);
          return (
            <g key={r}>
              <line x1={PAD_L} y1={y} x2={W - PAD_R} y2={y} stroke="#EEF1F5" strokeWidth={1} />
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

        {/* Soft area fill under each run. */}
        {runs.map((run, i) => (
          <polygon key={`area-${i}`} points={run.area} fill={`url(#${fillId})`} stroke="none" />
        ))}

        {/* The line — NAVY (Brodie's call), gapped over undecided months. */}
        {runs.map((run, i) => (
          <polyline
            key={`line-${i}`}
            points={run.line}
            fill="none"
            stroke="#0F172A"
            strokeWidth={2}
            strokeLinejoin="round"
            strokeLinecap="round"
          />
        ))}

        {/* Points + comfortable hover hit-areas. */}
        {points.map((p, i) => {
          if (p.rate === null) return null;
          const cx = xFor(i);
          const cy = yFor(p.rate);
          const isActive = active === i;
          return (
            <g key={p.ym}>
              <rect
                x={cx - PLOT_W / Math.max(n, 1) / 2}
                y={PAD_T}
                width={PLOT_W / Math.max(n, 1)}
                height={PLOT_H}
                fill="transparent"
                onMouseEnter={() => setActive(i)}
              />
              {/* Active guide line so the readout has a clear anchor. */}
              {isActive && (
                <line x1={cx} y1={PAD_T} x2={cx} y2={yFor(0)} stroke="#CBD5E1" strokeWidth={1} />
              )}
              <circle
                cx={cx}
                cy={cy}
                r={isActive ? 4 : 2.5}
                fill={isActive ? '#3B82F6' : '#0F172A'}
                stroke="#FFFFFF"
                strokeWidth={isActive ? 1.5 : 1}
                className="transition-all"
              />
            </g>
          );
        })}

        {/* X-axis month ticks across the full trailing-12 span. */}
        {points.map((p, i) => (
          <text
            key={`${p.ym}-x`}
            x={xFor(i)}
            y={H - 7}
            textAnchor="middle"
            fontSize={8}
            fill={p.rate === null ? '#CBD5E1' : active === i ? '#1E293B' : '#94A3B8'}
          >
            {p.short}
          </text>
        ))}
      </svg>

      {/* Quiet readout — reflects the hovered month, defaults to a summary. */}
      <p className="numeric mt-1 min-h-[16px] text-center text-[11px] text-muted">
        {active !== null && points[active]?.rate !== null
          ? points[active]?.tooltip
          : 'hover a month for its group approval rate'}
      </p>
    </div>
  );
}
