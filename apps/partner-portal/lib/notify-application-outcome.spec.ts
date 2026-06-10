import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Outcome-notification fan-out suite.
 *
 * The load-bearing invariant: `notifyApplicationOutcome` must ACTUALLY
 * CALL `sendOutcomeSMS` for notifiable events — before the fix the line
 * was `void sendOutcomeSMS;`, a no-op reference that never fired, so the
 * borrower's approved/declined/funded SMS silently never sent while the
 * email did.
 *
 * These tests pin: (1) SMS fires with an E.164 `to` derived from the
 * stored bare-digit consumer phone, (2) a mock-provider result (Twilio
 * unset) is logged, not swallowed, (3) a malformed phone is skipped +
 * logged rather than handed to Twilio, (4) non-notifiable events fan out
 * nothing, and (5) an SMS throw never propagates out of the orchestrator.
 */

const sendOutcomeSMS = vi.fn();
const sendApplicationOutcomeEmail = vi.fn();
const hasDb = vi.fn(() => true);
const getDb = vi.fn();

vi.mock('./server-sms', () => ({ sendOutcomeSMS: (...a: unknown[]) => sendOutcomeSMS(...a) }));
vi.mock('./server-email', () => ({
  sendApplicationOutcomeEmail: (...a: unknown[]) => sendApplicationOutcomeEmail(...a),
}));
vi.mock('./db', () => ({ hasDb: () => hasDb(), getDb: () => getDb() }));

import { notifyApplicationOutcome } from './notify-application-outcome';

const APP_ID = '8f1d2e3a-4b5c-6d7e-8f90-a1b2c3d4e5f6';

/**
 * Stub Drizzle's chained `select().from().where().limit()` reader. Each
 * call to `db.select()` shifts the next queued result off `rows`, in the
 * order the orchestrator issues them: application row, then partner row,
 * then (only for bound/funded) the offers read.
 */
function stubDb(rows: unknown[][]): void {
  const queue = [...rows];
  getDb.mockReturnValue({
    select: () => {
      const result = queue.shift() ?? [];
      const chain = {
        from: () => chain,
        where: () => chain,
        limit: () => Promise.resolve(result),
      };
      return chain;
    },
  });
}

const APP_ROW = {
  id: APP_ID,
  brand: 'medpay',
  partnerId: 'p_helio',
  consumerFirst: 'Jane',
  consumerLast: 'Doe',
  consumerPhone: '5551234567',
  amountCents: 2_000_000,
};
const PARTNER_ROW = {
  legalName: 'Helio Dental LLC',
  displayName: 'Helio Dental',
  contactEmail: 'owner@helio.example',
};

beforeEach(() => {
  vi.clearAllMocks();
  hasDb.mockReturnValue(true);
  sendApplicationOutcomeEmail.mockResolvedValue(undefined);
  sendOutcomeSMS.mockResolvedValue({ provider: 'mock', reason: 'twilio not configured' });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('notifyApplicationOutcome — SMS fan-out', () => {
  it('actually calls sendOutcomeSMS with an E.164 to + status body', async () => {
    stubDb([[APP_ROW], [PARTNER_ROW]]);

    await notifyApplicationOutcome({
      applicationId: APP_ID,
      eventType: 'application.decisioned',
      decision: 'approved',
    });

    expect(sendOutcomeSMS).toHaveBeenCalledTimes(1);
    const arg = sendOutcomeSMS.mock.calls[0]?.[0] as { to: string; body: string };
    expect(arg.to).toBe('+15551234567');
    expect(arg.body).toContain('Approved');
    expect(arg.body).toContain('Jane D.');
  });

  it('logs a mock-provider result instead of swallowing it', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    stubDb([[APP_ROW], [PARTNER_ROW]]);

    await notifyApplicationOutcome({
      applicationId: APP_ID,
      eventType: 'loan.defaulted',
    });

    expect(sendOutcomeSMS).toHaveBeenCalledTimes(1);
    expect(info.mock.calls.some(([m]) => String(m).includes('sms mock'))).toBe(true);
  });

  it('skips + logs when the stored phone is malformed (cannot make E.164)', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    stubDb([[{ ...APP_ROW, consumerPhone: '123' }], [PARTNER_ROW]]);

    await notifyApplicationOutcome({
      applicationId: APP_ID,
      eventType: 'application.decisioned',
      decision: 'declined',
    });

    expect(sendOutcomeSMS).not.toHaveBeenCalled();
    expect(info.mock.calls.some(([m]) => String(m).includes('sms skipped'))).toBe(true);
  });

  it('normalizes an 11-digit 1-prefixed phone to E.164', async () => {
    stubDb([[{ ...APP_ROW, consumerPhone: '15551234567' }], [PARTNER_ROW]]);

    await notifyApplicationOutcome({
      applicationId: APP_ID,
      eventType: 'offer.bound',
    });

    const arg = sendOutcomeSMS.mock.calls[0]?.[0] as { to: string };
    expect(arg.to).toBe('+15551234567');
  });

  it('fans out nothing for non-notifiable events', async () => {
    await notifyApplicationOutcome({
      applicationId: APP_ID,
      eventType: 'application.quoted',
    });

    expect(sendOutcomeSMS).not.toHaveBeenCalled();
    expect(sendApplicationOutcomeEmail).not.toHaveBeenCalled();
  });

  it('never throws when the SMS send rejects', async () => {
    sendOutcomeSMS.mockRejectedValue(new Error('twilio exploded'));
    stubDb([[APP_ROW], [PARTNER_ROW]]);

    await expect(
      notifyApplicationOutcome({
        applicationId: APP_ID,
        eventType: 'application.decisioned',
        decision: 'approved',
      }),
    ).resolves.toBeUndefined();
  });
});
