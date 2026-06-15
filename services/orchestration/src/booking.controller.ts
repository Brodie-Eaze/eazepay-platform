import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  HttpCode,
  Logger,
  NotFoundException,
  Post,
  UnprocessableEntityException,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth } from '@nestjs/swagger';
import { z } from 'zod';
import { JwtAuthGuard } from '@eazepay/service-auth';
import type { OrchestrationService } from './orchestration.service.js';
import type { BookingOutcome } from './orchestration.service.js';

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

  constructor(private readonly orchestration: OrchestrationService) {}

  @Post('offers/select')
  @HttpCode(200)
  async select(@Body() body: unknown): Promise<SelectOfferHttpResponse> {
    const parsed = selectOfferSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException({
        message: 'Invalid offer-selection request',
        errors: parsed.error.flatten().fieldErrors,
      });
    }
    const { applicationId, offerId, consumerAuthorization } = parsed.data;

    const outcome = await this.orchestration.bookSelectedOffer({
      applicationId,
      offerId,
      consumerAuthorization,
    });

    return this.toHttp(outcome);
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
