import { DynamicModule, Logger, Module, Provider } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { NotificationController } from './notification.controller.js';
import { NotificationService } from './notification.service.js';
import {
  ConsoleEmailAdapter,
  ConsolePushAdapter,
  ConsoleSmsAdapter,
  InAppChannelAdapter,
} from './adapters/console-channel.adapter.js';
import { TwilioSmsAdapter } from './adapters/twilio-sms.adapter.js';
import {
  NOTIFICATION_CHANNEL_ADAPTERS,
  SMS_ADAPTER,
  type NotificationChannelAdapter,
} from './ports/notification-channel.port.js';
import { NOTIFY_PORT } from './ports/notify.port.js';
import { PRISMA } from './internal/tokens.js';

export interface NotificationModuleOptions {
  prismaToken: symbol | string | (abstract new (...args: never[]) => PrismaClient);
  /** Per-channel provider selection. 'console' is dev only. */
  channels: {
    email: 'console' | 'ses' | 'sendgrid';
    sms: 'console' | 'twilio';
    push: 'console' | 'apns' | 'fcm' | 'pinpoint';
  };
  isDevelopment: boolean;
}

@Module({})
export class NotificationModule {
  static forRoot(options: NotificationModuleOptions): DynamicModule {
    const logger = new Logger('NotificationModule');
    const prisma: Provider = { provide: PRISMA, useExisting: options.prismaToken as never };

    const ensureDev = (channel: string, choice: string): void => {
      if (choice === 'console' && !options.isDevelopment) {
        throw new Error(
          `Console ${channel} adapter is dev-only — wire a production adapter for non-development.`,
        );
      }
    };
    ensureDev('email', options.channels.email);
    ensureDev('sms', options.channels.sms);
    ensureDev('push', options.channels.push);

    // SMS provider selection mirrors EmailModule's useResend gate: when
    // 'twilio' is requested AND the Twilio creds are present, wire the
    // real adapter; otherwise fall back to the console adapter (dev) so
    // boot never throws on a half-configured deployment. A missing-cred
    // 'twilio' selection in production is logged loudly — it means SMS
    // is silently mocked, which ops needs to see.
    const twilioConfigured = Boolean(
      process.env.TWILIO_ACCOUNT_SID &&
        process.env.TWILIO_AUTH_TOKEN &&
        process.env.TWILIO_FROM_NUMBER,
    );
    const useTwilio = options.channels.sms === 'twilio' && twilioConfigured;
    if (options.channels.sms === 'twilio' && !twilioConfigured) {
      logger.warn(
        'sms channel set to twilio but TWILIO_ACCOUNT_SID / TWILIO_AUTH_TOKEN / ' +
          'TWILIO_FROM_NUMBER is incomplete — falling back to ConsoleSmsAdapter ' +
          '(SMS sends are mocked). Set the Twilio env vars to enable real sends.',
      );
    }

    const smsProvider: Provider = useTwilio
      ? { provide: SMS_ADAPTER, useClass: TwilioSmsAdapter }
      : { provide: SMS_ADAPTER, useClass: ConsoleSmsAdapter };

    // Real adapters (SES, APNs/FCM, Pinpoint) plug in alongside Twilio
    // here without changing any caller — the channel router resolves by
    // channel enum, not adapter class.
    const adapters: Provider = {
      provide: NOTIFICATION_CHANNEL_ADAPTERS,
      useFactory: (
        email: ConsoleEmailAdapter,
        sms: NotificationChannelAdapter,
        push: ConsolePushAdapter,
        inApp: InAppChannelAdapter,
      ) => [email, sms, push, inApp],
      inject: [ConsoleEmailAdapter, SMS_ADAPTER, ConsolePushAdapter, InAppChannelAdapter],
    };

    return {
      module: NotificationModule,
      // Global so any service can inject NOTIFY_PORT without each
      // module having to import NotificationModule's full configuration.
      global: true,
      controllers: [NotificationController],
      providers: [
        prisma,
        ConsoleEmailAdapter,
        smsProvider,
        ConsolePushAdapter,
        InAppChannelAdapter,
        adapters,
        NotificationService,
        { provide: NOTIFY_PORT, useExisting: NotificationService },
      ],
      exports: [NotificationService, NOTIFY_PORT],
    };
  }
}
