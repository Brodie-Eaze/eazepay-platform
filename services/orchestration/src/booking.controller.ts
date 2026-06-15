import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Headers,
  HttpCode,
  Inject,
  Logger,
  NotFoundException,
  Post,
  Req,
  UnprocessableEntityException,
  UseGuards,
} from '@nestjs/common';
import type { Request } from 'express';
import { ApiBearerAuth } from '@nestjs/swagger';
import { z } from 'zod';
import type { PrismaClient } from '@prisma/client';
import { JwtAuthGuard } from '@eazepay/service-auth';
import type { SessionContext } from '@eazepay/service-auth';
import type { OrchestrationService } from './orchestration.service.js';
import type { BookingOutcome } from './orchestration.service.js';
import { PRISMA } from './internal/tokens.js';

// Production: replace module-level Map with Redis (BullMQ Redis connection is available at REDIS_URL)
const idempotencyStore = new Map<string, { result: unknown; expiresAt: number }>();

/**
 * POST /offers/select — the offer-selection → hard-pull → booking endpoint
 * (ADR-0034). The consumer/portal calls this when the consumer affirmatively
 * SELECTS one presented offer and authorizes a HARD credit pull with the
 * chosen lender. The hard inquiry fires only after `consumerAuthorization` is
 * true — never on prequal.
 *
 * Auth: the booking flow fires a consumer-facing hard credit pull, so it MUST
 * NOT be reachable unauthenticated. `JwtAuthGuard` is the platform's standard
 * bearer-token guard, also registered globally via APP_GUARD; we apply it
 * explicitly here too (defense in depth), matching DecideController.
 *
 * PII posture: neither the request nor the response carries raw PII — only
 * ids, a boolean authorization flag, the booking outcome, the lender's opaque
 * booking reference, and (on a hard-pull decline) the Reg B reason CODES.
 */
const selectOfferSchema = z
  .object({
    applicationId: z.string().uuid(),
    offerId: z.string().uuid(),
    // Explicit per-lender HARD-PULL authorization. Must be literally true —
    // the hard inquiry never fires without it.
    consumerAuthorization: z.boolean(),
  })
  .strict();

@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller()
export class BookingController {
  private readonly logger = new Logger(BookingController.name);

  constructor(
    private readonly orchestration: OrchestrationService,
    @Inject(PRISMA) private readonly prisma: PrismaClient,
  ) {}

  @Post('offers/select')
  @HttpCode(200)
  async select(
    @Body() body: unknown,
    @Req() request: Request & { user?: SessionContext },
    @Headers('idempotency-key') idemKey: string | undefined,
  ): Promise<SelectOfferHttpResponse> {
    const parsed = selectOfferSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException({
        message: 'Invalid offer-selection request',
        errors: parsed.error.flatten().fieldErrors,
      });
    }
    const dto = parsed.data;

    // ── C7: Idempotency-Key early-return ─────────────────────────────────────
    if (idemKey) {
      const cached = idempotencyStore.get(idemKey);
      if (cached && cached.expiresAt > Date.now()) {
        return cached.result as SelectOfferHttpResponse;
      }
    } else {
      this.logger.warn(
        { applicationId: dto.applicationId },
        'POST /v1/offers/select called without Idempotency-Key header',
      );
    }

    // ── C6: IDOR ownership check ──────────────────────────────────────────────
    // Never trust applicationId from the body alone — verify it belongs to the
    // authenticated user before allowing the hard-pull booking to proceed.
    const app = await this.prisma.application.findUnique({
      where: { id: dto.applicationId },
      select: { userId: true, merchantId: true, status: true },
    });
    // Return 404 for both "not found" and "found but not yours" — no existence leak.
    if (!app) {
      throw new NotFoundException({ code: 'not_found', message: 'Application not found' });
    }
    const authenticatedUserId = request.user?.userId;
    if (!authenticatedUserId || app.userId !== authenticatedUserId) {
      throw new NotFoundException({ code: 'not_found', message: 'Application not found' });
    }

    const outcome = await this.orchestration.bookSelectedOffer({
      applicationId: dto.applicationId,
      offerId: dto.offerId,
      consumerAuthorization: dto.consumerAuthorization,
    });

    const result = this.toHttp(outcome);

    // ── C7: Store result for replay on duplicate keys ─────────────────────────
    if (idemKey) {
      idempotencyStore.set(idemKey, { result, expiresAt: Date.now() + 86_400_000 });
    }

    return result;
  }

  /**
   * Map the de-identified BookingOutcome to an HTTP response. Booked + declined
   * are 200 terminal results the portal renders; retryable errors are 200 with
   * a retryable flag so the consumer can pick another offer; the input/state
   * problems map to the appropriate 4xx.
   */
  private toHttp(outcome: BookingOutcome): SelectOfferHttpResponse {
    switch (outcome.outcome) {
      case 'booked':
        return { status: 'booked', lenderReference: outcome.lenderReference };
      case 'declined_on_hard_pull':
        // A hard-pull credit denial — the AAN is dispatched server-side. The
        // consumer-facing result is a decline with the Reg B reason codes.
        return { status: 'declined', reasonCodes: outcome.reasonCodes };
      case 'error':
        // Operational failure (timeout / lender error / unsupported). NOT an
        // adverse action — the application is back at offers_presented.
        return { status: 'error', retryable: outcome.retryable, reason: outcome.reason };
      case 'authorization_required':
        throw new BadRequestException({ message: 'consumer_authorization_required' });
      case 'offer_invalid':
        throw new UnprocessableEntityException({ message: outcome.reason });
      case 'invalid_state':
        throw new ConflictException({
          message: 'application_not_in_offers_presented',
          status: outcome.status,
        });
      case 'in_flight':
        // A concurrent booking already moved this application into 'booking'.
        throw new ConflictException({ message: 'booking_already_in_flight' });
      case 'not_found':
        throw new NotFoundException({ message: 'application_not_found' });
    }
  }
}

/** HTTP response shape for POST /offers/select. */
export type SelectOfferHttpResponse =
  | { status: 'booked'; lenderReference: string }
  | { status: 'declined'; reasonCodes: string[] }
  | { status: 'error'; retryable: boolean; reason: string };
