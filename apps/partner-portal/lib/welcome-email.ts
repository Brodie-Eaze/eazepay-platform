/**
 * Partner-portal welcome-email builder.
 *
 * Why this lives here (not in @eazepay/service-email):
 *   The package's `renderWelcomeEmail` is intentionally minimal — name,
 *   one portal link, one line of body. The partner-portal welcome that
 *   fires on "Approve · go live" (and on team-member invite) needs MORE:
 *   a short intro, a getting-started / how-to block, AND two distinct
 *   actions — set-your-password (reset) + sign-in (login). Rather than
 *   widen the shared template's contract for one consumer, we render the
 *   richer body here, against the SAME `resolveBrandContext` brand source
 *   so the from-address / accent / legal entity stay identical to every
 *   other branded email. When this copy stabilises it moves up into
 *   service-email as `renderPartnerWelcomeEmail` and this builder collapses
 *   to a re-export.
 *
 * Honesty posture: builds the email body only. The actual SEND is done by
 * lib/server-email.sendPartnerWelcomeEmail, which mocks (logs + "queued")
 * when RESEND_API_KEY is unset — same as every other branded send.
 *
 * PII: name + business name + email only. No financials, no documents.
 */
import { resolveBrandContext, type SendableBrand } from './server-email';

export interface PartnerWelcomeVars {
  /** Vertical brand the welcome is themed to (medpay / tradepay / coachpay).
   *  'direct' / 'master' fall back to the parent EazePay surface. */
  brand: SendableBrand;
  /** Person we greet — primary contact (master flow) or teammate (team flow). */
  contactName: string;
  /** Friendly business name shown in the intro. */
  businessName: string;
  /** Absolute URL to the brand sign-in page. */
  loginUrl: string;
  /** Absolute URL to set / reset the password (one-click, expires 24h). */
  resetUrl: string;
}

export interface BuiltEmail {
  subject: string;
  html: string;
  text: string;
}

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => {
    const m: Record<string, string> = {
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    };
    return m[c] ?? c;
  });
}

/**
 * Build the brand-themed partner welcome email.
 *
 * Copy is brand-derived (subject + intro name the vertical) so MedPay /
 * TradePay / CoachPay merchants each get their own surface from one
 * template. The how-to is the four things a new partner does first:
 * set a password, sign in, configure, invite their team.
 */
export function buildPartnerWelcomeEmail(vars: PartnerWelcomeVars): BuiltEmail {
  const brand = resolveBrandContext(vars.brand);
  const name = esc(vars.contactName);
  const business = esc(vars.businessName);
  const accent = brand.accentHex;

  const subject = `Welcome to ${brand.brandName} — set up your portal`;

  // Getting-started steps, rendered as a numbered list in HTML and a
  // dashed list in text. Kept short — four real first actions.
  const steps: Array<[string, string]> = [
    ['Set your password', 'Use the secure link below — it expires in 24 hours.'],
    ['Sign in', `Open the ${brand.brandName} portal and finish setup.`],
    ['Configure your account', 'Connect your details and review your settings.'],
    ['Add your team', 'Invite teammates from Team & roles — they get the same welcome.'],
  ];

  const stepsHtml = steps
    .map(
      ([t, d], i) =>
        `<tr><td style="padding:0 0 12px;vertical-align:top;width:26px;">` +
        `<span style="display:inline-block;width:22px;height:22px;line-height:22px;text-align:center;border-radius:999px;background:${accent};color:#fff;font-size:12px;font-weight:700;">${i + 1}</span>` +
        `</td><td style="padding:0 0 12px;font-size:14px;line-height:1.5;color:#3a4a63;">` +
        `<strong style="color:#0a1a2f;">${esc(t)}.</strong> ${esc(d)}</td></tr>`,
    )
    .join('');

  const html = `<!doctype html><html><body style="margin:0;padding:24px;background:#f6f8fa;font-family:-apple-system,BlinkMacSystemFont,'SF Pro Text','Segoe UI',sans-serif;color:#0a1a2f;">
  <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="max-width:560px;margin:0 auto;background:#fff;border-radius:14px;border:1px solid rgba(13,21,48,0.10);">
    <tr><td style="padding:28px 28px 8px;">
      <p style="margin:0;font-size:12px;letter-spacing:0.18em;color:${accent};text-transform:uppercase;font-weight:700;">${esc(brand.brandName)} · welcome</p>
      <h1 style="margin:8px 0 4px;font-size:24px;letter-spacing:-0.018em;">Welcome to ${esc(brand.brandName)}, ${name}.</h1>
      <p style="margin:14px 0 18px;font-size:14px;line-height:1.55;color:#3a4a63;">${business} has been approved on ${esc(brand.brandName)}. Your partner portal is configured and ready. Here's how to get started:</p>
      <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="margin:0 0 4px;">${stepsHtml}</table>
      <a href="${esc(vars.resetUrl)}" style="display:inline-block;margin:8px 8px 0 0;padding:11px 20px;background:${accent};color:#fff;text-decoration:none;border-radius:999px;font-size:14px;font-weight:600;">Set your password →</a>
      <a href="${esc(vars.loginUrl)}" style="display:inline-block;margin:8px 0 0;padding:11px 20px;background:#fff;color:${accent};text-decoration:none;border:1px solid ${accent};border-radius:999px;font-size:14px;font-weight:600;">Go to sign-in</a>
      <p style="margin:18px 0 0;font-size:13px;line-height:1.55;color:#6b7a91;">The set-password link expires in 24 hours. If you didn't expect this, ignore this email — your account stays locked until setup is complete.</p>
    </td></tr>
    <tr><td style="padding:14px 28px 24px;font-size:11px;color:#6b7a91;border-top:1px solid #eee;">${esc(brand.legalEntity)} · This is a transactional notification triggered by your ${esc(brand.brandName)} account being approved. Need help? ${esc(brand.helpUrl)}</td></tr>
  </table>
  </body></html>`;

  const text = `Welcome to ${brand.brandName}, ${vars.contactName}.

${vars.businessName} has been approved on ${brand.brandName}. Your partner portal is configured and ready. Getting started:

${steps.map(([t, d], i) => `${i + 1}. ${t} — ${d}`).join('\n')}

Set your password: ${vars.resetUrl}
Sign in: ${vars.loginUrl}

The set-password link expires in 24 hours.

${brand.legalEntity} · ${brand.helpUrl}`;

  return { subject, html, text };
}
