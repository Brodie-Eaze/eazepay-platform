'use client';
import { useEffect, useState } from 'react';
import { InfoIcon, XIcon } from '@eazepay/ui/web';

/**
 * Demo Mode banner — renders on every page that shows synthetic /
 * illustrative data (command center, insights, reports, settlements,
 * invoices) so a lender doing due diligence can never mistake the
 * fabricated figures for live account data.
 *
 * Behaviour:
 *   - Demo mode is ON by default. Only an explicit
 *     `NEXT_PUBLIC_DEMO_MODE=false` (real production) hides it. This
 *     fails safe: a missing/typo'd env var shows the banner rather
 *     than silently presenting demo numbers as real.
 *   - Dismissible per browser session (sessionStorage); reappears in
 *     a fresh tab/session.
 *   - Sticky under the 52px app-shell header so it stays visible
 *     while the operator scrolls a long table of synthetic rows.
 *   - role="status" + aria-live="polite" so screen readers announce
 *     it without interrupting; dismiss button carries an aria-label.
 *
 * Styling: warm amber on the navy/slate token system — the portal's
 * established "caution, read this" accent (see apply/accept flows and
 * the `sent` invoice pill). Thin strip, not an alarm.
 */

const DEMO_MODE = process.env.NEXT_PUBLIC_DEMO_MODE !== 'false';

const DISMISS_KEY = 'eazepay.demo-banner.dismissed';

/**
 * True when the portal is running on synthetic/demo data. Import this
 * anywhere demo state must gate behaviour (e.g. watermarking exports,
 * blocking "send to merchant" actions against fabricated rows).
 */
export function isDemoMode(): boolean {
  return DEMO_MODE;
}

export default function DemoBanner() {
  const [dismissed, setDismissed] = useState(false);

  // sessionStorage is browser-only; read it after mount so the SSR
  // and first client render agree (banner defaults to visible).
  useEffect(() => {
    try {
      if (window.sessionStorage.getItem(DISMISS_KEY) === '1') setDismissed(true);
    } catch {
      /* storage unavailable (private mode etc.) — stay visible */
    }
  }, []);

  if (!DEMO_MODE || dismissed) return null;

  const dismiss = () => {
    setDismissed(true);
    try {
      window.sessionStorage.setItem(DISMISS_KEY, '1');
    } catch {
      /* non-fatal — banner simply reappears next render */
    }
  };

  return (
    <div
      role="status"
      aria-live="polite"
      className="sticky top-[52px] z-10 mb-4 flex w-full items-center gap-2.5 rounded-lg border border-amber-200 bg-amber-50 px-3.5 py-2 text-[12px] leading-snug text-amber-800 shadow-sm dark:border-amber-400/30 dark:bg-amber-400/10 dark:text-amber-200"
    >
      <span className="shrink-0 text-amber-600 dark:text-amber-300" aria-hidden>
        <InfoIcon size={14} />
      </span>
      <p className="flex-1 min-w-0">
        <strong className="font-semibold">Demo data</strong> — figures on this page are
        illustrative, not live account data.
      </p>
      <button
        type="button"
        onClick={dismiss}
        aria-label="Dismiss demo data notice"
        className="shrink-0 rounded-md p-1 text-amber-700 transition hover:bg-amber-100 hover:text-amber-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400 dark:text-amber-300 dark:hover:bg-amber-400/20 dark:hover:text-amber-100"
      >
        <XIcon size={12} aria-hidden />
      </button>
    </div>
  );
}
