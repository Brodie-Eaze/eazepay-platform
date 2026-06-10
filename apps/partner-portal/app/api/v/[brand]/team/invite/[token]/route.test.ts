import { describe, expect, it } from 'vitest';
import { NextRequest } from 'next/server';
import { GET } from './route';
import { createTeamInvite } from '../../../../../../../lib/team-invites-store';

/**
 * SEC-P0-1 regression suite for the token-scoped invite preview.
 *
 * The public /accept/<brand> landing reads invite metadata from this
 * endpoint instead of the full list. These tests prove:
 *   - the happy path returns this invite's safe fields;
 *   - recipientEmail / partnerId / inviterEmail NEVER leak;
 *   - a second invitee's data is NOT reachable via someone else's token;
 *   - invalid / cross-brand / malformed tokens all 404 (no oracle).
 */
function reqFor(brand: string, token: string): NextRequest {
  return new NextRequest(`http://localhost/api/v/${brand}/team/invite/${token}`);
}

describe('GET /api/v/[brand]/team/invite/[token]', () => {
  it('returns only the single invite\'s safe fields (happy path)', async () => {
    const invite = await createTeamInvite({
      brand: 'medpay',
      partnerId: 'p_helio',
      inviterEmail: 'owner@helio.example',
      inviterName: 'Dana Owner',
      recipientEmail: 'newhire@helio.example',
      role: 'Admin',
      inviterNote: 'Welcome aboard',
    });

    const res = await GET(reqFor('medpay', invite.token), {
      params: Promise.resolve({ brand: 'medpay', token: invite.token }),
    });
    expect(res.status).toBe(200);

    const body = (await res.json()) as { invite: Record<string, unknown> };
    expect(body.invite).toEqual({
      brand: 'medpay',
      role: 'Admin',
      inviterName: 'Dana Owner',
      inviterNote: 'Welcome aboard',
      status: 'active',
      expiresAt: invite.expiresAt,
    });
  });

  it('never leaks recipientEmail, partnerId, or inviterEmail', async () => {
    const invite = await createTeamInvite({
      brand: 'tradepay',
      partnerId: 'p_orion',
      inviterEmail: 'boss@orion.example',
      inviterName: 'Sam Boss',
      recipientEmail: 'secret.recipient@orion.example',
      role: 'Operator',
    });

    const res = await GET(reqFor('tradepay', invite.token), {
      params: Promise.resolve({ brand: 'tradepay', token: invite.token }),
    });
    const raw = await res.text();
    expect(raw).not.toContain('secret.recipient@orion.example');
    expect(raw).not.toContain('boss@orion.example');
    expect(raw).not.toContain('p_orion');
    expect(raw).not.toContain(invite.token);
  });

  it('does NOT expose a different invitee via someone else\'s token', async () => {
    const mine = await createTeamInvite({
      brand: 'medpay',
      partnerId: 'p_helio',
      inviterEmail: 'owner@helio.example',
      inviterName: 'Dana Owner',
      recipientEmail: 'me@helio.example',
      role: 'Viewer',
    });
    const theirs = await createTeamInvite({
      brand: 'medpay',
      partnerId: 'p_helio',
      inviterEmail: 'owner@helio.example',
      inviterName: 'Dana Owner',
      recipientEmail: 'someone.else@helio.example',
      role: 'Admin',
    });

    // Holding MY token, I must not be able to learn about THEIR invite.
    const res = await GET(reqFor('medpay', mine.token), {
      params: Promise.resolve({ brand: 'medpay', token: mine.token }),
    });
    const raw = await res.text();
    expect(raw).not.toContain('someone.else@helio.example');
    expect(theirs.recipientEmail).toBe('someone.else@helio.example'); // sanity: it does exist
  });

  it('404s for an unknown token (no existence oracle)', async () => {
    const bogus = '00000000-0000-4000-8000-000000000000';
    const res = await GET(reqFor('medpay', bogus), {
      params: Promise.resolve({ brand: 'medpay', token: bogus }),
    });
    expect(res.status).toBe(404);
    const body = (await res.json()) as { code: string };
    expect(body.code).toBe('invite_not_found');
  });

  it('404s when the token belongs to a different brand', async () => {
    const invite = await createTeamInvite({
      brand: 'medpay',
      partnerId: 'p_helio',
      inviterEmail: 'owner@helio.example',
      inviterName: 'Dana Owner',
      recipientEmail: 'x@helio.example',
      role: 'Viewer',
    });
    const res = await GET(reqFor('coachpay', invite.token), {
      params: Promise.resolve({ brand: 'coachpay', token: invite.token }),
    });
    expect(res.status).toBe(404);
  });

  it('404s for a malformed (non-UUID) token', async () => {
    const res = await GET(reqFor('medpay', 'not-a-uuid'), {
      params: Promise.resolve({ brand: 'medpay', token: 'not-a-uuid' }),
    });
    expect(res.status).toBe(404);
  });
});
