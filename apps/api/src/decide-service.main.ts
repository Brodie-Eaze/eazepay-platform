import 'reflect-metadata';
import { config as loadDotenv } from 'dotenv';
loadDotenv();
import { loadEnv } from './config/env.js';
import { startTracing, stopTracing } from './observability/tracing.js';

// Standalone bootstrap for the Railway `eazepay-decide` service (Stage 4).
//
// Mounts ONLY DecideServiceModule — the thin closure around the World A
// `/v1/decide` prequal endpoint (DecideController + decision engine + Prisma
// + the JwtAuthGuard auth path + the PII opaque-vault cipher). It contains no
// new business logic: every line below mirrors apps/api/src/main.ts so the
// two boot paths cannot drift in security posture (helmet, CORS, global
// prefix, validation pipes, BigInt serialisation, graceful shutdown).
//
// Differences from main.ts, and why:
//   • AppModule → DecideServiceModule. The monolith's webhooks, crons,
//     payments, e-sign, billing, events, and BFF surface are NOT mounted.
//   • No Swagger. This service exposes one authenticated PII endpoint plus
//     health probes; there is no docs surface to gate. (main.ts mounts
//     Swagger only outside production anyway.)
//   • OTEL_SERVICE_NAME defaults to eazepay-decide via env so its spans are
//     distinguishable from the monolith's in the collector.

// Fastify's default JSON serializer cannot encode BigInt. We encode as
// strings so callers always receive money columns as strings — matching the
// OpenAPI contract and avoiding precision loss across language boundaries
// that don't have BigInt. Identical to apps/api/src/main.ts.
(BigInt.prototype as unknown as { toJSON: () => string }).toJSON = function () {
  return this.toString();
};

// Tracing must start before NestFactory so auto-instrumentation patches
// modules at import time (see observability/tracing.ts).
const env = loadEnv();
startTracing({
  serviceName: env.OTEL_SERVICE_NAME,
  otlpEndpoint: env.OTEL_EXPORTER_OTLP_ENDPOINT,
  nodeEnv: env.NODE_ENV,
});

import type { NestFastifyApplication } from '@nestjs/platform-fastify';
const { NestFactory } = await import('@nestjs/core');
const { FastifyAdapter } = await import('@nestjs/platform-fastify');
const { ValidationPipe, Logger } = await import('@nestjs/common');
const { Logger: PinoLogger } = await import('nestjs-pino');
// SEC-117: nestjs-zod's pipe is the only thing that invokes safeParse on
// `createZodDto(...)` bodies. The decide engine validates its body with its
// own Zod schema inside the controller, but we keep the pipe + ordering
// identical to main.ts so any future DTO-based route behaves the same.
const { ZodValidationPipe } = await import('nestjs-zod');
const { DecideServiceModule } = await import('./app/decide-service.module.js');
// @fastify/helmet lives at the underlying Fastify instance, not Nest —
// dynamic import keeps the module graph aligned with the rest of this file.
const { default: helmet } = await import('@fastify/helmet');

const bootstrap = async (): Promise<NestFastifyApplication> => {
  const app = await NestFactory.create<NestFastifyApplication>(
    DecideServiceModule,
    new FastifyAdapter({ trustProxy: true, bodyLimit: 1024 * 1024 }),
    { bufferLogs: true, rawBody: true },
  );

  app.useLogger(app.get(PinoLogger));

  // Security headers (SEC-006). Registered BEFORE CORS / global pipes / route
  // handlers so every response — including 4xx/5xx from validation, CORS
  // rejections, and unhandled exceptions — carries the headers. Directive
  // rationale is documented at length in apps/api/src/main.ts; this service
  // never mounts Swagger, so the policy stays tight (no inline-style
  // exception needed). See main.ts for the fastify cross-version cast note.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  await app
    .getHttpAdapter()
    .getInstance()
    .register(helmet as never, {
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'"],
          styleSrc: ["'self'"],
          imgSrc: ["'self'", 'data:'],
          connectSrc: ["'self'"],
          frameAncestors: ["'none'"],
        },
      },
      hsts: {
        maxAge: 63072000, // 2 years (HSTS preload list requirement)
        includeSubDomains: true,
        preload: true,
      },
    });

  app.setGlobalPrefix('v1');
  // SEC-117: pipe ordering matches main.ts. ZodValidationPipe first so any
  // createZodDto body gets its schema invoked; ValidationPipe second covers
  // class-validator DTOs.
  app.useGlobalPipes(
    new ZodValidationPipe(),
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );

  // CORS allowlist = exact origins (CORS_ORIGINS) ∪ regex patterns
  // (CORS_ORIGIN_PATTERNS). Identical to main.ts; the env schema strips the
  // Lovable wildcard in hardened (production/staging) environments and refuses
  // to boot with an empty allowlist there (SEC-047 / SEC-116).
  const exact = new Set(env.CORS_ORIGINS);
  const patterns = env.CORS_ORIGIN_PATTERNS;
  app.enableCors({
    origin: (origin, cb): void => {
      if (!origin) {
        cb(null, true);
        return;
      }
      if (exact.has(origin)) {
        cb(null, true);
        return;
      }
      if (patterns.some((p) => p.test(origin))) {
        cb(null, true);
        return;
      }
      cb(new Error('cors_origin_not_allowed'), false);
    },
    credentials: true,
  });

  // Graceful shutdown (ADR-0037). Identical posture to apps/api/src/main.ts:
  // enableShutdownHooks() so app.close() drains in-flight HTTP + BullMQ work and
  // closes provider resources; the signal handler races that against a 30s
  // deadline. Replaces the bare process.exit(0) that killed in-flight decisions
  // mid-flight on every ECS task replacement.
  app.enableShutdownHooks();

  await app.listen(env.PORT, '0.0.0.0');
  Logger.log(
    `EazePay decide-service listening on :${env.PORT} (${env.NODE_ENV})`,
    'DecideBootstrap',
  );
  return app;
};

/** Hard ceiling on the drain (ADR-0037) — see apps/api/src/main.ts. */
const SHUTDOWN_DEADLINE_MS = 30_000;

/**
 * Graceful shutdown (ADR-0037). Drain via app.close() (fires shutdown hooks),
 * bounded by a 30s deadline, then flush tracing and exit. Mirrors main.ts so
 * the two boot paths cannot drift in shutdown posture.
 */
const shutdown = async (app: NestFastifyApplication | undefined, signal: string): Promise<void> => {
  Logger.log(
    `Received ${signal}, draining (deadline ${SHUTDOWN_DEADLINE_MS}ms)`,
    'DecideBootstrap',
  );
  let exitCode = 0;
  if (app) {
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<'deadline'>((resolve) => {
      timer = setTimeout(() => resolve('deadline'), SHUTDOWN_DEADLINE_MS);
    });
    try {
      const result = await Promise.race([app.close().then(() => 'closed' as const), deadline]);
      if (result === 'deadline') {
        exitCode = 1;
        Logger.error(
          { alert: true, sev: 'warning', signal: 'shutdown_drain_timeout' },
          'decide-service shutdown drain exceeded 30s deadline — forcing exit',
        );
      }
    } catch (err) {
      exitCode = 1;
      Logger.error({ err }, 'error during decide-service graceful shutdown drain');
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  await stopTracing();
  process.exit(exitCode);
};

bootstrap()
  .then((app) => {
    process.on('SIGTERM', () => void shutdown(app, 'SIGTERM'));
    process.on('SIGINT', () => void shutdown(app, 'SIGINT'));
  })
  .catch((err) => {
    // eslint-disable-next-line no-console
    console.error('Decide-service bootstrap failed', err);
    process.exit(1);
  });
