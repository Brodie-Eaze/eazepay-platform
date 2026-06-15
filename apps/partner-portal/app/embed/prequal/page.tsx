'use client';

/**
 * Hosted embed prequal page — rendered INSIDE the merchant SDK's iframe.
 *
 * THE PII BOUNDARY: this page is served from the EazePay portal origin and
 * loaded cross-origin inside the merchant's page via <iframe>. The consumer
 * types here, on EazePay's origin — the merchant page never touches the form.
 * At this soft-pull stage we collect NO SSN / DOB / address: only the loan
 * amount, term, and a soft-pull consent checkbox (the minimum the
 * CanonicalPrequal needs). Real PII is collected later, in the lender
 * booking flow.
 *
 * On submit it POSTs to /api/embed/prequal and renders the returned offers
 * in consumer-best order (the API already sorts lowest-APR-first; we never
 * re-order). It then postMessages the result up to the parent SDK loader so
 * the merchant can react via window.EazePay.on(...).
 *
 * House style: white/paper bg, navy #0F172A + light blue #3B82F6, Inter.
 */

import { useEffect, useMemo, useState } from 'react';

const NAVY = '#0F172A';
const BLUE = '#3B82F6';
const BLUE_DARK = '#2563EB';
const BORDER = '#E2E8F0';
const MUTED = '#64748B';
const PAPER = '#FFFFFF';
const FONT = 'Inter, -apple-system, BlinkMacSystemFont, "Helvetica Neue", Arial, sans-serif';

interface Offer {
  lenderId: string;
  displayName: string;
  estimatedAprBps: number;
  estimatedMaxCents: number;
}

type View = 'form' | 'loading' | 'offers' | 'no_offers' | 'error' | 'service_unavailable';

const VERTICALS = ['medpay', 'tradepay', 'coachpay', 'direct'] as const;
type Vertical = (typeof VERTICALS)[number];

function normalizeVertical(v: string | null): Vertical {
  const lower = (v ?? '').toLowerCase();
  return (VERTICALS as readonly string[]).includes(lower) ? (lower as Vertical) : 'medpay';
}

function formatUsd(cents: number): string {
  return (cents / 100).toLocaleString('en-US', {
    style: 'currency',
    currency: 'USD',
    maximumFractionDigits: 0,
  });
}

function formatApr(bps: number): string {
  return (bps / 100).toFixed(2) + '%';
}

/** postMessage to the parent SDK loader. The loader hard-checks origin, so
 * we always include the eazepay-embed source marker. */
function postToParent(message: Record<string, unknown>): void {
  if (typeof window === 'undefined' || window.parent === window) return;
  try {
    window.parent.postMessage({ source: 'eazepay-embed', ...message }, '*');
  } catch {
    /* parent gone — nothing to do */
  }
}

function randomRequestId(): string {
  const rnd =
    typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? crypto.randomUUID().replace(/-/g, '')
      : Math.random().toString(36).slice(2) + Date.now().toString(36);
  return ('embed_' + rnd).slice(0, 48);
}

export default function EmbedPrequalPage() {
  const [merchant, setMerchant] = useState('');
  const [vertical, setVertical] = useState<Vertical>('medpay');
  const [amountDollars, setAmountDollars] = useState('5000');
  const [termMonths, setTermMonths] = useState('24');
  const [consent, setConsent] = useState(false);
  const [view, setView] = useState<View>('form');
  const [offers, setOffers] = useState<Offer[]>([]);
  const [errorMsg, setErrorMsg] = useState('');

  // Read query params on mount (client-only; the iframe src carries them).
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    setMerchant(params.get('merchant') ?? '');
    setVertical(normalizeVertical(params.get('vertical')));
    const amt = params.get('amount');
    if (amt && /^\d+$/.test(amt)) setAmountDollars(String(Math.round(Number(amt) / 100)));
    postToParent({ type: 'ready' });
  }, []);

  const amountCents = useMemo(() => {
    const n = Number(amountDollars);
    return Number.isFinite(n) && n > 0 ? Math.round(n * 100) : 0;
  }, [amountDollars]);

  const canSubmit = consent && amountCents > 0 && Number(termMonths) >= 3 && merchant.length > 0;

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!canSubmit) return;
    setView('loading');
    setErrorMsg('');
    const requestId = randomRequestId();

    try {
      const res = await fetch('/api/embed/prequal', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          merchant,
          amountCents,
          termMonths: Number(termMonths),
          vertical,
          consent: true,
          requestId,
        }),
      });

      if (!res.ok) {
        // 502/503 are infrastructure errors — transient and unrelated to the
        // consumer's credit profile. Show a distinct "temporarily unavailable"
        // state rather than a generic error so the consumer isn't confused.
        if (res.status === 502 || res.status === 503) {
          setView('service_unavailable');
          postToParent({ type: 'error', code: 'service_unavailable' });
          return;
        }
        const code = await res
          .json()
          .then((b: { code?: string }) => b.code ?? 'embed_error')
          .catch(() => 'embed_error');
        setErrorMsg(messageForCode(code));
        setView('error');
        postToParent({ type: 'error', code });
        return;
      }

      const data = (await res.json()) as {
        status: 'offers' | 'no_offers';
        offers: Offer[];
      };

      if (data.status === 'no_offers' || data.offers.length === 0) {
        setView('no_offers');
        postToParent({ type: 'declined', reason: 'no_offers' });
        return;
      }

      // Already consumer-best ordered by the API. Do NOT re-sort.
      setOffers(data.offers);
      setView('offers');
      postToParent({
        type: 'offers',
        count: data.offers.length,
        requestId,
        // Non-PII summary only.
        offers: data.offers.map((o) => ({
          displayName: o.displayName,
          estimatedAprBps: o.estimatedAprBps,
          estimatedMaxCents: o.estimatedMaxCents,
        })),
      });
    } catch {
      setErrorMsg('We could not reach the financing service. Please try again.');
      setView('error');
      postToParent({ type: 'error', code: 'network_error' });
    }
  }

  return (
    <main
      style={{
        minHeight: '100vh',
        background: PAPER,
        color: NAVY,
        fontFamily: FONT,
        padding: '20px',
        boxSizing: 'border-box',
      }}
    >
      <div style={{ maxWidth: 400, margin: '0 auto' }}>
        <Header vertical={vertical} />

        {view === 'form' && (
          <PrequalForm
            amountDollars={amountDollars}
            setAmountDollars={setAmountDollars}
            termMonths={termMonths}
            setTermMonths={setTermMonths}
            consent={consent}
            setConsent={setConsent}
            canSubmit={canSubmit}
            onSubmit={handleSubmit}
          />
        )}

        {view === 'loading' && <LoadingState />}

        {view === 'offers' && (
          <OffersList offers={offers} onClose={() => postToParent({ type: 'close' })} />
        )}

        {view === 'no_offers' && <NoOffersState onClose={() => postToParent({ type: 'close' })} />}

        {view === 'service_unavailable' && (
          <ServiceUnavailableState onRetry={() => setView('form')} />
        )}

        {view === 'error' && <ErrorState message={errorMsg} onRetry={() => setView('form')} />}

        <Footer />
      </div>
    </main>
  );
}

function Header({ vertical }: { vertical: Vertical }) {
  const label =
    vertical === 'medpay'
      ? 'Medical financing'
      : vertical === 'tradepay'
        ? 'Trade financing'
        : vertical === 'coachpay'
          ? 'Coaching financing'
          : 'Financing';
  return (
    <div style={{ marginBottom: 18 }}>
      <div style={{ fontSize: 12, fontWeight: 600, color: BLUE, letterSpacing: 0.4 }}>
        {label.toUpperCase()}
      </div>
      <h1 style={{ fontSize: 20, fontWeight: 700, margin: '4px 0 0', color: NAVY }}>
        Check your options
      </h1>
      <p style={{ fontSize: 13, color: MUTED, margin: '6px 0 0' }}>
        See estimated rates in seconds. This is a soft check — it won&apos;t affect your credit
        score.
      </p>
    </div>
  );
}

function fieldLabelStyle(): React.CSSProperties {
  return { display: 'block', fontSize: 13, fontWeight: 600, color: NAVY, marginBottom: 6 };
}

function inputStyle(): React.CSSProperties {
  return {
    width: '100%',
    boxSizing: 'border-box',
    padding: '10px 12px',
    fontSize: 15,
    fontFamily: FONT,
    color: NAVY,
    background: PAPER,
    border: `1px solid ${BORDER}`,
    borderRadius: 10,
    outline: 'none',
  };
}

function PrequalForm(props: {
  amountDollars: string;
  setAmountDollars: (v: string) => void;
  termMonths: string;
  setTermMonths: (v: string) => void;
  consent: boolean;
  setConsent: (v: boolean) => void;
  canSubmit: boolean;
  onSubmit: (e: React.FormEvent) => void;
}) {
  return (
    <form onSubmit={props.onSubmit} noValidate>
      <div style={{ marginBottom: 14 }}>
        <label htmlFor="ez-amount" style={fieldLabelStyle()}>
          Amount
        </label>
        <div style={{ position: 'relative' }}>
          <span
            style={{
              position: 'absolute',
              left: 12,
              top: '50%',
              transform: 'translateY(-50%)',
              color: MUTED,
              fontSize: 15,
            }}
          >
            $
          </span>
          <input
            id="ez-amount"
            inputMode="numeric"
            value={props.amountDollars}
            onChange={(e) => props.setAmountDollars(e.target.value.replace(/[^\d]/g, ''))}
            style={{ ...inputStyle(), paddingLeft: 24 }}
            aria-describedby="ez-amount-hint"
          />
        </div>
      </div>

      <div style={{ marginBottom: 14 }}>
        <label htmlFor="ez-term" style={fieldLabelStyle()}>
          Term
        </label>
        <select
          id="ez-term"
          value={props.termMonths}
          onChange={(e) => props.setTermMonths(e.target.value)}
          style={inputStyle()}
        >
          {[6, 12, 24, 36, 48, 60].map((m) => (
            <option key={m} value={String(m)}>
              {m} months
            </option>
          ))}
        </select>
      </div>

      <label
        style={{
          display: 'flex',
          gap: 10,
          alignItems: 'flex-start',
          fontSize: 12.5,
          color: MUTED,
          margin: '4px 0 18px',
          cursor: 'pointer',
        }}
      >
        <input
          type="checkbox"
          checked={props.consent}
          onChange={(e) => props.setConsent(e.target.checked)}
          style={{ marginTop: 2, accentColor: BLUE, width: 16, height: 16 }}
          aria-describedby="ez-consent-text"
        />
        <span id="ez-consent-text">
          I agree to a soft credit inquiry to check my financing options. This will not affect my
          credit score. No Social Security number or date of birth is collected at this step.
        </span>
      </label>

      <button
        type="submit"
        disabled={!props.canSubmit}
        style={{
          width: '100%',
          padding: '12px 16px',
          fontSize: 15,
          fontWeight: 600,
          fontFamily: FONT,
          color: PAPER,
          background: props.canSubmit ? BLUE : '#94A3B8',
          border: 'none',
          borderRadius: 10,
          cursor: props.canSubmit ? 'pointer' : 'not-allowed',
          transition: 'background 120ms ease',
        }}
        onMouseEnter={(e) => {
          if (props.canSubmit) e.currentTarget.style.background = BLUE_DARK;
        }}
        onMouseLeave={(e) => {
          if (props.canSubmit) e.currentTarget.style.background = BLUE;
        }}
      >
        Check my options
      </button>
    </form>
  );
}

function LoadingState() {
  return (
    <div style={{ textAlign: 'center', padding: '32px 0', color: MUTED }} aria-live="polite">
      <div
        style={{
          width: 28,
          height: 28,
          margin: '0 auto 12px',
          border: `3px solid ${BORDER}`,
          borderTopColor: BLUE,
          borderRadius: '50%',
          animation: 'ez-spin 0.8s linear infinite',
        }}
      />
      <div style={{ fontSize: 14 }}>Checking your options…</div>
      <style>{'@keyframes ez-spin{to{transform:rotate(360deg)}}'}</style>
    </div>
  );
}

function OffersList({ offers, onClose }: { offers: Offer[]; onClose: () => void }) {
  return (
    <div aria-live="polite">
      <div style={{ fontSize: 14, fontWeight: 600, color: NAVY, marginBottom: 10 }}>
        {offers.length === 1
          ? 'You have 1 estimated option'
          : `You have ${offers.length} estimated options`}
      </div>
      <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'grid', gap: 10 }}>
        {offers.map((o) => (
          <li
            key={o.lenderId}
            style={{
              border: `1px solid ${BORDER}`,
              borderRadius: 12,
              padding: '12px 14px',
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
            }}
          >
            <div>
              <div style={{ fontSize: 14, fontWeight: 600, color: NAVY }}>{o.displayName}</div>
              <div style={{ fontSize: 12, color: MUTED }}>
                up to {formatUsd(o.estimatedMaxCents)}
              </div>
            </div>
            <div style={{ textAlign: 'right' }}>
              <div style={{ fontSize: 16, fontWeight: 700, color: BLUE }}>
                {formatApr(o.estimatedAprBps)}
              </div>
              <div style={{ fontSize: 11, color: MUTED }}>est. APR</div>
            </div>
          </li>
        ))}
      </ul>
      {/* U3 — non-personalisation disclaimer required below the offer list.
          Placed once here, not inside each card, to avoid repetition. */}
      <p style={{ fontSize: 11, color: MUTED, margin: '14px 0 0' }}>
        Rates shown are representative estimates based on typical approval criteria. Your actual
        rate will be determined during a full credit application.
      </p>
      <button
        type="button"
        onClick={onClose}
        style={{
          marginTop: 14,
          width: '100%',
          padding: '11px 16px',
          fontSize: 14,
          fontWeight: 600,
          color: NAVY,
          background: PAPER,
          border: `1px solid ${BORDER}`,
          borderRadius: 10,
          cursor: 'pointer',
        }}
      >
        Done
      </button>
    </div>
  );
}

function NoOffersState({ onClose }: { onClose: () => void }) {
  return (
    <div aria-live="polite">
      <div style={{ fontSize: 15, fontWeight: 600, color: NAVY, marginBottom: 8 }}>
        No pre-qualified options found
      </div>
      <p style={{ fontSize: 13, color: MUTED, margin: 0 }}>
        We weren&apos;t able to find pre-qualified options at this time.
      </p>
      {/* Primary CTA: a full application collects additional detail and may
          still result in an approval. The parent SDK reacts to this message
          by routing the consumer to the merchant's full-application flow. */}
      <button
        type="button"
        onClick={() =>
          window.parent.postMessage(
            { source: 'eazepay-embed', type: 'full_application_requested' },
            '*',
          )
        }
        style={{
          marginTop: 16,
          width: '100%',
          padding: '11px 16px',
          fontSize: 14,
          fontWeight: 600,
          fontFamily: FONT,
          color: PAPER,
          background: BLUE,
          border: 'none',
          borderRadius: 10,
          cursor: 'pointer',
        }}
      >
        Continue with full application
      </button>
      <button
        type="button"
        onClick={onClose}
        style={{
          marginTop: 8,
          width: '100%',
          padding: '9px 16px',
          fontSize: 13,
          fontWeight: 500,
          fontFamily: FONT,
          color: MUTED,
          background: 'transparent',
          border: 'none',
          borderRadius: 10,
          cursor: 'pointer',
          textDecoration: 'underline',
          textUnderlineOffset: 2,
        }}
      >
        Close
      </button>
    </div>
  );
}

/** U5 — distinct state for 502/503 responses. These are infrastructure
 * failures, not credit decisions. Messaging avoids implying anything about
 * the consumer's creditworthiness. */
function ServiceUnavailableState({ onRetry }: { onRetry: () => void }) {
  return (
    <div role="alert">
      <div style={{ fontSize: 15, fontWeight: 600, color: NAVY, marginBottom: 8 }}>
        Temporarily unavailable
      </div>
      <p style={{ fontSize: 13, color: MUTED, margin: 0 }}>
        Financing pre-qualification is temporarily unavailable. Please try again in a few minutes.
      </p>
      <button
        type="button"
        onClick={onRetry}
        style={{
          marginTop: 16,
          width: '100%',
          padding: '11px 16px',
          fontSize: 14,
          fontWeight: 600,
          fontFamily: FONT,
          color: PAPER,
          background: BLUE,
          border: 'none',
          borderRadius: 10,
          cursor: 'pointer',
        }}
      >
        Try again
      </button>
    </div>
  );
}

function ErrorState({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div role="alert">
      <div style={{ fontSize: 15, fontWeight: 600, color: NAVY, marginBottom: 8 }}>
        Something went wrong
      </div>
      <p style={{ fontSize: 13, color: MUTED, margin: 0 }}>{message}</p>
      <button
        type="button"
        onClick={onRetry}
        style={{
          marginTop: 16,
          width: '100%',
          padding: '11px 16px',
          fontSize: 14,
          fontWeight: 600,
          color: PAPER,
          background: BLUE,
          border: 'none',
          borderRadius: 10,
          cursor: 'pointer',
        }}
      >
        Try again
      </button>
    </div>
  );
}

function Footer() {
  return (
    <div
      style={{
        marginTop: 22,
        paddingTop: 14,
        borderTop: `1px solid ${BORDER}`,
        fontSize: 11,
        color: MUTED,
        textAlign: 'center',
      }}
    >
      Secured by EazePay · Soft inquiry only
    </div>
  );
}

function messageForCode(code: string): string {
  switch (code) {
    case 'rate_limited':
      // The actual window is 1 hour — "in a moment" was misleading.
      return 'Too many requests from this site. Please try again later or contact the business.';
    case 'merchant_key_missing':
    case 'merchant_key_malformed':
    case 'merchant_key_unknown':
      return 'This financing widget is not configured correctly. Please contact the business.';
    case 'embed_unavailable':
      return 'Financing pre-qualification is temporarily unavailable. Please try again later.';
    default:
      return 'We could not complete your check. Please try again.';
  }
}
