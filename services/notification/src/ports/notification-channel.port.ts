import type { NotificationChannel as Channel } from '@prisma/client';

/**
 * Low-level delivery primitive. One adapter per (channel, provider)
 * tuple — Twilio for SMS, SES/SendGrid for email, APNs/FCM for push, an
 * in-process broadcaster for in_app. The dispatcher routes a Notification
 * to its channel + provider and calls send().
 */
export interface ChannelDeliverInput {
  notificationId: string;
  channel: Channel;
  /** Where to deliver — already resolved by the dispatcher. */
  to: string;
  title: string;
  body: string;
}

export interface ChannelDeliverResult {
  status: 'sent' | 'failed';
  providerRef?: string;
  failureReason?: string;
}

export interface NotificationChannelAdapter {
  readonly name: string;
  readonly channel: Channel;
  send(input: ChannelDeliverInput): Promise<ChannelDeliverResult>;
}

export const NOTIFICATION_CHANNEL_ADAPTERS = Symbol('NOTIFICATION_CHANNEL_ADAPTERS');

/**
 * Token for the selected SMS adapter (Twilio in production, console in
 * dev). NotificationModule binds it to one concrete class at forRoot
 * time so the channel-adapters factory can inject the choice without
 * knowing which provider won — mirrors EMAIL_PROVIDER in service-email.
 */
export const SMS_ADAPTER = Symbol('SMS_ADAPTER');
