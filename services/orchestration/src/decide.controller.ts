import { randomUUID } from 'node:crypto';
import {
  Body,
  Controller,
  HttpCode,
  Inject,
  Logger,
  NotFoundException,
  Optional,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { PrismaClient } from '@prisma/client';
import { ApiBearerAuth } from '@nestjs/swagger';
import { JwtAuthGuard } from '@eazepay/service-auth';
import { ProblemError } from '@eazepay/shared-utils';
import type { SessionContext } from '@eazepay/service-auth';
import { PRISMA } from './internal/tokens.js';
import {
  aggregateDecision,
  decideRequestSchema,
  ENGINE_CONFIG_V1,
  persistDecision,
  runDecision,
  toWireRankedLender,
  type DecisionDisposition,
  type RankedLenderWire,
} from './decision/engine/index.js';
// Value import (NOT `import type`): the class is the DI token the constructor's
// @Optional() parameter resolves on via emitDecoratorMetadata. A type-only import
// would erase the runtime metadata and break injection. Same reason the
// basis-cipher / sealed-proxy adapters disable this rule for their DI imports.
// eslint-disable-next-line @typescript-eslint/consistent-type-imports
import { ShadowRunnerService } from './decision/shadow-runner.service.js';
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
 * `/v1/decide` wire-contract constants (ADR-0041, GAP-2).
 *
 * The `/v1/` version segment is applied by the bootstrap
 * (`app.setGlobalPrefix('v1')`), NOT by this controller's path. That makes
 * the version a partner depends on an invisible bootstrap side-effect. We pin
 * it here as a NAMED contract constant so the version is owned by the route's
 * own file and a drift (e.g. a bootstrap refactor that re-versions the route)
 * is caught by the contract test (`decide-contract.spec.ts`) instead of
 * silently shipping. INVARIANT: the bootstrap global prefix MUST equal
 * `DECIDE_API_VERSION`.
 */
export const DECIDE_API_VERSION = 'v1' as const;
/** The controller-relative path; full route = `/${DECIDE_API_VERSION}/${DECIDE_ROUTE}`. */
export const DECIDE_ROUTE = 'decide' as const;

/**
 * Stable RFC-7807 machine codes for `/v1/decide` (ADR-0014 / ADR-0041). These
 * are part of the wire contract: a partner branches on `code`, never on
 * `title`/`detail`. New codes are added here AND to the contract test; an
 * existing code is never silently changed once shipped.
 */
export const DECIDE_PROBLEM_CODES = {
  /** 422 — request body failed Zod validation. Carries field-level `errors`. */
  requestInvalid: 'decide_request_invalid',
  /** 503 — the lender catalog could not be loaded. Transient, retryable. */
  catalogUnavailable: 'catalog_unavailable',
  /** 500 — the decision could not be persisted (basis dead-lettered). */
  persistFailed: 'decision_persist_failed',
} as const;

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
 * mlaCovered: the Military Lending Act MAPR-cap flag (ADR-0030/0046). This
 * catalog-only World-A prequal neither pulls a bureau nor calls the DMDC
 * active-duty database (ADR-0031 forbids live external calls on this fork), so
 * the handler hardcodes false — safe for the civilian World-A path. The
 * authoritative DMDC verification port (ADR-0046) and the all-in MAPR offer
 * gate live on the funded-application orchestration path, where a real pull and
 * a real coverage determination belong.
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
// Route = `/${DECIDE_API_VERSION}/${DECIDE_ROUTE}` (ADR-0041). The version
// segment is supplied by the bootstrap global prefix; see DECIDE_API_VERSION.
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
    // Live champion-challenger shadow runner (ADR-0047, lane B9). @Optional():
    // the service is only registered when OrchestrationModule.forRoot({
    // shadowRunner: true }) — default OFF in prod. When unbound this is
    // undefined and the fire-and-forget call site is skipped.
    @Optional()
    private readonly shadowRunner?: ShadowRunnerService,
  ) {}

  @Post(DECIDE_ROUTE)
  @HttpCode(200)
  async decide(
    @Body() body: unknown,
    @Req() httpRequest: { user?: SessionContext },
  ): Promise<DecideHttpResponse> {
    // ── 1. Parse ──────────────────────────────────────────────────────────
    const parsed = decideRequestSchema.safeParse(body);
    if (!parsed.success) {
      // ADR-0041 (GAP-2): RFC-7807 problem+json with a stable `code` and the
      // ADR-0014 `errors: [{ path, message, code }]` shape — NOT the ad-hoc
      // `{ message, fieldErrors }` body. PII-safe: only field paths + Zod
      // codes are echoed, never the submitted values.
      throw new ProblemError({
        type: 'about:blank',
        title: 'Unprocessable Entity',
        status: 422,
        code: DECIDE_PROBLEM_CODES.requestInvalid,
        detail: 'The decide request body failed validation.',
        errors: parsed.error.issues.map((issue) => ({
          path: issue.path.join('.'),
          message: issue.message,
          code: issue.code,
        })),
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
    // ADR-0041 (GAP-1): pass the RESERVED tenant scope. Today `merchantId` may
    // be null (single global catalog) and the source ignores scope, so the
    // rows + fingerprint are byte-identical. The seam is wired so a future
    // per-merchant catalog selects here without re-meaning any prior id.
    let products;
    try {
      const catalogSignal = AbortSignal.timeout(8_000); // 8s ceiling; catalog query should be << 100ms
      products = await this.catalog.listEnabled({
        signal: catalogSignal,
        scope: { merchantId },
      });
    } catch (err) {
      this.logger.error(
        { err, applicationId: request.applicationId },
        'catalog.listEnabled failed',
      );
      // ADR-0041 (GAP-2): retryable 503 problem+json with a stable code.
      throw new ProblemError({
        type: 'about:blank',
        title: 'Service Unavailable',
        status: 503,
        code: DECIDE_PROBLEM_CODES.catalogUnavailable,
        detail: 'The lender catalog is temporarily unavailable. Retry shortly.',
      });
    }

    // ── 3. Run engine ─────────────────────────────────────────────────────
    // mlaCovered: hardcoded false on the catalog-only World-A fork (ADR-0031
    // forbids live bureau/DMDC calls here). The DMDC verification port and the
    // all-in MAPR offer gate (ADR-0046) run on the funded orchestration path.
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
        // ADR-0041 (GAP-2): opaque 500 problem+json with a stable code; the
        // full cause is logged above, never echoed to the caller (PII-safe).
        throw new ProblemError({
          type: 'about:blank',
          title: 'Internal Server Error',
          status: 500,
          code: DECIDE_PROBLEM_CODES.persistFailed,
          detail: 'The decision could not be recorded. No decision was returned.',
        });
      }
      throw err;
    }

    // ── 5. Build wire response ────────────────────────────────────────────
    // Serialise money to string-of-integer cents at the boundary (ADR-0044):
    // the engine holds `estimatedMaxCents` as `number`; the wire is string.
    const response: DecideHttpResponse = {
      decisionId: persisted.decisionId,
      idempotencyKey: persisted.idempotencyKey,
      disposition: persisted.disposition,
      replayed: persisted.replayed,
      rankedLenders: persisted.response.rankedLenders.map(toWireRankedLender),
    };

    // ── 6. Live champion-challenger shadow run (ADR-0047, lane B9) ─────────
    // FIRE-AND-FORGET, AFTER the response is built and BEFORE we return. We do
    // NOT await it: a slow or throwing challenger can never delay or alter the
    // served response, which is returned on the synchronous path below before
    // this promise settles. The runner is throw-free by contract, but we also
    // attach a .catch() as a last line of defence against an unhandled rejection
    // (the runner only runs when the module flag bound it + a challenger is
    // registered; otherwise this whole block is skipped or an immediate no-op).
    // We reuse the champion's prequal (`request`) + already-loaded `products`;
    // championConfig is ENGINE_CONFIG_V1 — the exact config the served decision
    // ran under (step 3 passes no explicit config → runDecision's default).
    // Skipped entirely on a replayed decision: a replay re-serves a prior
    // decision and does not re-run the engine, so there is no fresh champion run
    // to shadow.
    if (this.shadowRunner && !persisted.replayed) {
      void this.shadowRunner
        .run({
          decisionId: persisted.decisionId,
          merchantId,
          prequal: request,
          products,
          championConfig: ENGINE_CONFIG_V1,
          mlaCovered,
        })
        .catch(() => {
          /* unreachable: run() is throw-free; belt-and-braces for the void path */
        });
    }

    return response;
  }
}

/** HTTP response shape for POST /v1/decide. Money is string cents (ADR-0044). */
export interface DecideHttpResponse {
  decisionId: string;
  idempotencyKey: string;
  disposition: DecisionDisposition;
  /** True when the response was replayed from a prior identical request. */
  replayed: boolean;
  rankedLenders: RankedLenderWire[];
}
