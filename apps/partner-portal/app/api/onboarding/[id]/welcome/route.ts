/**
 * Partner-portal welcome dispatch — fires on "Approve · go live".
 *
 *   POST /api/onboarding/<id>/welcome
 *
 * Behaviour:
 *   - Operator-gated: requires a signed-in session (master onboarding is
 *     an operator surface). A merchant/none session is rejected 401/403.
 *   - Resolves the business from the onboarding seed, derives its primary
 *     vertical brand, and dispatches the branded welcome email to the
 *     primary contact via lib/server-email.sendPartnerWelcomeEmail. The
 *     send MOCKS (logs + "queued") when RESEND_API_KEY is unset — the
 *     route reports `provider: 'mock'` honestly, never a fake "sent".
 *   - Best-effort: the master approve flow does NOT block on this. An
 *     email failure returns 200 with `queued: false` so the operator sees
 *     an honest note rather than the approve being rolled back.
 *
 * Idempotency: keyed `welcome-<businessId>` so a double-approve dedupes
 * at Resend within its 24h window.
 *
 * SEC: CSRF-wrapped (state-changing — it sends mail).
 * TODO(DB): the durable version is part of POST /v1/onboarding/{id}/approve
 * — mint the tenant-scoped partner row, then enqueue the welcome on the
 * notification worker (tenant context carried on the job), audit-logged.
 */
import { NextResponse, type NextRequest } from 'next/server';
import { BRANDS, type BrandCode } from '@eazepay/shared-types';
import { enforceCsrf } from '../../../../../lib/csrf.js';
import { getSessionContext } from '../../../../../lib/session';
import { ONBOARDING_BUSINESSES } from '../../../../../lib/onboarding-data';
import { sendPartnerWelcomeEmail, type SendableBrand } from '../../../../../lib/server-email';

function problem(status: number, code: string, detail?: string): NextResponse {
  return NextResponse.json(
    {
      type: 'about:blank',
      title: status === 401 ? 'Unauthorized' : status === 403 ? 'Forbidden' : 'Bad Request',
      status,
      code,
      ...(detail ? { detail } : {}),
    },
    { status },
  );
}

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const csrfFail = enforceCsrf(req);
  if (csrfFail) return csrfFail;

  const { id } = await params;
  const biz = ONBOARDING_BUSINESSES.find((b) => b.id === id);
  if (!biz) return problem(404, 'unknown_business');

  const session = await getSessionContext(req);
  if (session.mode === 'none') return problem(401, 'not_signed_in');

  // Welcome is brand-themed off the business's PRIMARY vertical. A
  // multi-brand business gets the first brand's surface; the parent
  // EazePay surface is the fallback when (unexpectedly) no brand is set.
  const primary = biz.brands[0];
  const brand: SendableBrand = primary ?? 'direct';
  const slug = primary ? (BRANDS[primary as BrandCode].slug as string) : '';

  // Absolute URLs off the request origin so links land on this deploy.
  const origin = req.headers.get('origin') ?? `${req.nextUrl.protocol}//${req.nextUrl.host}`;
  const loginUrl = slug ? `${origin}/v/${slug}` : `${origin}/sign-in`;
  // TODO(email): mint a real single-use set-password token here and put it
  // on the URL. Until apps/api lands, the link points at the brand welcome
  // surface which kicks off the reset flow.
  const resetUrl = slug ? `${origin}/v/${slug}/welcome` : `${origin}/sign-in/reset`;

  try {
    const result = await sendPartnerWelcomeEmail({
      brand,
      to: biz.primaryContact.email,
      idempotencyKey: `welcome-${biz.id}`,
      vars: {
        brand,
        contactName: biz.primaryContact.name,
        businessName: biz.legalName,
        loginUrl,
        resetUrl,
      },
    });
    return NextResponse.json({
      queued: true,
      provider: result.provider,
      to: biz.primaryContact.email,
      brand,
    });
  } catch (err) {
    // Honest: do NOT pretend it sent. The master approve flow treats a
    // false `queued` as "couldn't dispatch — resend from the directory".
    // eslint-disable-next-line no-console
    console.error(
      JSON.stringify({
        level: 'error',
        event: 'partner_welcome.email_failed',
        business_id: biz.id,
        msg: (err as Error).message,
      }),
    );
    return NextResponse.json({ queued: false, to: biz.primaryContact.email, brand });
  }
}
