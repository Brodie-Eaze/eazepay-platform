import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  Body,
  Controller,
  HttpCode,
  Inject,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { Request } from 'express';
import type { PrismaClient } from '@prisma/client';
import { ApiBearerAuth } from '@nestjs/swagger';
import { JwtAuthGuard } from '@eazepay/service-auth';
import type { SessionContext } from '@eazepay/service-auth';
import { PRISMA } from './internal/tokens.js';
import {
  aggregateDecision,
  decideRequestSchema,
  persistDecision,
  runDecision,
  type DecisionDisposition,
  type RankedLender,
} from './decision/engine/index.js';
import {
  BASIS_CIPHER_PORT,
  DECISION_REPOSITORY_PORT,
  DecisionPersistenceError,
  type BasisCipherPort,
  type DecisionRepositoryPort,
} from './decision/engine/persistence.port.js';
import {
  CATALOG_SOURCE_PORT,
  type CatalogSourcePort,
} from './decision/engine/catalog-source.port.js';

/**
 * POST /v1/decide — World A catalog-only prequal endpoint (P7b, ADR-0027).
 *
 * Stateless from the caller's point of view: given the same prequal inputs
 * and the same catalog state, the engine MUST produce the same decision.
 * Idempotency is enforced by the persistence layer: a retried request with
 * the same applicationId + inputs replays the stored decision without a
 * second write or a second engine run.
 *
 * Flow:
 *   1. Parse + validate the request body (Zod, strict).
 *   2. Load the enabled catalog from the DB via CatalogSourcePort.
 *   3. Run the engine: runDecision → aggregateDecision.
 *   4. Persist idempotently via persistDecision (ADR-0033).
 *   5. Return { decisionId, idempotencyKey, disposition, rankedLenders }.
 *
 * mlaCovered: the Military Lending Act MAPR-cap flag (ADR-0030) arrives with
 * the credit pull. No DMDC integration exists yet — the handler defaults to
 * false, which is safe for the civilian (World A) path. When DMDC lands,
 * pass the value from the credit-pull result.
 *
 * Auth: this endpoint consumes and persists consumer financial PII, so it
 * MUST NOT be reachable unauthenticated (P0 #5, DECISION-ENGINE-GAP-AUDIT).
 * `JwtAuthGuard` is the platform's standard bearer-token guard and is also
 * registered globally in apps/api via APP_GUARD. We apply it explicitly at
 * the controller level too (defense in depth): the guard travels with this
 * controller wherever it is mounted, so the PII protection does not silently
 * depend on the global APP_GUARD array staying intact or a future @Public()
 * regression. Matches the events/admin controllers' guard pattern.
 */
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller()
export class DecideController {
  private readonly logger = new Logger(DecideController.name);

  constructor(
    @Inject(DECISION_REPOSITORY_PORT)
    private readonly repository: DecisionRepositoryPort,
    @Inject(BASIS_CIPHER_PORT)
    private readonly cipher: BasisCipherPort,
    @Inject(CATALOG_SOURCE_PORT)
    private readonly catalog: CatalogSourcePort,
    @Inject(PRISMA) private readonly prisma: PrismaClient,
  ) {}

  @Post('decide')
  @HttpCode(200)
  async decide(
    @Body() body: unknown,
    @Req() httpRequest: Request & { user?: SessionContext },
  ): Promise<DecideHttpResponse> {
    // ── 1. Parse ──────────────────────────────────────────────────────────
    const parsed = decideRequestSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException({
        message: 'Invalid decide request',
        errors: parsed.error.flatten().fieldErrors,
      });
    }
    const request = parsed.data;

    // ── 1b. F-001: ownership / IDOR check ─────────────────────────────────
    // The handler durably persists a credit decision + encrypted §615(a)
    // basis against `applicationId`. Never trust that id from the body alone:
    // verify the Application belongs to the authenticated user BEFORE the
    // engine runs or anything is written, mirroring BookingController. Both
    // "not found" and "found but not yours" return an identical 404 — no
    // existence leak. We also read the owning Application's `merchantId` so
    // the durable rows carry the real tenant (was hardcoded null), which is
    // what F-002's RLS + idempotency tenant-binding key off.
    const app = await this.prisma.application.findUnique({
      where: { id: request.applicationId },
      select: { userId: true, merchantId: true },
    });
    if (!app) {
      throw new NotFoundException({ code: 'not_found', message: 'Application not found' });
    }
    const authenticatedUserId = httpRequest.user?.userId;
    if (!authenticatedUserId || app.userId !== authenticatedUserId) {
      throw new NotFoundException({ code: 'not_found', message: 'Application not found' });
    }
    const merchantId = app.merchantId ?? null;

    // F-002 defense-in-depth: when the session is merchant-scoped (`mid` claim),
    // the application's tenant MUST match. This blocks a merchant-portal user
    // whose token is scoped to merchant B from deciding on a merchant-A
    // application even if a stale/foreign user binding ever slipped through.
    // Same opaque 404 — no cross-tenant existence leak.
    const sessionMerchantId = httpRequest.user?.merchantId ?? null;
    if (sessionMerchantId !== null && merchantId !== sessionMerchantId) {
      throw new NotFoundException({ code: 'not_found', message: 'Application not found' });
    }

    // ── 2. Load catalog ───────────────────────────────────────────────────
    let products;
    try {
      const catalogSignal = AbortSignal.timeout(8_000); // 8s ceiling; catalog query should be << 100ms
      products = await this.catalog.listEnabled({ signal: catalogSignal });
    } catch (err) {
      this.logger.error(
        { err, applicationId: request.applicationId },
        'catalog.listEnabled failed',
      );
      throw new InternalServerErrorException('catalog_unavailable');
    }

    // ── 3. Run engine ─────────────────────────────────────────────────────
    // mlaCovered: defaults false until DMDC integration (ADR-0030).
    const mlaCovered = false;
    const runResult = runDecision(request, products, { mlaCovered });
    const aggregated = aggregateDecision(request, runResult);

    // ── 4. Persist idempotently ───────────────────────────────────────────
    // highsaleSnapshotId: null in World A v1 — the engine runs on portal-
    // supplied prequal signals, not a live soft-pull (DECISION-ENGINE-GAP-
    // AUDIT §3). When the CreditPullPort lands it passes the snapshot id here
    // so the DecisionEvent references the encrypted HighsaleSnapshot.
    let persisted;
    try {
      persisted = await persistDecision(
        { request, runResult, aggregated, merchantId, mlaCovered, highsaleSnapshotId: null },
        {
          repository: this.repository,
          cipher: this.cipher,
          now: () => new Date(),
          newId: () => randomUUID(),
          // DS/ML capture is best-effort: a capture failure is logged here and
          // swallowed inside persistDecision — the decision still succeeds.
          // Fair-lending violations (prohibited-basis / direct-identifier /
          // unexpected field reaching the training substrate) are routed to
          // logger.error with alert:true so they page on-call immediately —
          // they must never be buried at WARN alongside routine DB blips.
          onCaptureError: (error, ctx) => {
            const isFairLendingViolation =
              error instanceof Error &&
              /feature_vector_(prohibited_basis|direct_identifier|unexpected_field)/.test(
                error.message,
              );
            if (isFairLendingViolation) {
              this.logger.error(
                {
                  err: error,
                  decisionId: ctx.decisionId,
                  applicationId: ctx.applicationId,
                  alert: true,
                },
                'FAIR-LENDING VIOLATION: prohibited-basis or direct-identifier reached DecisionEvent capture — investigate immediately',
              );
            } else {
              this.logger.warn(
                { err: error, decisionId: ctx.decisionId, applicationId: ctx.applicationId },
                'decision event capture failed — decision authoritative, capture skipped',
              );
            }
          },
        },
      );
    } catch (err) {
      if (err instanceof DecisionPersistenceError) {
        // The basis was dead-lettered inside persistDecision; safe to 5xx.
        this.logger.error(
          {
            cause: (err as Error & { cause?: unknown }).cause,
            applicationId: request.applicationId,
          },
          'decision persist failed — basis dead-lettered',
        );
        throw new InternalServerErrorException('decision_persist_failed');
      }
      throw err;
    }

    // ── 5. Return wire response ───────────────────────────────────────────
    return {
      decisionId: persisted.decisionId,
      idempotencyKey: persisted.idempotencyKey,
      disposition: persisted.disposition,
      replayed: persisted.replayed,
      rankedLenders: persisted.response.rankedLenders,
    };
  }
}

/** HTTP response shape for POST /v1/decide. */
export interface DecideHttpResponse {
  decisionId: string;
  idempotencyKey: string;
  disposition: DecisionDisposition;
  /** True when the response was replayed from a prior identical request. */
  replayed: boolean;
  rankedLenders: RankedLender[];
}
