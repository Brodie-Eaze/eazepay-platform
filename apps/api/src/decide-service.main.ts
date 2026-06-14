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

const bootstrap = async (): Promise<void> => {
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

  await app.listen(env.PORT, '0.0.0.0');
  Logger.log(
    `EazePay decide-service listening on :${env.PORT} (${env.NODE_ENV})`,
    'DecideBootstrap',
  );
};

const shutdown = async (signal: string): Promise<void> => {
  Logger.log(`Received ${signal}, shutting down`, 'DecideBootstrap');
  await stopTracing();
  process.exit(0);
};

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));

bootstrap().catch((err) => {
  // eslint-disable-next-line no-console
  console.error('Decide-service bootstrap failed', err);
  process.exit(1);
});
