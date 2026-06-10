import { Injectable, Logger } from '@nestjs/common';
import type { NotificationChannel } from '@prisma/client';
import type {
  ChannelDeliverInput,
  ChannelDeliverResult,
  NotificationChannelAdapter,
} from '../ports/notification-channel.port.js';

/**
 * Twilio SMS adapter. Activated by NotificationModule when the sms
 * channel is set to 'twilio' AND the Twilio env vars are present; the
 * module otherwise selects ConsoleSmsAdapter (same graceful-degradation
 * posture as EmailModule falling back to MockEmailAdapter when
 * RESEND_API_KEY is unset).
 *
 * Wire: POST https://api.twilio.com/2010-04-01/Accounts/{SID}/Messages.json
 * with HTTP basic auth (SID:authToken) and a form-encoded body. We use
 * native fetch — same reasoning as ResendEmailAdapter: one POST doesn't
 * justify the ~vendor SDK, and the notification service must compile
 * WITHOUT a hard `twilio` dependency.
 *
 * Idempotency: Twilio's Messages API has no first-class idempotency
 * header, so we don't claim one. The notification.service dedupes
 * upstream by persisting a row per (channel, notification) before
 * dispatch; the channel layer is best-effort-once. notificationId is
 * forwarded as `ProvideFeedback=false` metadata-free — we simply log it
 * for correlation.
 *
 * Failure posture (mirrors ResendEmailAdapter / the channel-port
 * contract): a provider-rejected send returns { status: 'failed',
 * failureReason } so the service records it as a visible failed row.
 * Unexpected exceptions (network / timeout) are rethrown — the service's
 * per-channel catch marks the row 'failed' with 'adapter_exception' and
 * isolates the failure from other channels. Nothing is silently
 * swallowed: every outcome is either an audited row or a logged throw.
 */
@Injectable()
export class TwilioSmsAdapter implements NotificationChannelAdapter {
  readonly name = 'twilio';
  readonly channel: NotificationChannel = 'sms';
  private readonly logger = new Logger(TwilioSmsAdapter.name);
  private readonly accountSid: string;
  private readonly authToken: string;
  private readonly fromNumber: string;
  private readonly endpoint: string;

  constructor() {
    const accountSid = process.env.TWILIO_ACCOUNT_SID;
    const authToken = process.env.TWILIO_AUTH_TOKEN;
    const fromNumber = process.env.TWILIO_FROM_NUMBER;
    if (!accountSid || !authToken || !fromNumber) {
      throw new Error(
        'TwilioSmsAdapter constructed but TWILIO_ACCOUNT_SID / TWILIO_AUTH_TOKEN / ' +
          'TWILIO_FROM_NUMBER is unset. NotificationModule should have selected ' +
          'ConsoleSmsAdapter instead.',
      );
    }
    this.accountSid = accountSid;
    this.authToken = authToken;
    this.fromNumber = toE164(fromNumber);
    this.endpoint = `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(
      accountSid,
    )}/Messages.json`;
  }

  async send(input: ChannelDeliverInput): Promise<ChannelDeliverResult> {
    let to: string;
    try {
      to = toE164(input.to);
    } catch (err) {
      // Bad destination is a permanent failure — record it as a visible
      // failed row, don't throw (this isn't a transient adapter fault).
      const reason = err instanceof Error ? err.message : 'invalid_destination';
      this.logger.warn(
        { notificationId: input.notificationId, channel: input.channel, reason },
        'twilio: invalid E.164 destination; suppressing send',
      );
      return { status: 'failed', failureReason: 'invalid_destination' };
    }

    // SMS body = title + body, capped at 2 segments. The notification
    // template owns content; we just frame it for the SMS rail.
    const text = input.title ? `${input.title}\n${input.body}` : input.body;
    const form = new URLSearchParams({
      From: this.fromNumber,
      To: to,
      Body: text.slice(0, 320),
    });

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);
    let res: Response;
    try {
      res = await fetch(this.endpoint, {
        method: 'POST',
        signal: controller.signal,
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Authorization: `Basic ${basicAuth(this.accountSid, this.authToken)}`,
        },
        body: form.toString(),
      });
    } catch (err) {
      // Network / timeout — transient. Rethrow so the service marks the
      // row failed (adapter_exception) and other channels still run.
      const aborted = err instanceof Error && err.name === 'AbortError';
      this.logger.error(
        { notificationId: input.notificationId, channel: input.channel, aborted },
        aborted ? 'twilio request timed out after 15s' : 'twilio network failure',
      );
      throw new SmsSendError(
        aborted ? 'timeout' : 'network',
        aborted ? 'Twilio request timed out after 15s.' : 'Twilio network failure.',
        { transient: true },
      );
    } finally {
      clearTimeout(timer);
    }

    if (!res.ok) {
      const payload = (await res.json().catch(() => ({}))) as {
        code?: number;
        message?: string;
      };
      const code = payload.code ? `twilio_${payload.code}` : `http_${res.status}`;
      // Twilio uses 429 for rate limits and 5xx for its own faults — both
      // transient; 4xx (bad number, unverified sender) is permanent.
      const transient = res.status >= 500 || res.status === 429;
      this.logger.error(
        {
          notificationId: input.notificationId,
          channel: input.channel,
          status: res.status,
          code,
          transient,
        },
        'twilio send rejected',
      );
      if (transient) {
        throw new SmsSendError(code, payload.message ?? `HTTP ${res.status}`, { transient });
      }
      return { status: 'failed', failureReason: code };
    }

    const ok = (await res.json()) as { sid?: string };
    this.logger.log(
      { notificationId: input.notificationId, channel: input.channel, providerRef: ok.sid },
      'twilio send accepted',
    );
    return { status: 'sent', providerRef: ok.sid };
  }
}

export class SmsSendError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly meta: { transient: boolean },
  ) {
    super(message);
    this.name = 'SmsSendError';
  }
}

/**
 * Normalise to E.164 (same shape as apps/partner-portal/lib/server-sms
 * downstream). Destinations resolved from User.phoneE164 are already
 * canonical; this is a defensive last mile for any caller that passes a
 * formatted number. Throws on a value that can't be coerced — Twilio
 * would reject it anyway, and a thrown-here error is cheaper than a
 * round-trip + a 4xx.
 */
function toE164(raw: string): string {
  const trimmed = raw.trim();
  if (/^\+[1-9]\d{6,14}$/.test(trimmed)) return trimmed;
  const digits = trimmed.replace(/[^\d]/g, '');
  // US/Canada convenience: bare 10-digit → +1; 11-digit starting with 1 → +1…
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`;
  throw new Error(`not a valid E.164 phone number: ${raw}`);
}

function basicAuth(user: string, pass: string): string {
  return Buffer.from(`${user}:${pass}`, 'utf8').toString('base64');
}
