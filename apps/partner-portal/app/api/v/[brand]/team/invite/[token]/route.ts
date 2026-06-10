/**
 * Token-scoped team-invite preview.
 *
 *   GET  /api/v/<brand>/team/invite/<token>
 *
 * SEC-P0-1: the public /accept/<brand> landing must show the recipient
 * who invited them + what role they're getting BEFORE they set a
 * password — but it has NO session (the recipient may have never had a
 * cookie). The previous implementation fetched the FULL invite list
 * (GET .../team/invite) and filtered client-side, which either 401'd
 * (broken) or — for any session that could see the list — leaked every
 * pending invitee's email/role/note to the page.
 *
 * This endpoint replaces that: the URL token IS the credential (same
 * model as /invoices/confirm). We validate the token server-side and
 * return ONLY that single invite's minimal, non-PII-leaking fields:
 *   - brand
 *   - role
 *   - inviterName
 *   - inviterNote (the inviter chose to send this to the recipient)
 *   - status
 *   - expiresAt
 *
 * We deliberately DO NOT return recipientEmail, partnerId, inviterEmail,
 * or any other invite. An attacker holding a token already received that
 * specific invite by email; they learn nothing new, and they cannot
 * enumerate other invitees.
 *
 * Unknown token → 404 (no oracle distinguishing "never existed" from
 * "you can't see it"). No session required; no CSRF on a read.
 */
import { NextResponse, type NextRequest } from 'next/server';
import { z } from 'zod';
import { getTeamInvite } from '../../../../../../../lib/team-invites-store';

const BrandEnum = z.enum(['medpay', 'tradepay', 'coachpay']);
// Tokens are minted with randomUUID() — reject anything that isn't a
// UUID before touching the store so we don't leak timing on malformed
// input and so the 404 path is uniform.
const TokenSchema = z.string().uuid();

function problem(status: number, code: string, detail?: string): NextResponse {
  return NextResponse.json(
    {
      type: 'about:blank',
      title: status === 404 ? 'Not Found' : 'Bad Request',
      status,
      code,
      ...(detail ? { detail } : {}),
    },
    { status },
  );
}

export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ brand: string; token: string }> },
) {
  const { brand: brandParam, token: tokenParam } = await params;

  const brandParsed = BrandEnum.safeParse(brandParam);
  if (!brandParsed.success) return problem(404, 'invite_not_found');

  const tokenParsed = TokenSchema.safeParse(tokenParam);
  if (!tokenParsed.success) return problem(404, 'invite_not_found');

  const invite = await getTeamInvite(tokenParsed.data);
  // 404 for both "no such token" AND "token belongs to a different
  // brand" — same response so the path can't be used to probe which
  // brand a token was issued under.
  if (!invite || invite.brand !== brandParsed.data) {
    return problem(404, 'invite_not_found');
  }

  return NextResponse.json({
    invite: {
      brand: invite.brand,
      role: invite.role,
      inviterName: invite.inviterName,
      inviterNote: invite.inviterNote,
      status: invite.status,
      expiresAt: invite.expiresAt,
    },
  });
}
