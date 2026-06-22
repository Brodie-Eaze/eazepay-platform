import { Module } from '@nestjs/common';
import type { DynamicModule, Provider } from '@nestjs/common';
import type { PrismaClient } from '@prisma/client';
import { CronLeaderService } from '@eazepay/service-audit';
import { OrchestrationService } from './orchestration.service.js';
import { DecisionService } from './decision/decision.service.js';
import { DecideController } from './decide.controller.js';
import { BookingController } from './booking.controller.js';
import {
  DecisionPrismaRepository,
  DECISION_REPOSITORY_PORT,
} from './decision/persistence.prisma.js';
import { WarehouseExportJob, WAREHOUSE_EXPORT_BUCKET } from './decision/warehouse-export.job.js';
import {
  LabelBackfillJob,
  LABEL_BACKFILL_OPTIONS,
  type LabelBackfillOptions,
} from './decision/label-backfill.job.js';
import { DsPipelineScheduler } from './decision/ds-pipeline-scheduler.service.js';
import { DecisionDlqRecoveryWorker } from './decision/dlq-recovery.worker.js';
import {
  FairLendingMonitorJob,
  PROXY_REFERENCE_DATA_PORT,
  PROXY_INPUT_RESOLVER,
  FAIR_LENDING_MONITOR_OPTIONS,
  type FairLendingMonitorOptions,
} from './decision/fair-lending-monitor.job.js';
import { SampleProxyReferenceData } from './decision/engine/bisg-sample-reference.js';
import { LenderCatalogService, CATALOG_SOURCE_PORT } from './decision/catalog.service.js';
import { BASIS_CIPHER_PORT } from './decision/engine/persistence.port.js';
import {
  ModelActivationPrismaRepository,
  MODEL_ACTIVATION_WRITER_PORT,
} from './decision/model-activation.prisma.js';
import { ModelActivationService } from './decision/model-activation.service.js';
import {
  CREDIT_PULL_PORT,
  CrsCreditPullAdapter,
  DECISION_METRICS_PORT,
} from './decision/engine/index.js';
import {
  ShadowRunPrismaRepository,
  SHADOW_RUN_REPOSITORY_PORT,
} from './decision/shadow-run.prisma.js';
import { ShadowRunnerService } from './decision/shadow-runner.service.js';
import { PRISMA } from './internal/tokens.js';

/**
 * OrchestrationModule wiring (P7b).
 *
 * New in P7b vs P6:
 *   • basisCipherToken — DI token (from the outer app) for the BasisCipherPort
 *     implementation. In apps/api this is PiiVaultService. Accepted as an
 *     option so orchestration never imports service-user directly, preserving
 *     the dependency boundary (ADR-0027).
 *   • DecisionPrismaRepository — Prisma-backed DecisionRepositoryPort.
 *   • LenderCatalogService — DB-backed CatalogSourcePort.
 *   • DecideController — NestJS POST /v1/decide handler.
 *
 * Existing providers (OrchestrationService, DecisionService) are unchanged;
 * World B (event-driven, live-quote routing) continues to run alongside
 * World A (catalog-only prequal) without mutual interference.
 */
export interface OrchestrationModuleOptions {
  prismaToken: symbol | string | (abstract new (...args: never[]) => PrismaClient);
  /**
   * DI token for the BasisCipherPort — the outer app binds its PiiVaultService
   * (or any opaque-envelope cipher) here. In apps/api:
   *
   *   OrchestrationModule.forRoot({
   *     prismaToken: PrismaService,
   *     basisCipherToken: PiiVaultService,  // ← service-user dependency lives here
   *   })
   *
   * The orchestration module itself never imports service-user.
   */
  basisCipherToken: symbol | string | (abstract new (...args: never[]) => unknown);
  /**
   * Object-storage bucket for the DS/ML warehouse export. Unset (the default) →
   * WarehouseExportJob.run() is an inert no-op, so the job ships dormant in
   * dev/CI and only exports once an operator opts the environment in.
   */
  warehouseExportBucket?: string | null;
  /**
   * Umbrella leader gate for the DS/ML pipeline cron (label backfill + warehouse
   * export). Set by the caller from `env.CRON_LEADER`. When false (the default),
   * the {@link DsPipelineScheduler} is NOT registered, so no @Cron fires in this
   * process — matching how PaymentModule / AuditModule gate their schedulers.
   * The LabelBackfillJob + WarehouseExportJob classes are still registered (so
   * they can be invoked manually / from tests); only the timed TRIGGER is gated.
   */
  dsPipelineCron?: boolean;
  /**
   * Tuning for the label-backfill job (abandonment window + opt-in). Optional;
   * defaults are 30 days and abandonment OFF. Bound to LABEL_BACKFILL_OPTIONS.
   */
  labelBackfill?: LabelBackfillOptions;
  /**
   * Tuning for the fair-lending monitor job (ADR-0039): rolling window, the
   * four-fifths threshold, and the minimum imputed-group cell size. Optional;
   * defaults are ~25 months / 0.8 / 30. Bound to FAIR_LENDING_MONITOR_OPTIONS.
   *
   * NOTE: the monitor runs in `state_only` DEGRADED proxy mode here — the real
   * Census surname/tract reference tables + the sealed-path surname+tract
   * resolver are NOT bound in this worktree (ADR-0039). The sample BISG
   * reference is bound so the machinery is exercisable; production MUST bind the
   * real reference + resolver before relying on `bisg_full`.
   */
  fairLendingMonitor?: FairLendingMonitorOptions;
  /**
   * DI token for a PRODUCTION BISG reference-data adapter (ADR-0043). When set,
   * it OVERRIDES the bundled `SampleProxyReferenceData` so the monitor imputes
   * against the real public-domain Census surname + tract/ZCTA tables. apps/api
   * binds a `CensusProxyReferenceData` loaded from the configured Census files
   * (`loadCensusProxyReferenceData`). Unset (the default) keeps the sample stub
   * → the monitor stays `state_only`.
   */
  proxyReferenceDataToken?: symbol | string | (abstract new (...args: never[]) => unknown);
  /**
   * DI token for the PRODUCTION sealed-path `ProxyInputResolver` (ADR-0039/0043).
   * When set, the monitor flips to `bisg_full`: the resolver decrypts surname +
   * geocode from the encrypted `ConsumerProfile` (apps/api:
   * `SealedProxyInputResolver`) under the KMS envelope, monitoring-only +
   * discarded. Unset (the default) → no resolver bound, the monitor @Optional()-
   * injects null and stays `state_only`. The catalog-only `eazepay-decide`
   * service deliberately leaves this unset (it has no PII vault to bind).
   */
  proxyInputResolverToken?: symbol | string | (abstract new (...args: never[]) => unknown);
  /**
   * DI token for the decision golden-signal metrics adapter (ADR-0037). The
   * outer app binds its OTel-Meter adapter (apps/api:`OtelDecisionMetrics`)
   * here:
   *
   *   OrchestrationModule.forRoot({
   *     prismaToken: PrismaService,
   *     basisCipherToken: PiiVaultService,
   *     metricsToken: OtelDecisionMetrics,  // ← @opentelemetry/* lives in apps/api
   *   })
   *
   * Optional: when omitted, the orchestration service + DLQ worker inject the
   * port `@Optional()` and fall back to NOOP_DECISION_METRICS — they emit
   * nothing and never throw. The orchestration module itself never imports
   * `@opentelemetry/*`, preserving the standalone boundary (ADR-0027/0037).
   */
  metricsToken?: symbol | string | (abstract new (...args: never[]) => unknown);
  /**
   * Live champion-challenger shadow runner (ADR-0047, lane B9). When `true`,
   * registers {@link ShadowRunnerService} + its Prisma-backed repository, and the
   * DecideController fires it per `/v1/decide` request (fire-and-forget, AFTER
   * the served response). When false (the DEFAULT — off in prod), neither is
   * registered: the controller injects the runner @Optional() and the call site
   * is a no-op, so the shadow path adds zero work. Mirrors the `dsPipelineCron`
   * provider-registration gate. Even when on, the runner stays inert until a
   * challenger config is nominated in `challengerConfigRegistry` (empty default).
   */
  shadowRunner?: boolean;
}

@Module({})
export class OrchestrationModule {
  static forRoot(options: OrchestrationModuleOptions): DynamicModule {
    const prisma: Provider = {
      provide: PRISMA,
      useExisting: options.prismaToken as never,
    };

    const basisCipher: Provider = {
      provide: BASIS_CIPHER_PORT,
      useExisting: options.basisCipherToken as never,
    };

    const decisionRepository: Provider = {
      provide: DECISION_REPOSITORY_PORT,
      useExisting: DecisionPrismaRepository,
    };

    const catalogSource: Provider = {
      provide: CATALOG_SOURCE_PORT,
      useExisting: LenderCatalogService,
    };

    // Persisted model-activation trail (ADR-0042). The Prisma adapter binds the
    // writer port; ModelActivationService is the auditable, fail-closed
    // activation control + the authoritative active-version read. Mirrors the
    // decision-repository alias above.
    const modelActivationWriter: Provider = {
      provide: MODEL_ACTIVATION_WRITER_PORT,
      useExisting: ModelActivationPrismaRepository,
    };

    // CRS soft-pull credit port (ADR-0030). Bound to the concrete CRS
    // adapter; OrchestrationService injects it @Optional(), and the adapter
    // self-gates on CRS_BASE_URL / CRS_API_KEY (and the vault subject
    // provider) so it ships dormant — a missing pull is a graceful fallback
    // to the riskScore path, never a boot failure. Mirrors the catalog /
    // decision-repository / basis-cipher port aliases above.
    const creditPull: Provider = {
      provide: CREDIT_PULL_PORT,
      useExisting: CrsCreditPullAdapter,
    };

    // Null (the default) keeps WarehouseExportJob inert — see the option doc.
    const warehouseExportBucket: Provider = {
      provide: WAREHOUSE_EXPORT_BUCKET,
      useValue: options.warehouseExportBucket ?? null,
    };

    // Label-backfill tuning (abandonment window + opt-in). @Optional() on the
    // job, so binding null is fine when the caller passes nothing.
    const labelBackfillOptions: Provider = {
      provide: LABEL_BACKFILL_OPTIONS,
      useValue: options.labelBackfill ?? null,
    };

    // Fair-lending monitor (ADR-0039/0043). Bind the BISG reference data + tuning.
    // DEFAULT: the SAMPLE reference (NOT production Census data) — it only
    // exercises the BISG machinery so the monitor runs in `state_only` degraded
    // mode. PRODUCTION: apps/api passes `proxyReferenceDataToken` (a Census-backed
    // CensusProxyReferenceData) + `proxyInputResolverToken` (the sealed-path
    // SealedProxyInputResolver) to enable `bisg_full`. When the resolver token is
    // unset the job @Optional()-injects null and stays degraded.
    const proxyReferenceData: Provider = options.proxyReferenceDataToken
      ? {
          provide: PROXY_REFERENCE_DATA_PORT,
          useExisting: options.proxyReferenceDataToken as never,
        }
      : { provide: PROXY_REFERENCE_DATA_PORT, useClass: SampleProxyReferenceData };
    const proxyInputResolver: Provider | null = options.proxyInputResolverToken
      ? { provide: PROXY_INPUT_RESOLVER, useExisting: options.proxyInputResolverToken as never }
      : null;
    const fairLendingMonitorOptions: Provider = {
      provide: FAIR_LENDING_MONITOR_OPTIONS,
      useValue: options.fairLendingMonitor ?? null,
    };

    // Decision golden-signal metrics (ADR-0037). Bound ONLY when the outer app
    // passes a token — otherwise the orchestration service + DLQ worker inject
    // DECISION_METRICS_PORT @Optional() and use NOOP_DECISION_METRICS (emit
    // nothing). This is what keeps the module free of any @opentelemetry/*
    // import while still letting apps/api wire a real OTel Meter adapter.
    const metricsPort: Provider | null = options.metricsToken
      ? { provide: DECISION_METRICS_PORT, useExisting: options.metricsToken as never }
      : null;

    const providers: Provider[] = [
      // Infrastructure bindings
      prisma,
      basisCipher,
      warehouseExportBucket,
      labelBackfillOptions,
      proxyReferenceData,
      fairLendingMonitorOptions,
      // Concrete implementations (registered so useExisting can resolve them)
      DecisionPrismaRepository,
      LenderCatalogService,
      CrsCreditPullAdapter,
      ModelActivationPrismaRepository,
      // Port→implementation aliases
      decisionRepository,
      catalogSource,
      creditPull,
      modelActivationWriter,
      // Model-activation control (ADR-0042). Auditable, fail-closed activation +
      // the authoritative active-version read for the request path.
      ModelActivationService,
      // DS/ML warehouse pipeline (Wave 1). The export is dormant until a bucket
      // is bound; the label backfill only writes the DB label columns and is
      // always safe (idempotent + bounded). Both jobs are registered
      // unconditionally so they can be invoked manually / from tests; only the
      // timed TRIGGER (DsPipelineScheduler) is leader-gated below.
      WarehouseExportJob,
      LabelBackfillJob,
      // Decision DLQ recovery worker (ADR-0037). Registered unconditionally so it
      // can be invoked manually / from tests; only the timed TRIGGER
      // (DsPipelineScheduler.runDlqRecovery) is leader-gated below. Reads the
      // already-bound DECISION_REPOSITORY_PORT + BASIS_CIPHER_PORT and the
      // @Optional() DECISION_METRICS_PORT (no-op when the outer app binds none).
      DecisionDlqRecoveryWorker,
      // Fair-lending monitor (ADR-0039). Registered unconditionally so it can be
      // invoked manually / from tests; only the timed TRIGGER
      // (DsPipelineScheduler.runFairLendingMonitor) is leader-gated below. Reads
      // the already-bound DECISION_REPOSITORY_PORT + the sample
      // PROXY_REFERENCE_DATA_PORT; @Optional() on the sealed-path resolver +
      // options. READ-ONLY — it never alters a decision.
      FairLendingMonitorJob,
      // Legacy + existing services (World B — unchanged)
      DecisionService,
      OrchestrationService,
    ];

    // Bind the metrics port alias only when the outer app supplied a token.
    if (metricsPort) providers.push(metricsPort);

    // Live champion-challenger shadow runner (ADR-0047, lane B9). Provider-
    // registration gate (mirrors the DS-pipeline-cron gate): registered ONLY
    // when the caller opts in — default OFF in prod. The DecideController injects
    // ShadowRunnerService @Optional(), so when this block is skipped the
    // controller's shadow call site is a no-op. The Prisma repository is aliased
    // to SHADOW_RUN_REPOSITORY_PORT so the runner persists deltas; the runner
    // itself injects that port @Optional() too (computes + logs even if unbound).
    if (options.shadowRunner === true) {
      providers.push(ShadowRunPrismaRepository);
      providers.push({
        provide: SHADOW_RUN_REPOSITORY_PORT,
        useExisting: ShadowRunPrismaRepository,
      });
      providers.push(ShadowRunnerService);
    }
    // Bind the sealed-path proxy resolver only when the outer app supplied a
    // token (ADR-0043) — this is what flips the monitor to `bisg_full`.
    if (proxyInputResolver) providers.push(proxyInputResolver);

    // Provider-registration gate (mirrors PaymentModule): the scheduler class
    // is only instantiated when this process is the elected cron leader, so its
    // @Cron handlers never fire in unit tests or on a non-leader replica. The
    // CronLeaderService (Postgres advisory lock) is the PRIMARY multi-replica
    // guard; this registration gate is the secondary env switch.
    if (options.dsPipelineCron === true) {
      providers.push(CronLeaderService);
      providers.push(DsPipelineScheduler);
    }

    return {
      module: OrchestrationModule,
      global: true,
      controllers: [DecideController, BookingController],
      providers,
      exports: [OrchestrationService],
    };
  }
}
