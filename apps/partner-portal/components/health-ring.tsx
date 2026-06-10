import { BAND_TEXT_CLASS, type HealthBand } from '../lib/partner-health';

/**
 * Small SVG score ring for the Partner Health chip. The arc sweeps with the
 * score (0–100, from 12 o'clock) and the stroke inherits the band's
 * semantic tone (success / warning / danger) via currentColor — same tokens
 * StatusPill uses, so it stays on-theme with zero new hex values.
 */
export function HealthRing({
  score,
  band,
  size = 28,
}: {
  score: number;
  band: HealthBand;
  size?: number;
}) {
  const r = 11.5;
  const c = 2 * Math.PI * r;
  const clamped = Math.max(0, Math.min(100, score));
  const arc = (clamped / 100) * c;
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 28 28"
      role="img"
      aria-label={`Health score ${clamped} of 100`}
      className={`shrink-0 -rotate-90 ${BAND_TEXT_CLASS[band]}`}
    >
      {/* Track — same tone at low opacity so the remainder reads as "unfilled". */}
      <circle
        cx="14"
        cy="14"
        r={r}
        fill="none"
        stroke="currentColor"
        strokeOpacity="0.18"
        strokeWidth="3"
      />
      <circle
        cx="14"
        cy="14"
        r={r}
        fill="none"
        stroke="currentColor"
        strokeWidth="3"
        strokeLinecap={clamped > 0 ? 'round' : 'butt'}
        strokeDasharray={`${arc} ${c}`}
      />
    </svg>
  );
}
