/*!
 * EazePay merchant embed loader — "one script tag → financing button".
 *
 * Usage (merchant drops this on their page):
 *
 *   <script
 *     src="https://<portal-host>/embed/eazepay.js"
 *     data-merchant="MERCHANT_PUBLIC_KEY"
 *     data-amount="500000"
 *     data-vertical="medpay"></script>
 *
 * Security model — THE IFRAME IS THE PII BOUNDARY:
 *   The merchant's page NEVER handles consumer PII. This loader injects a
 *   button and, on click, opens a modal whose only content is an <iframe>
 *   pointed at the EazePay-hosted prequal page (/embed/prequal). Everything
 *   the consumer types lives inside that cross-origin iframe; the merchant
 *   page only ever receives the *result* (offer count / declined / closed)
 *   via postMessage — never a name, never a financial field.
 *
 * Design rails:
 *   - Dependency-free vanilla JS. No framework, no globals beyond window.EazePay.
 *   - Idempotent: safe to include the tag twice; the second load no-ops.
 *   - Accessible: real <button>, role="dialog" + aria-modal, focus trap,
 *     ESC + backdrop close, focus restored to the trigger on close.
 *   - House style: white/paper bg, navy #0F172A + light blue #3B82F6, Inter.
 *
 * Public API (merchant code):
 *   window.EazePay.on('offers', (detail) => { ... });  // offers ready
 *   window.EazePay.on('declined', (detail) => { ... }); // no offers
 *   window.EazePay.on('closed', () => { ... });          // modal closed
 *   window.EazePay.open();   // open the modal programmatically
 *   window.EazePay.close();  // close it
 */
(function () {
  'use strict';

  // ----- idempotency guard -------------------------------------------------
  // Re-loading the tag (or double-including it) must not double-bind handlers
  // or inject two buttons. The first load wins; later loads no-op.
  if (window.EazePay && window.EazePay.__loaded) {
    return;
  }

  var NAVY = '#0F172A';
  var BLUE = '#3B82F6';
  var BLUE_DARK = '#2563EB';
  var PAPER = '#FFFFFF';
  var BORDER = '#E2E8F0';
  var FONT = 'Inter, -apple-system, BlinkMacSystemFont, "Helvetica Neue", Arial, sans-serif';

  // The <script> element that loaded us. `document.currentScript` is the
  // executing tag; we fall back to the last eazepay.js script for older
  // engines / async injection.
  var selfScript =
    document.currentScript ||
    (function () {
      var all = document.getElementsByTagName('script');
      for (var i = all.length - 1; i >= 0; i--) {
        if ((all[i].src || '').indexOf('/embed/eazepay.js') !== -1) return all[i];
      }
      return null;
    })();

  // Derive the portal origin from our own <script src> so the iframe always
  // points back at the host that served the loader (no hardcoded host).
  function portalOrigin() {
    try {
      if (selfScript && selfScript.src) return new URL(selfScript.src).origin;
    } catch (e) {
      /* fall through */
    }
    return window.location.origin;
  }

  var ORIGIN = portalOrigin();

  // ----- config from data-* attributes -------------------------------------
  function readConfig() {
    var d = (selfScript && selfScript.dataset) || {};
    return {
      merchant: d.merchant || '',
      // Amount is in CENTS (integer). Default 500000 = $5,000.
      amount: /^\d+$/.test(d.amount || '') ? d.amount : '500000',
      vertical: (d.vertical || 'medpay').toLowerCase(),
      label: d.label || 'Check your financing options',
      // Where to mount: an explicit target id, else inline after the script.
      mount: d.mount || 'eazepay-embed',
    };
  }

  var CONFIG = readConfig();

  // ----- event bus ---------------------------------------------------------
  var listeners = { offers: [], declined: [], closed: [], error: [], ready: [] };

  function on(event, cb) {
    if (typeof cb !== 'function') return;
    if (!listeners[event]) listeners[event] = [];
    listeners[event].push(cb);
  }

  function emit(event, detail) {
    var cbs = listeners[event] || [];
    for (var i = 0; i < cbs.length; i++) {
      try {
        cbs[i](detail);
      } catch (e) {
        // A merchant callback throwing must not break the embed.
        if (window.console && console.error) {
          console.error('[EazePay] listener for "' + event + '" threw:', e);
        }
      }
    }
  }

  // ----- DOM helpers -------------------------------------------------------
  function el(tag, props, styles) {
    var node = document.createElement(tag);
    if (props) {
      for (var k in props) {
        if (Object.prototype.hasOwnProperty.call(props, k)) node[k] = props[k];
      }
    }
    if (styles) {
      for (var s in styles) {
        if (Object.prototype.hasOwnProperty.call(styles, s)) node.style[s] = styles[s];
      }
    }
    return node;
  }

  // ----- the trigger button ------------------------------------------------
  function buildButton() {
    var btn = el(
      'button',
      { type: 'button', className: 'eazepay-embed-btn', textContent: CONFIG.label },
      {
        display: 'inline-flex',
        alignItems: 'center',
        gap: '8px',
        font: '600 15px/1.2 ' + FONT,
        color: PAPER,
        background: BLUE,
        border: 'none',
        borderRadius: '10px',
        padding: '12px 18px',
        cursor: 'pointer',
        boxShadow: '0 1px 2px rgba(15,23,42,0.12)',
        transition: 'background 120ms ease',
      },
    );
    btn.setAttribute('aria-haspopup', 'dialog');
    btn.addEventListener('mouseenter', function () {
      btn.style.background = BLUE_DARK;
    });
    btn.addEventListener('mouseleave', function () {
      btn.style.background = BLUE;
    });
    btn.addEventListener('click', open);
    return btn;
  }

  // ----- modal + iframe (the PII boundary) ---------------------------------
  var state = {
    overlay: null,
    dialog: null,
    iframe: null,
    triggerEl: null, // element to restore focus to on close
    open: false,
    keydownHandler: null,
    messageHandler: null,
  };

  function iframeSrc() {
    var u = new URL(ORIGIN + '/embed/prequal');
    u.searchParams.set('merchant', CONFIG.merchant);
    u.searchParams.set('amount', CONFIG.amount);
    u.searchParams.set('vertical', CONFIG.vertical);
    return u.toString();
  }

  function focusable(container) {
    return Array.prototype.slice.call(
      container.querySelectorAll(
        'a[href], button:not([disabled]), iframe, [tabindex]:not([tabindex="-1"])',
      ),
    );
  }

  function open() {
    if (state.open) return;
    state.open = true;
    state.triggerEl = document.activeElement;

    var overlay = el(
      'div',
      { className: 'eazepay-embed-overlay' },
      {
        position: 'fixed',
        inset: '0',
        background: 'rgba(15,23,42,0.55)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: '16px',
        zIndex: '2147483646', // just under the max so we sit above merchant UI
        font: '400 15px/1.5 ' + FONT,
      },
    );

    var dialog = el(
      'div',
      { className: 'eazepay-embed-dialog' },
      {
        position: 'relative',
        width: '100%',
        maxWidth: '440px',
        maxHeight: '90vh',
        background: PAPER,
        borderRadius: '16px',
        border: '1px solid ' + BORDER,
        boxShadow: '0 24px 64px rgba(15,23,42,0.32)',
        overflow: 'hidden',
        display: 'flex',
        flexDirection: 'column',
      },
    );
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    dialog.setAttribute('aria-label', 'Check your financing options');

    // Header with a real close button.
    var header = el('div', null, {
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'space-between',
      padding: '14px 16px',
      borderBottom: '1px solid ' + BORDER,
      color: NAVY,
      font: '600 15px/1.2 ' + FONT,
    });
    header.appendChild(el('span', { textContent: 'Financing options' }));

    var closeBtn = el(
      'button',
      { type: 'button', textContent: '×', 'aria-label': 'Close' },
      {
        font: '400 22px/1 ' + FONT,
        color: NAVY,
        background: 'transparent',
        border: 'none',
        cursor: 'pointer',
        padding: '4px 8px',
        borderRadius: '8px',
      },
    );
    closeBtn.setAttribute('aria-label', 'Close');
    closeBtn.addEventListener('click', close);
    header.appendChild(closeBtn);

    var iframe = el(
      'iframe',
      {
        src: iframeSrc(),
        title: 'EazePay pre-qualification',
        // Sandbox: the iframe needs scripts + same-origin (to its own host)
        // + form submission, but is denied top-navigation of the merchant page.
        allow: 'clipboard-write',
      },
      {
        border: 'none',
        width: '100%',
        height: '560px',
        maxHeight: '78vh',
        background: PAPER,
        display: 'block',
      },
    );
    iframe.setAttribute('sandbox', 'allow-scripts allow-forms allow-same-origin allow-popups');
    state.iframe = iframe;

    dialog.appendChild(header);
    dialog.appendChild(iframe);
    overlay.appendChild(dialog);
    document.body.appendChild(overlay);

    state.overlay = overlay;
    state.dialog = dialog;

    // Backdrop click closes (but not clicks inside the dialog).
    overlay.addEventListener('mousedown', function (ev) {
      if (ev.target === overlay) close();
    });

    // Focus trap + ESC.
    state.keydownHandler = function (ev) {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        close();
        return;
      }
      if (ev.key === 'Tab') {
        var items = focusable(dialog);
        if (items.length === 0) return;
        var first = items[0];
        var last = items[items.length - 1];
        if (ev.shiftKey && document.activeElement === first) {
          ev.preventDefault();
          last.focus();
        } else if (!ev.shiftKey && document.activeElement === last) {
          ev.preventDefault();
          first.focus();
        }
      }
    };
    document.addEventListener('keydown', state.keydownHandler, true);

    // postMessage bridge — ONLY accept messages from our own iframe origin.
    state.messageHandler = function (ev) {
      if (ev.origin !== ORIGIN) return; // hard origin check — no PII trust leak
      if (!ev.data || ev.data.source !== 'eazepay-embed') return;
      handleFrameMessage(ev.data);
    };
    window.addEventListener('message', state.messageHandler);

    // Move focus into the dialog (close button is a safe first stop).
    closeBtn.focus();
  }

  function handleFrameMessage(msg) {
    switch (msg.type) {
      case 'ready':
        emit('ready', { vertical: CONFIG.vertical });
        break;
      case 'resize':
        // Let the hosted page request a taller frame for long offer lists.
        if (state.iframe && typeof msg.height === 'number') {
          var h = Math.max(360, Math.min(msg.height, 900));
          state.iframe.style.height = h + 'px';
        }
        break;
      case 'offers':
        // detail carries ONLY non-PII offer summary (count + ranked offers).
        emit('offers', {
          count: msg.count,
          offers: msg.offers || [],
          requestId: msg.requestId,
        });
        break;
      case 'declined':
        emit('declined', { reason: msg.reason || null });
        break;
      case 'error':
        emit('error', { code: msg.code || 'embed_error' });
        break;
      case 'close':
        close();
        break;
      default:
        break;
    }
  }

  function close() {
    if (!state.open) return;
    state.open = false;
    if (state.messageHandler) {
      window.removeEventListener('message', state.messageHandler);
      state.messageHandler = null;
    }
    if (state.keydownHandler) {
      document.removeEventListener('keydown', state.keydownHandler, true);
      state.keydownHandler = null;
    }
    if (state.overlay && state.overlay.parentNode) {
      state.overlay.parentNode.removeChild(state.overlay);
    }
    state.overlay = null;
    state.dialog = null;
    state.iframe = null;
    emit('closed', {});
    // Restore focus to whatever opened the modal (a11y).
    if (state.triggerEl && typeof state.triggerEl.focus === 'function') {
      state.triggerEl.focus();
    }
    state.triggerEl = null;
  }

  // ----- mount -------------------------------------------------------------
  function mount() {
    var button = buildButton();
    var target = CONFIG.mount ? document.getElementById(CONFIG.mount) : null;
    if (target) {
      target.appendChild(button);
    } else if (selfScript && selfScript.parentNode) {
      // Inject right where the script tag sits.
      selfScript.parentNode.insertBefore(button, selfScript.nextSibling);
    } else {
      document.body.appendChild(button);
    }
  }

  // ----- public namespace --------------------------------------------------
  window.EazePay = {
    __loaded: true,
    version: '1.0.0',
    config: CONFIG,
    on: on,
    open: open,
    close: close,
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', mount);
  } else {
    mount();
  }
})();
