import { type MiddlewareConsumer, Module, type NestModule } from '@nestjs/common';
import { APP_INTERCEPTOR, APP_FILTER, APP_GUARD, Reflector } from '@nestjs/core';
import { ScheduleModule } from '@nestjs/schedule';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { ThrottlerStorageRedisService } from '@nest-lab/throttler-storage-redis';
import { LoggerModule } from 'nestjs-pino';
import { AuthModule, JwtAuthGuard, PASSWORD_RESET_EMAIL_DISPATCHER } from '@eazepay/service-auth';
import { EmailModule, PrismaEmailDispatchAudit } from '@eazepay/service-email';
import { UserModule } from '@eazepay/service-user';
import { AdminModule } from '@eazepay/service-admin';
import { ApplicationModule } from '@eazepay/service-application';
import { AuditModule } from '@eazepay/service-audit';
import { ComplianceDocModule } from '@eazepay/service-compliance-doc';
import { LenderModule } from '@eazepay/service-lender';
import { OrchestrationModule } from '@eazepay/service-orchestration';
import { MerchantModule } from '@eazepay/service-merchant';
import { OtelDecisionMetrics } from '../observability/decision-metrics.otel.js';
import { NotificationModule } from '@eazepay/service-notification';
import { PaymentModule } from '@eazepay/service-payment';
import { RiskModule } from '@eazepay/service-risk';
import { WebhookModule } from '@eazepay/service-webhook';
import { BillingModule } from '@eazepay/service-billing';
import { EventsModule } from '@eazepay/service-events';
import { HealthController } from '../health/health.controller.js';
import { loadEnv } from '../config/env.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { RedisModule } from '../redis/redis.module.js';
import { RedisService } from '../redis/redis.service.js';
import { IdempotencyInterceptor } from '../common/interceptors/idempotency.interceptor.js';
import { ProblemExceptionFilter } from '../common/filters/problem-exception.filter.js';
import { RequestIdMiddleware } from '../common/middleware/request-id.middleware.js';
import { OrchestrationPostSubmitAdapter } from './post-submit.adapter.js';
import { PaymentContractedHookAdapter } from './contracted-hook.adapter.js';
import { BasisCipherPiiVaultAdapter } from './basis-cipher-pii-vault.adapter.js';
import { ApplicationLinkController } from './application-link.controller.js';
import { ESignWebhookController } from './esign-webhook.controller.js';
import { HighsaleWebhookController } from './highsale-webhook.controller.js';
import { OutboxDispatchController } from './outbox-dispatch.controller.js';
import { ObjectStorageModule } from './object-storage.module.js';
import { DevStorageController } from './dev-storage.controller.js';
import { ConsumerDocumentDownloadController } from './document-download.controller.js';
import { BrandedEmailPasswordResetAdapter } from './adapters/branded-email-password-reset.adapter.js';
import {
  PROXY_REFERENCE_DATA_TOKEN,
  SealedProxyInputResolver,
  censusReferenceProvider,
  isCensusBisgConfigured,
  isZipZctaCrosswalkConfigured,
  zipZctaCrosswalkProvider,
} from './fair-lending-bisg.providers.js';

const env = loadEnv();

// Production BISG (ADR-0043): flip the fair-lending monitor to `bisg_full` ONLY
// when the public-domain Census reference files are provisioned. Otherwise the
// monitor keeps the bundled sample reference + stays `state_only`.
const censusBisgEnabled = isCensusBisgConfigured(env);

// ZIP→ZCTA crosswalk (ADR-0043): bound only when both BISG is enabled AND the
// crosswalk path is provisioned. It makes the sealed-path resolver map a USPS ZIP
// to its Census ZCTA so the BISG geo key matches the ZCTA-keyed reference. When
// BISG is on but this is unset, the resolver runs WITHOUT a crosswalk and raises a
// loud `geo_match_rate` alert (the raw ZIP misses the ZCTA reference) — never silent.
const zipZctaCrosswalkEnabled = censusBisgEnabled && isZipZctaCrosswalkConfigured(env);

@Module({
  imports: [
    PrismaModule,
    RedisModule,
    AuthModule.forRoot({
      provider: env.AUTH_PROVIDER,
      isDevelopment: env.NODE_ENV === 'development',
      prismaToken: PrismaService,
      redisToken: RedisService,
      config: {
        jwtIssuer: env.JWT_ISSUER,
        jwtAudience: env.JWT_AUDIENCE,
        jwtAccessSecret: env.JWT_ACCESS_SECRET,
        accessTokenTtlSeconds: env.ACCESS_TOKEN_TTL_SECONDS,
        refreshTokenTtlSeconds: env.REFRESH_TOKEN_TTL_SECONDS,
      },
    }),
    UserModule.forRoot({
      prismaToken: PrismaService,
      keyManager: env.KEY_MANAGER,
      localKekHex: env.LOCAL_KEK_HEX,
      kmsKeyId: env.KMS_KEK_KEY_ID,
      kmsRegion: env.AWS_REGION,
      kycProvider: env.KYC_PROVIDER,
      isDevelopment: env.NODE_ENV === 'development',
    }),
    NotificationModule.forRoot({
      prismaToken: PrismaService,
      isDevelopment: env.NODE_ENV === 'development',
      channels: { email: 'console', sms: 'console', push: 'console' },
    }),
    // EmailModule wires the Resend adapter when RESEND_API_KEY is set,
    // else the Mock adapter that logs to stdout. The audit writer is
    // Prisma-backed (PrismaEmailDispatchAudit) so every send lands in
    // the email_dispatch table for SOC2 evidence — see migration
    // 20260517_email_dispatch_audit.
    EmailModule.forRoot({ prismaToken: PrismaService }),
    RiskModule.forRoot({
      prismaToken: PrismaService,
      deviceProvider: env.DEVICE_RISK_PROVIDER,
      identityProvider: env.IDENTITY_RISK_PROVIDER,
      isDevelopment: env.NODE_ENV === 'development',
    }),
    ObjectStorageModule,
    ComplianceDocModule.forRoot({
      prismaToken: PrismaService,
      bucket: env.COMPLIANCE_DOC_BUCKET,
    }),
    AdminModule.forRoot({ prismaToken: PrismaService }),
    WebhookModule.forRoot({
      prismaToken: PrismaService,
      // SEC-035 — BullMQ queue + worker reuse the shared API ioredis
      // client (no second pool per replica). The factory in
      // WebhookModule.forRoot calls `.client` on the injected service.
      redisToken: RedisService,
      // CRON_LEADER is the umbrella gate — see config/env.ts. Set true
      // on exactly one replica in production. The per-cron
      // `dispatcherEnabled` is the fine-grained kill-switch.
      cronLeader: env.CRON_LEADER,
      dispatcherEnabled: env.WEBHOOK_DISPATCHER_ENABLED,
    }),
    AuditModule.forRoot({
      prismaToken: PrismaService,
      sink: env.AUDIT_SINK,
      localFsRoot: env.AUDIT_LOCAL_FS_ROOT,
      cronLeader: env.CRON_LEADER,
      drainEnabled: env.AUDIT_DRAIN_ENABLED,
      isDevelopment: env.NODE_ENV === 'development',
    }),
    LenderModule.forRoot({
      prismaToken: PrismaService,
      // Scaffold adapters (us_bank, engine_tech, queen_street) throw
      // `pending_api_credentials` at quote() time until env keys are
      // configured. The orchestration engine records this as a per-lender
      // failure and the application proceeds with offers from configured
      // lenders. See services/lender/src/adapters/us-bank.adapter.ts
      // (and siblings) for the docstring listing what to fill in once
      // each API contract is signed.
      adapters: ['buzzpay', 'mock_prime', 'us_bank', 'engine_tech', 'queen_street'],
    }),
    MerchantModule.forRoot({
      prismaToken: PrismaService,
      kybProvider: env.KYB_PROVIDER,
      isDevelopment: env.NODE_ENV === 'development',
    }),
    BillingModule.forRoot({
      // Off by default — see env.BILLING_ENABLED. Flip on per-env once
      // Resend + Stripe are wired and the accounts team is ready.
      // While off, the module is a no-op: no controllers, no service,
      // no /billing/* surface, no effect on the rest of the platform.
      enabled: env.BILLING_ENABLED,
      prismaToken: PrismaService,
      // Mock until the settlements ledger adapter lands; module refuses
      // to boot with 'mock' outside development (see billing.module.ts).
      activitySource: 'mock',
      isDevelopment: env.NODE_ENV === 'development',
    }),
    EventsModule.forRoot({
      // Real-time event bus + SSE streams (master fleet + per-app).
      // Off by default — see env.EVENTS_ENABLED. While off, the
      // module registers nothing: no SSE controllers, no Redis
      // subscriber, no listeners. Other services can still depend on
      // EventsService at compile-time but their `publish()` calls
      // become no-ops via the EventsService.publish() guard.
      enabled: env.EVENTS_ENABLED,
      prismaToken: PrismaService,
      redisToken: RedisService,
    }),
    OrchestrationModule.forRoot({
      prismaToken: PrismaService,
      // BasisCipherPort → BasisCipherPiiVaultAdapter, which delegates to
      // PiiVaultService.sealOpaque/openOpaque (service-user opaque envelope).
      // The raw PiiVaultService cannot bind directly: its `seal(userId, pii)`
      // is the structured-PII path with an incompatible signature, so the
      // engine's `seal(plaintext, aad)` would dispatch onto the wrong method
      // and corrupt every DecisionBasis/DecisionDlq row. The orchestration
      // module never imports service-user directly; this is the only place
      // the DI boundary crosses (ADR-0027).
      basisCipherToken: BasisCipherPiiVaultAdapter,
      // OTel decision-metrics adapter (golden signals). apps/api owns the
      // @opentelemetry/* SDK; bound to DECISION_METRICS_PORT via useExisting (ADR-0037).
      metricsToken: OtelDecisionMetrics,
      // Production BISG (ADR-0043): when the Census reference files are
      // provisioned, override the bundled sample reference with the real
      // Census-backed adapter + bind the sealed-path resolver, flipping the
      // fair-lending monitor to `bisg_full`. The tokens are only passed when
      // configured, so an un-provisioned env keeps the sample + `state_only`.
      ...(censusBisgEnabled
        ? {
            proxyReferenceDataToken: PROXY_REFERENCE_DATA_TOKEN,
            proxyInputResolverToken: SealedProxyInputResolver,
          }
        : {}),
    }),
    ScheduleModule.forRoot(),
    // Global rate limiting — three tiers. Per-route decorators
    // (`@Throttle({ short: { limit, ttl } })` etc) tighten further on
    // auth/login/webhook surfaces.
    //
    /* Counters live in Redis so the limit is enforced across the whole
       fleet, not per replica. With the default in-memory storage each
       pod counts independently and N replicas turn "120 req/min/IP"
       into "120 * N req/min/IP" — silently 10x at 10 replicas. The
       Redis storage adapter writes counters to the same key namespace
       on every replica, so the limit is a true global ceiling no
       matter how many pods are running. We reach into RedisService.client
       (the underlying ioredis instance, exported as a public readonly
       field — see apps/api/src/redis/redis.service.ts) and hand it
       straight to ThrottlerStorageRedisService. */
    ThrottlerModule.forRootAsync({
      imports: [RedisModule],
      inject: [RedisService],
      useFactory: (redis: RedisService) => ({
        throttlers: [
          { name: 'short', ttl: 1_000, limit: 5 }, // 5 req/sec/IP — burst guard
          { name: 'medium', ttl: 10_000, limit: 30 }, // 30 req/10s/IP — spike guard
          { name: 'long', ttl: 60_000, limit: 120 }, // 120 req/min/IP — sustained
        ],
        storage: new ThrottlerStorageRedisService(redis.client),
      }),
    }),
    PaymentModule.forRoot({
      prismaToken: PrismaService,
      provider: env.PAYMENT_PROVIDER,
      bankAccountProvider: env.BANK_ACCOUNT_PROVIDER,
      cronLeader: env.CRON_LEADER,
      collectionCronEnabled: env.COLLECTION_CRON_ENABLED,
      isDevelopment: env.NODE_ENV === 'development',
    }),
    ApplicationModule.forRoot({
      prismaToken: PrismaService,
      postSubmitHookToken: OrchestrationPostSubmitAdapter,
      contractedHookToken: PaymentContractedHookAdapter,
      esignProvider: env.ESIGN_PROVIDER,
      isDevelopment: env.NODE_ENV === 'development',
    }),
    LoggerModule.forRoot({
      pinoHttp: {
        level: env.LOG_LEVEL,
        transport: env.NODE_ENV === 'development' ? { target: 'pino-pretty' } : undefined,
        // SEC-120: extended PII redact list.
        //
        // Pre-fix this list only covered SSN/DOB/card fields plus auth
        // headers. Owner email, phone, names, addresses, EIN/TIN, and
        // refresh/access tokens flowed into Pino unmasked. The dot-star
        // pattern matches at any nesting level so nested objects (e.g.
        // `req.body.owner.email`, `dto.beneficialOwner.firstName`) are
        // covered without enumerating every container.
        //
        // Pino uses fast-redact under the hood; the patterns are
        // dot-separated paths with wildcard support. `[*]` is array
        // wildcard, `*` is single-key wildcard. We don't enumerate
        // `req.body.*.<field>` because `*.<field>` already matches.
        redact: {
          paths: [
            // Request-level secrets
            'req.headers.authorization',
            'req.headers.cookie',
            'req.headers["x-api-key"]',
            'req.headers["x-csrf-token"]',
            // Auth secrets
            '*.password',
            '*.passwordHash',
            '*.passcode',
            '*.accessToken',
            '*.refreshToken',
            '*.sessionToken',
            '*.bearerToken',
            '*.secret',
            '*.apiKey',
            // Identity PII
            '*.ssn',
            '*.ssnLast4',
            '*.dob',
            '*.dateOfBirth',
            '*.birthDate',
            '*.firstName',
            '*.lastName',
            '*.middleName',
            '*.legalName',
            '*.fullName',
            '*.taxId',
            '*.ein',
            '*.tin',
            // Contact PII
            '*.email',
            '*.phone',
            '*.phoneE164',
            '*.mobile',
            // Address PII (street + line1/2 only — city/state/zip
            // are coarser-grained and useful for log triage)
            '*.address',
            '*.addressLine1',
            '*.addressLine2',
            '*.street',
            // Financial
            '*.cardNumber',
            '*.cvv',
            '*.cvc',
            '*.pan',
            '*.routingNumber',
            '*.accountNumber',
            '*.iban',
          ],
          censor: '[redacted]',
        },
      },
    }),
  ],
  controllers: [
    HealthController,
    ApplicationLinkController,
    ESignWebhookController,
    HighsaleWebhookController,
    OutboxDispatchController,
    ConsumerDocumentDownloadController,
    ...(env.OBJECT_STORAGE === 'local-fs' ? [DevStorageController] : []),
  ],
  providers: [
    Reflector,
    OtelDecisionMetrics,
    OrchestrationPostSubmitAdapter,
    PaymentContractedHookAdapter,
    // Bound to BASIS_CIPHER_PORT via OrchestrationModule.forRoot's
    // basisCipherToken (useExisting). Must be registered here so the
    // alias can resolve it. Delegates to PiiVaultService (UserModule is
    // global, so the dep resolves without an explicit import).
    BasisCipherPiiVaultAdapter,
    // Bridges service-auth's PasswordResetEmailDispatcher port to
    // service-email's BrandedEmailService. Lives in apps/api because
    // this is the only place both modules compose; service-auth must
    // not depend on service-email at the package level (would couple
    // two libs that should stay independently testable).
    BrandedEmailPasswordResetAdapter,
    {
      provide: PASSWORD_RESET_EMAIL_DISPATCHER,
      useExisting: BrandedEmailPasswordResetAdapter,
    },
    // Rate limiter runs BEFORE the JWT guard so unauthenticated floods
    // can't burn CPU on token validation. Order matters in NestJS:
    // guards execute in the order they appear in this array.
    { provide: APP_GUARD, useClass: ThrottlerGuard },
    { provide: APP_GUARD, useClass: JwtAuthGuard },
    { provide: APP_INTERCEPTOR, useClass: IdempotencyInterceptor },
    { provide: APP_FILTER, useClass: ProblemExceptionFilter },
    // Production BISG (ADR-0043) — only when the Census reference is provisioned.
    // The reference is loaded async at init; the sealed resolver decrypts surname
    // + geocode from ConsumerProfile for `bisg_full`. Bound to the orchestration
    // tokens via OrchestrationModule.forRoot's proxy*Token (useExisting) above.
    ...(censusBisgEnabled ? [censusReferenceProvider(env), SealedProxyInputResolver] : []),
    // ZIP→ZCTA crosswalk (ADR-0043) — bound when provisioned so the sealed-path
    // resolver hands the monitor a ZCTA geo key (matching the ZCTA-keyed Census
    // reference) instead of a raw ZIP that would silently miss it.
    ...(zipZctaCrosswalkEnabled ? [zipZctaCrosswalkProvider(env)] : []),
  ],
})
export class AppModule implements NestModule {
  // SEC-051 — request-id middleware runs FIRST so every log line +
  // every Problem+JSON response carries the same correlation id. We
  // honour an inbound `X-Request-Id` if the caller supplied one
  // (partner-portal sets one) and mint a UUID otherwise.
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(RequestIdMiddleware).forRoutes('*');
  }
}
