'use client';

import { useState } from 'react';

/**
 * Command Center hero band — CLIENT component (Brodie's reference-image notes).
 *
 * Matches the A&E Solutions Intelligence hero band anatomy 1:1, but COMPACT
 * (noticeably shorter than the old hero):
 *   - top-left eyebrow  → "EAZEPAY · MASTER · <weekday, month d>"
 *   - thin subtitle      → "Total funded <period> — across all verticals"
 *   - ONE big number     → funded volume for the selected period
 *   - top-right          → period segmented control (Today · WTD · MTD · QTD ·
 *                          YTD · T12 · All); active = white pill / navy text
 *   - bottom             → six KPI columns separated by hairlines
 *
 * SAME serializable-props pattern as MonthlyChart: the SERVER derives every
 * period bucket from the real application dates and passes them in here
 * already-formatted; this component owns ONLY the active-period state and the
 * switch. No fetching, no fabrication. A period with no records shows 0 / "—"
 * (the server already computed that honestly) — never an invented figure.
 *
 * The ONE sanctioned green/red on this page (KPI deltas) is carried through
 * per-period as an optional, formatted delta — but there is no prior-period
 * history on record today, so the server passes none and the colors stay
 * absent. The seam is here the day a real prior period exists.
 */

export type PeriodKey = 'today' | 'wtd' | 'mtd' | 'qtd' | 'ytd' | 't12' | 'all';

/** A pre-formatted KPI delta — the sanctioned soft green/red (no bright tones). */
export interface HeroDelta {
  value: string; // "+8.2%"
  tint: string; // tailwind text class
  arrow: string; // "▲" / "▼" / "–"
}

/** One period's already-derived, already-formatted metrics. */
export interface PeriodMetrics {
  /** Sub-line under the big number, e.g. "May 1 – May 9 · 6 loans". */
  windowLabel: string;
  /** The big hero number — funded volume for the period, formatted. */
  fundedVolume: string;
  /** The six KPI columns, in display order. */
  kpis: {
    label: string;
    value: string;
    sub: string;
    delta?: HeroDelta | null;
  }[];
}

const PERIODS: { key: PeriodKey; label: string }[] = [
  { key: 'today', label: 'Today' },
  { key: 'wtd', label: 'WTD' },
  { key: 'mtd', label: 'MTD' },
  { key: 'qtd', label: 'QTD' },
  { key: 'ytd', label: 'YTD' },
  { key: 't12', label: 'T12' },
  { key: 'all', label: 'All' },
];

const PERIOD_PHRASE: Record<PeriodKey, string> = {
  today: 'today',
  wtd: 'week-to-date',
  mtd: 'month-to-date',
  qtd: 'quarter-to-date',
  ytd: 'year-to-date',
  t12: 'trailing 12 months',
  all: 'all-time',
};

export function HeroBand({
  eyebrowDate,
  buckets,
  defaultPeriod = 't12',
  context = 'MASTER',
  subtitleTemplate = 'Total funded {period} — across all verticals',
}: {
  /** "Tuesday, June 10" — the records date / current date, formatted server-side. */
  eyebrowDate: string;
  buckets: Record<PeriodKey, PeriodMetrics>;
  defaultPeriod?: PeriodKey;
  /** Middle segment of the eyebrow — "EAZEPAY · <context> · <date>". */
  context?: string;
  /** Thin subtitle under the eyebrow. A STRING template (not a function —
      this is a client component and a server-component caller cannot pass a
      function across the boundary). "{period}" is replaced with the active
      period phrase, so copy varies per page while the LAYOUT stays identical. */
  subtitleTemplate?: string;
}) {
  const [period, setPeriod] = useState<PeriodKey>(defaultPeriod);
  const active = buckets[period];

  return (
    <section className="relative overflow-hidden rounded-xl border border-ink2 bg-gradient-to-br from-[#0B1220] via-[#111d34] to-[#0F172A] px-5 py-3 text-white">
      {/* Ambient grid — tasteful, low-opacity, like the reference. */}
      <div
        aria-hidden
        className="pointer-events-none absolute inset-0 opacity-[0.05]"
        style={{
          backgroundImage:
            'linear-gradient(rgba(255,255,255,0.4) 1px, transparent 1px), linear-gradient(90deg, rgba(255,255,255,0.4) 1px, transparent 1px)',
          backgroundSize: '34px 34px',
        }}
      />
      <div
        aria-hidden
        className="pointer-events-none absolute -right-20 -top-24 h-[260px] w-[260px] rounded-full opacity-20"
        style={{
          background: 'radial-gradient(circle, rgba(96,165,250,0.7) 0%, rgba(96,165,250,0) 70%)',
        }}
      />

      <div className="relative">
        {/* Top row — headline block (left) + period segmented control (right). */}
        <div className="flex items-start justify-between gap-4">
          <div className="min-w-0">
            <p className="text-[10px] font-semibold uppercase tracking-[0.16em] text-white/45">
              EAZEPAY · {context} · {eyebrowDate}
            </p>
            <p className="mt-0.5 text-[12px] text-white/60">
              {subtitleTemplate.replace('{period}', PERIOD_PHRASE[period])}
            </p>
            {/* The headline number — compact, with a white→light-blue sheen so
                it reads premium instead of flat (Brodie: "bring it to life with
                that bluish tinge" + "make the navy header smaller"). */}
            <p className="numeric mt-1 bg-gradient-to-b from-white to-[#93C5FD] bg-clip-text text-[23px] font-bold leading-none tracking-tight text-transparent">
              {active.fundedVolume}
            </p>
            <p className="mt-0.5 text-[11px] text-white/40">{active.windowLabel}</p>
          </div>

          {/* Period segmented control — pills in a row; active = white/navy. */}
          <div
            role="tablist"
            aria-label="Reporting period"
            className="flex shrink-0 flex-wrap items-center justify-end gap-1 rounded-full bg-white/5 p-1"
          >
            {PERIODS.map((p) => {
              const isActive = p.key === period;
              return (
                <button
                  key={p.key}
                  type="button"
                  role="tab"
                  aria-selected={isActive}
                  onClick={() => setPeriod(p.key)}
                  className={`numeric rounded-full px-2.5 py-1 text-[11px] font-semibold tracking-tight transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/60 ${
                    isActive
                      ? 'bg-white text-[#0F172A]'
                      : 'text-white/55 hover:text-white/85'
                  }`}
                >
                  {p.label}
                </button>
              );
            })}
          </div>
        </div>

        {/* KPI columns — one row, hairline-separated, recomputed per period. */}
        <div className="mt-3 grid grid-cols-2 border-t border-white/10 pt-2.5 sm:grid-cols-3 lg:grid-cols-6">
          {active.kpis.map((k, i) => (
            <div
              key={k.label}
              className={`px-3 first:pl-0 ${
                i % 6 !== 0 ? 'lg:border-l lg:border-white/10' : ''
              } ${i % 3 !== 0 ? 'sm:border-l sm:border-white/10 lg:border-l' : ''}`}
            >
              <p className="text-[10px] font-medium uppercase tracking-[0.12em] text-white/45">
                {k.label}
              </p>
              <div className="mt-0.5 flex items-baseline gap-1.5">
                <p className="numeric text-[15px] font-semibold tracking-tight text-white">
                  {k.value}
                </p>
                {k.delta && (
                  <span
                    className={`numeric inline-flex items-center gap-0.5 rounded bg-white/10 px-1 text-[10px] font-semibold ${k.delta.tint}`}
                    title={`vs prior period: ${k.delta.value}`}
                  >
                    <span aria-hidden>{k.delta.arrow}</span>
                    {k.delta.value}
                  </span>
                )}
              </div>
              <p className="mt-px text-[10px] leading-tight text-white/40">{k.sub}</p>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}
