import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TwilioSmsAdapter, SmsSendError } from '../src/adapters/twilio-sms.adapter.js';
import type { ChannelDeliverInput } from '../src/ports/notification-channel.port.js';

const ENV = {
  TWILIO_ACCOUNT_SID: 'AC_test_sid',
  TWILIO_AUTH_TOKEN: 'tok_test',
  TWILIO_FROM_NUMBER: '+15558675309',
};

function baseInput(overrides: Partial<ChannelDeliverInput> = {}): ChannelDeliverInput {
  return {
    notificationId: 'notif-1',
    channel: 'sms',
    to: '+15551234567',
    title: 'Payment received',
    body: 'Your $14.20 payment cleared.',
    ...overrides,
  };
}

function okResponse(sid = 'SM_abc'): Response {
  return {
    ok: true,
    status: 201,
    json: async () => ({ sid }),
  } as unknown as Response;
}

function errResponse(status: number, body: unknown = {}): Response {
  return {
    ok: false,
    status,
    json: async () => body,
  } as unknown as Response;
}

describe('TwilioSmsAdapter', () => {
  beforeEach(() => {
    Object.assign(process.env, ENV);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.TWILIO_ACCOUNT_SID;
    delete process.env.TWILIO_AUTH_TOKEN;
    delete process.env.TWILIO_FROM_NUMBER;
  });

  it('throws at construction when creds are unset (module should pick console instead)', () => {
    delete process.env.TWILIO_AUTH_TOKEN;
    expect(() => new TwilioSmsAdapter()).toThrow(/TWILIO_AUTH_TOKEN/);
  });

  it('POSTs a form-encoded message to the Twilio Messages API with basic auth', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(okResponse('SM_123'));
    const adapter = new TwilioSmsAdapter();

    const result = await adapter.send(baseInput());

    expect(result).toEqual({ status: 'sent', providerRef: 'SM_123' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(
      'https://api.twilio.com/2010-04-01/Accounts/AC_test_sid/Messages.json',
    );
    expect(init!.method).toBe('POST');
    const headers = init!.headers as Record<string, string>;
    expect(headers['Content-Type']).toBe('application/x-www-form-urlencoded');
    expect(headers.Authorization).toBe(
      `Basic ${Buffer.from('AC_test_sid:tok_test').toString('base64')}`,
    );
    const form = new URLSearchParams(init!.body as string);
    expect(form.get('From')).toBe('+15558675309');
    expect(form.get('To')).toBe('+15551234567');
    expect(form.get('Body')).toBe('Payment received\nYour $14.20 payment cleared.');
  });

  it('normalises a bare US 10-digit destination to E.164', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(okResponse());
    const adapter = new TwilioSmsAdapter();

    await adapter.send(baseInput({ to: '(555) 123-4567' }));

    const form = new URLSearchParams(fetchMock.mock.calls[0]![1]!.body as string);
    expect(form.get('To')).toBe('+15551234567');
  });

  it('caps the body at 320 chars (2 SMS segments)', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(okResponse());
    const adapter = new TwilioSmsAdapter();

    await adapter.send(baseInput({ title: '', body: 'x'.repeat(500) }));

    const form = new URLSearchParams(fetchMock.mock.calls[0]![1]!.body as string);
    expect(form.get('Body')!.length).toBe(320);
  });

  it('returns failed (no throw) on an unrecoverable destination', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    const adapter = new TwilioSmsAdapter();

    const result = await adapter.send(baseInput({ to: '12345' }));

    expect(result).toEqual({ status: 'failed', failureReason: 'invalid_destination' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns failed (no throw) on a permanent 4xx — surfaced as an audited failed row', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      errResponse(400, { code: 21211, message: "Invalid 'To' Phone Number" }),
    );
    const adapter = new TwilioSmsAdapter();

    const result = await adapter.send(baseInput());

    expect(result).toEqual({ status: 'failed', failureReason: 'twilio_21211' });
  });

  it('throws on a transient 5xx — NOT swallowed (service marks adapter_exception)', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(errResponse(503));
    const adapter = new TwilioSmsAdapter();

    await expect(adapter.send(baseInput())).rejects.toBeInstanceOf(SmsSendError);
  });

  it('throws on rate limit (429) as transient', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(errResponse(429, { code: 20429 }));
    const adapter = new TwilioSmsAdapter();

    await expect(adapter.send(baseInput())).rejects.toMatchObject({
      meta: { transient: true },
    });
  });

  it('throws on a network failure — NOT swallowed', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('ECONNRESET'));
    const adapter = new TwilioSmsAdapter();

    await expect(adapter.send(baseInput())).rejects.toBeInstanceOf(SmsSendError);
  });
});
