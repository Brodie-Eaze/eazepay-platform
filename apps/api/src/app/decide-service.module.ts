import { type MiddlewareConsumer, Module, type NestModule } from '@nestjs/common';
import { APP_FILTER, APP_GUARD, Reflector } from '@nestjs/core';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { ThrottlerStorageRedisService } from '@nest-lab/throttler-storage-redis';
import { LoggerModule } from 'nestjs-pino';
import { AuthModule, JwtAuthGuard } from '@eazepay/service-auth';
import { UserModule } from '@eazepay/service-user';
import { OrchestrationModule } from '@eazepay/service-orchestration';
import { OtelDecisionMetrics } from '../observability/decision-metrics.otel.js';
import { HealthController } from '../health/health.controller.js';
import { loadEnv } from '../config/env.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { RedisModule } from '../redis/redis.module.js';
import { RedisService } from '../redis/redis.service.js';
import { ProblemExceptionFilter } from '../common/filters/problem-exception.filter.js';
import { RequestIdMiddleware } from '../common/middleware/request-id.middleware.js';
import { BasisCipherPiiVaultAdapter } from './basis-cipher-pii-vault.adapter.js';

const env = loadEnv();

/**
 * DecideServiceModule — the thin standalone module behind the Railway
 * `eazepay-decide` service (Stage 4, ADR-0027).
 *
 * It exists so the World A `/v1/decide` prequal endpoint can be hosted as
 * its own Railway service — independently scalable, independently deployable,
 * and isolated from the rest of the platform (webhooks, crons, payments,
 * e-sign, the partner-portal BFF surface). The decision engine is the
 * latency-sensitive, PII-handling hot path; running it standalone means a
 * spike in prequal traffic never contends with the monolith and a deploy of
 * the monolith never restarts the decision path.
 *
 * This module deliberately contains NO new business logic. It re-mounts the
 * EXACT same providers the full AppModule uses for `/v1/decide`, trimmed to
 * the minimal closure that endpoint depends on:
 *
 *   • PrismaModule / RedisModule — the DB + Redis clients (DATABASE_URL,
 *     REDIS_URL). The health/ready probe and JwtAuthGuard both need Redis.
 *   • AuthModule.forRoot — provides JwtAuthGuard (+ TokenService) so the
 *     PII endpoint is never reachable unauthenticated. Registered globally
 *     via APP_GUARD exactly as the monolith does, AND bound to the
 *     controller via @UseGuards (defense in depth — see DecideController).
 *   • UserModule.forRoot — provides PiiVaultService (global), the opaque
 *     envelope cipher the BasisCipherPiiVaultAdapter delegates to so every
 *     persisted DecisionBasis / DecisionDlq row is sealed under the KEK.
 *   • OrchestrationModule.forRoot — DecideController + the catalog-only
 *     decision engine, wired identically to AppModule (same basisCipherToken
 *     boundary, ADR-0027). World B (event-driven routing) ships dormant: no
 *     WebhookModule / EventsModule is mounted here, so the OrchestrationService
 *     listeners never fire in this process.
 *   • HealthController — Railway's liveness/readiness probe surface.
 *   • ProblemExceptionFilter — the platform's RFC-9457 error shape so 4xx/5xx
 *     out of /v1/decide match the monolith byte-for-byte.
 *
 * What it intentionally OMITS (everything /v1/decide does not touch):
 * ThrottlerModule, IdempotencyInterceptor (the engine is idempotent at the
 * persistence layer via applicationId + inputs, ADR-0033 — not via the HTTP
 * interceptor), the request-id middleware (the bootstrap mints one), Swagger
 * gating, every other service module + controller.
 */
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
    OrchestrationModule.forRoot({
      prismaToken: PrismaService,
      // Identical boundary to AppModule: BASIS_CIPHER_PORT →
      // BasisCipherPiiVaultAdapter → PiiVaultService.sealOpaque/openOpaque.
      // The raw PiiVaultService cannot bind directly (its seal(userId, pii)
      // is the structured-PII path) — see the adapter docstring (ADR-0027).
      basisCipherToken: BasisCipherPiiVaultAdapter,
      // OTel decision-metrics adapter (golden signals) — mirrors AppModule (ADR-0037).
      metricsToken: OtelDecisionMetrics,
    }),
    // Global rate limiting — three tiers mirroring AppModule (SEC-throttle).
    // Counters live in Redis so the limit is enforced across the whole fleet,
    // not per replica. The decide path is the latency-sensitive hot path;
    // rate limiting must fire before JWT validation to prevent unauthenticated
    // floods from burning CPU on token verification.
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
    LoggerModule.forRoot({
      pinoHttp: {
        level: env.LOG_LEVEL,
        transport: env.NODE_ENV === 'development' ? { target: 'pino-pretty' } : undefined,
        // Same PII redact list as the monolith (SEC-120). The decide path
        // logs applicationId + decisionId; this guards against an accidental
        // body/headers dump leaking SSN/DOB/contact PII into the log sink.
        redact: {
          paths: [
            'req.headers.authorization',
            'req.headers.cookie',
            'req.headers["x-api-key"]',
            'req.headers["x-csrf-token"]',
            '*.password',
            '*.passwordHash',
            '*.passcode',
            '*.accessToken',
            '*.refreshToken',
            '*.sessionToken',
            '*.bearerToken',
            '*.secret',
            '*.apiKey',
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
            '*.email',
            '*.phone',
            '*.phoneE164',
            '*.mobile',
            '*.address',
            '*.addressLine1',
            '*.addressLine2',
            '*.street',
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
  controllers: [HealthController],
  providers: [
    Reflector,
    OtelDecisionMetrics,
    // Bound to BASIS_CIPHER_PORT via OrchestrationModule.forRoot's
    // basisCipherToken (useExisting). Registered here so the alias resolves;
    // delegates to PiiVaultService (UserModule is global). Mirrors AppModule.
    BasisCipherPiiVaultAdapter,
    // Rate limiter runs BEFORE the JWT guard so unauthenticated floods
    // can't burn CPU on token validation. Order matters in NestJS:
    // guards execute in the order they appear in this array. Mirrors AppModule.
    { provide: APP_GUARD, useClass: ThrottlerGuard },
    // Global guard mirrors AppModule. The DecideController also applies
    // JwtAuthGuard via @UseGuards (defense in depth) so the PII protection
    // never depends solely on this array staying intact.
    { provide: APP_GUARD, useClass: JwtAuthGuard },
    { provide: APP_FILTER, useClass: ProblemExceptionFilter },
  ],
})
export class DecideServiceModule implements NestModule {
  // SEC-051 — request-id middleware runs FIRST so every log line + every
  // Problem+JSON response carries the same correlation id, honouring an
  // inbound X-Request-Id when present. Mirrors AppModule.configure.
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(RequestIdMiddleware).forRoutes('*');
  }
}
