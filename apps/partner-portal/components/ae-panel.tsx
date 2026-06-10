import type { ReactNode } from 'react';
import type { HealthBand } from '../lib/partner-health';

/**
 * A&E Solutions Intelligence surface primitives — the reference design's
 * Panel / KPI / score-bar patterns, ported 1:1 for the partner-portal
 * Control Panel reference screens. White cards with a hairline ring
 * (`.card` in ae-theme.css), eyebrow labels, tabular numerics, and
 * navy/blue-only health treatment (no green/red value semantics).
 */

export function Panel({ children, className = '' }: { children: ReactNode; className?: string }) {
  return <section className={`card ${className}`}>{children}</section>;
}

export function PanelHeader({
  title,
  description,
  action,
}: {
  title: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="flex items-center justify-between gap-3 px-5 py-3.5 border-b border-line2">
      <div className="min-w-0">
        <h3 className="text-sm font-semibold text-ink tracking-tight">{title}</h3>
        {description && <p className="text-xs text-muted mt-0.5">{description}</p>}
      </div>
      {action && <div className="shrink-0">{action}</div>}
    </div>
  );
}

export function PanelBody({
  children,
  className = '',
  padded = true,
}: {
  children: ReactNode;
  className?: string;
  padded?: boolean;
}) {
  return <div className={`${padded ? 'p-5' : ''} ${className}`}>{children}</div>;
}

/** A&E KPI box — eyebrow, big navy tabular number, muted sub-line. */
export function KpiTile({
  label,
  value,
  hint,
}: {
  label: string;
  value: ReactNode;
  hint?: ReactNode;
}) {
  return (
    <div className="card px-4 py-3 flex flex-col gap-1.5">
      <span className="eyebrow">{label}</span>
      <div className="numeric text-[20px] leading-tight font-semibold tracking-tight text-ink">
        {value}
      </div>
      {hint && <div className="text-[11px] leading-tight text-muted">{hint}</div>}
    </div>
  );
}

/**
 * Health-band fills — A&E mapping: healthy = light blue (the only accent
 * use), watch = grey, at-risk = navy. Score text itself stays ink; the
 * accent never colours a value number.
 */
export const BAND_FILL: Record<HealthBand, string> = {
  healthy: 'bg-blue-500',
  watch: 'bg-soft',
  'at-risk': 'bg-ink',
};

/** Thin score bar + right-aligned number — A&E's business-card score form. */
export function HealthBar({
  score,
  band,
  width = 'w-full',
}: {
  score: number;
  band: HealthBand;
  width?: string;
}) {
  const clamped = Math.max(0, Math.min(100, score));
  return (
    <div className="flex items-center gap-2">
      <div
        className={`bar-track ${width}`}
        role="img"
        aria-label={`Health score ${clamped} of 100`}
      >
        <div
          className={`h-full rounded-full ${BAND_FILL[band]}`}
          style={{ width: `${clamped}%` }}
        />
      </div>
      <span className="numeric text-xs font-semibold text-ink">{clamped}</span>
    </div>
  );
}

/** A&E pill — accentSoft/navy for healthy-approved, muted greys otherwise. */
const PILL_BASE =
  'inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md text-[11px] font-medium tracking-tight';

export const STATUS_PILL_CLASS: Record<'Approved' | 'Pending' | 'Suspended', string> = {
  Approved: `${PILL_BASE} bg-blue-100 text-ink`,
  Pending: `${PILL_BASE} bg-line2 text-muted`,
  Suspended: `${PILL_BASE} bg-line text-ink2`,
};
