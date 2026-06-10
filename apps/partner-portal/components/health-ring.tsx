import type { HealthBand } from '../lib/partner-health';

/**
 * Band stroke tones — A&E reference mapping (navy / blue / grey only,
 * no green/red semantics): healthy = light blue (the accent's one job),
 * watch = grey, at-risk = navy. Matches BAND_FILL in ae-panel.tsx.
 */
const RING_CLASS: Record<HealthBand, string> = {
  healthy: 'text-blue-500',
  watch: 'text-soft',
  'at-risk': 'text-ink',
};

/**
 * Small SVG score ring for the Partner Health chip. The arc sweeps with the
 * score (0–100, from 12 o'clock) and the stroke inherits the band's tone
 * via currentColor. The Control Panel surfaces now use the A&E bar+number
 * form (HealthBar in ae-panel.tsx); this ring stays available for compact
 * chips elsewhere once the rest of the platform inherits the reference.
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
      className={`shrink-0 -rotate-90 ${RING_CLASS[band]}`}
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
