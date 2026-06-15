'use client';

/**
 * Merchant embed docs + live preview.
 *
 * Shows a merchant exactly what to copy: the one-line <script> snippet, a
 * working live preview of the button + modal (loaded from this same host),
 * and the window.EazePay.on(...) callback contract. House style.
 *
 * This page is public (see middleware `/embed` allowlist). It loads
 * /embed/eazepay.js itself so the "Live preview" button is the real thing.
 */

import { useEffect, useRef, useState } from 'react';

const NAVY = '#0F172A';
const BLUE = '#3B82F6';
const BORDER = '#E2E8F0';
const MUTED = '#64748B';
const PAPER = '#FFFFFF';
const CODE_BG = '#F8FAFC';
const FONT = 'Inter, -apple-system, BlinkMacSystemFont, "Helvetica Neue", Arial, sans-serif';
const MONO = 'ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace';

// A demo public key (well-formed pk_ shape). In non-prod the embed API
// accepts well-formed keys; in prod it fails closed until the key store is
// wired — so this preview only fully round-trips in dev/staging.
const DEMO_KEY = 'pk_demo000000000000000000000000';

const SNIPPET = `<script
  src="https://YOUR_PORTAL_HOST/embed/eazepay.js"
  data-merchant="YOUR_PUBLIC_KEY"
  data-amount="500000"<!-- amount in cents, e.g. 500000 = $5,000 -->
  data-vertical="medpay"></script>`;

const CALLBACK_DOCS = `<script>
  // After the loader runs, window.EazePay is available.
  window.EazePay.on('offers', (detail) => {
    // detail = { count, offers: [{ displayName, estimatedAprBps, estimatedMaxCents }], requestId }
    console.log('Pre-qualified options:', detail.count);
  });

  window.EazePay.on('declined', (detail) => {
    // No options from the soft check — route to a full application.
  });

  window.EazePay.on('closed', () => {
    // The modal was closed.
  });
</script>`;

interface LogLine {
  ts: string;
  event: string;
  detail: string;
}

export default function EmbedDocsPage() {
  const previewRef = useRef<HTMLDivElement>(null);
  const [log, setLog] = useState<LogLine[]>([]);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    // Load the real loader script for the live preview.
    const script = document.createElement('script');
    script.src = '/embed/eazepay.js';
    script.async = true;
    script.dataset.merchant = DEMO_KEY;
    script.dataset.amount = '500000';
    script.dataset.vertical = 'medpay';
    script.dataset.mount = 'eazepay-embed';

    function push(event: string, detail: unknown) {
      setLog((prev) =>
        [
          {
            ts: new Date().toLocaleTimeString(),
            event,
            detail: typeof detail === 'object' ? JSON.stringify(detail) : String(detail),
          },
          ...prev,
        ].slice(0, 8),
      );
    }

    script.onload = () => {
      const ez = (
        window as unknown as { EazePay?: { on: (e: string, cb: (d: unknown) => void) => void } }
      ).EazePay;
      if (!ez) return;
      ez.on('ready', (d) => push('ready', d));
      ez.on('offers', (d) => push('offers', d));
      ez.on('declined', (d) => push('declined', d));
      ez.on('closed', (d) => push('closed', d));
      ez.on('error', (d) => push('error', d));
    };

    document.body.appendChild(script);
    return () => {
      script.remove();
    };
  }, []);

  function copySnippet() {
    void navigator.clipboard?.writeText(SNIPPET).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    });
  }

  return (
    <main
      style={{
        minHeight: '100vh',
        background: PAPER,
        color: NAVY,
        fontFamily: FONT,
        padding: '32px 20px',
      }}
    >
      <div style={{ maxWidth: 760, margin: '0 auto' }}>
        <div style={{ fontSize: 12, fontWeight: 600, color: BLUE, letterSpacing: 0.4 }}>
          MERCHANT SDK
        </div>
        <h1 style={{ fontSize: 28, fontWeight: 700, margin: '6px 0 0' }}>
          Add financing to your site in one line
        </h1>
        <p style={{ fontSize: 15, color: MUTED, margin: '8px 0 0', maxWidth: 600 }}>
          Drop one script tag on your page and your customers get a “Check your financing options”
          button. The check runs inside a secure EazePay iframe — your page never handles any
          customer data.
        </p>

        <Section title="1. Copy the snippet">
          <div style={{ position: 'relative' }}>
            <pre style={preStyle()}>
              <code style={{ fontFamily: MONO }}>{SNIPPET}</code>
            </pre>
            <button type="button" onClick={copySnippet} style={copyBtnStyle()}>
              {copied ? 'Copied' : 'Copy'}
            </button>
          </div>
          {/* U6 — production-readiness gate. Without EMBED_KEY_STORE_READY=true
              the widget silently errors in production; surface this prominently
              so merchants don't go live on a broken integration. */}
          <div
            style={{
              marginTop: 12,
              padding: '12px 14px',
              borderLeft: '4px solid #F59E0B',
              background: '#FFFBEB',
              borderRadius: '0 8px 8px 0',
              fontSize: 13,
              color: NAVY,
              lineHeight: 1.5,
            }}
          >
            <strong>Before going live:</strong> Set{' '}
            <code style={{ fontFamily: MONO }}>EMBED_KEY_STORE_READY=true</code> in your environment
            variables. The preview above only works in development. Without this setting, the widget
            returns errors in production.
          </div>
          <ul style={{ fontSize: 13, color: MUTED, paddingLeft: 18, margin: '10px 0 0' }}>
            <li>
              <code style={{ fontFamily: MONO }}>data-merchant</code> — your public key (
              <code style={{ fontFamily: MONO }}>pk_…</code>). Safe to expose in page source.
            </li>
            <li>
              <code style={{ fontFamily: MONO }}>data-amount</code> — Amount in cents (e.g.{' '}
              <code style={{ fontFamily: MONO }}>500000</code> = $5,000).
            </li>
            <li>
              <code style={{ fontFamily: MONO }}>data-vertical</code> —{' '}
              <code style={{ fontFamily: MONO }}>medpay</code>,{' '}
              <code style={{ fontFamily: MONO }}>tradepay</code>,{' '}
              <code style={{ fontFamily: MONO }}>coachpay</code>, or{' '}
              <code style={{ fontFamily: MONO }}>direct</code>.
            </li>
            <li>
              Optional <code style={{ fontFamily: MONO }}>data-mount=&quot;ELEMENT_ID&quot;</code>{' '}
              to place the button in a specific element.
            </li>
          </ul>
        </Section>

        <Section title="2. Live preview">
          <p style={{ fontSize: 13, color: MUTED, margin: '0 0 12px' }}>
            This is the real loader running on this host. Click the button to open the prequal
            modal.
          </p>
          <div
            style={{
              border: `1px dashed ${BORDER}`,
              borderRadius: 12,
              padding: 20,
              display: 'flex',
              alignItems: 'center',
              gap: 16,
              flexWrap: 'wrap',
            }}
          >
            <div id="eazepay-embed" ref={previewRef} />
            <span style={{ fontSize: 12, color: MUTED }}>
              ← injected by <code style={{ fontFamily: MONO }}>eazepay.js</code>
            </span>
          </div>
        </Section>

        <Section title="3. React to the result">
          <pre style={preStyle()}>
            <code style={{ fontFamily: MONO }}>{CALLBACK_DOCS}</code>
          </pre>
          <div style={{ marginTop: 14 }}>
            <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 6 }}>Event log (live)</div>
            <div
              style={{
                border: `1px solid ${BORDER}`,
                borderRadius: 10,
                background: CODE_BG,
                padding: 12,
                minHeight: 84,
                fontFamily: MONO,
                fontSize: 12,
                color: NAVY,
              }}
            >
              {log.length === 0 ? (
                <span style={{ color: MUTED }}>No events yet — open the preview above.</span>
              ) : (
                log.map((l, i) => (
                  <div key={i} style={{ marginBottom: 2 }}>
                    <span style={{ color: MUTED }}>{l.ts}</span>{' '}
                    <span style={{ color: BLUE, fontWeight: 600 }}>{l.event}</span>{' '}
                    <span>{l.detail}</span>
                  </div>
                ))
              )}
            </div>
          </div>
        </Section>

        <p style={{ fontSize: 11.5, color: MUTED, marginTop: 24 }}>
          The button opens a modal whose only content is an EazePay-hosted iframe. Your customers
          enter their details on EazePay&apos;s origin — never on your page. The soft check collects
          no SSN or date of birth; full identity verification happens later in the application flow.
        </p>
      </div>
    </main>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section style={{ marginTop: 28 }}>
      <h2 style={{ fontSize: 17, fontWeight: 700, margin: '0 0 12px', color: NAVY }}>{title}</h2>
      {children}
    </section>
  );
}

function preStyle(): React.CSSProperties {
  return {
    background: CODE_BG,
    border: `1px solid ${BORDER}`,
    borderRadius: 12,
    padding: 16,
    overflowX: 'auto',
    fontSize: 13,
    lineHeight: 1.5,
    margin: 0,
    color: NAVY,
  };
}

function copyBtnStyle(): React.CSSProperties {
  return {
    position: 'absolute',
    top: 10,
    right: 10,
    fontSize: 12,
    fontWeight: 600,
    fontFamily: FONT,
    color: PAPER,
    background: BLUE,
    border: 'none',
    borderRadius: 8,
    padding: '6px 12px',
    cursor: 'pointer',
  };
}
