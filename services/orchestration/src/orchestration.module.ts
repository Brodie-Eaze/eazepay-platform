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
import { LenderCatalogService, CATALOG_SOURCE_PORT } from './decision/catalog.service.js';
import { BASIS_CIPHER_PORT } from './decision/engine/persistence.port.js';
import { CREDIT_PULL_PORT, CrsCreditPullAdapter } from './decision/engine/index.js';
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

    const providers: Provider[] = [
      // Infrastructure bindings
      prisma,
      basisCipher,
      warehouseExportBucket,
      labelBackfillOptions,
      // Concrete implementations (registered so useExisting can resolve them)
      DecisionPrismaRepository,
      LenderCatalogService,
      CrsCreditPullAdapter,
      // Port→implementation aliases
      decisionRepository,
      catalogSource,
      creditPull,
      // DS/ML warehouse pipeline (Wave 1). The export is dormant until a bucket
      // is bound; the label backfill only writes the DB label columns and is
      // always safe (idempotent + bounded). Both jobs are registered
      // unconditionally so they can be invoked manually / from tests; only the
      // timed TRIGGER (DsPipelineScheduler) is leader-gated below.
      WarehouseExportJob,
      LabelBackfillJob,
      // Legacy + existing services (World B — unchanged)
      DecisionService,
      OrchestrationService,
    ];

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
