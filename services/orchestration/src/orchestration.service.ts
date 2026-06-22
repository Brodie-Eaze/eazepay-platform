import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import type { PrismaClient } from '@prisma/client';
import { type Prisma } from '@prisma/client';
import type { LenderRegistry } from '@eazepay/service-lender';
import type {
  LenderAdapter,
  LenderBookingContext,
  LenderBookingResult,
  LenderEvaluationContext,
  LenderQuoteResult,
} from '@eazepay/service-lender';
import { resolveBook } from '@eazepay/service-lender';
import { NOTIFY_PORT, type NotifyPort } from '@eazepay/service-notification';
import type { RiskService } from '@eazepay/service-risk';
import type { ComplianceDocService, AanBureauDisclosure } from '@eazepay/service-compliance-doc';
import { WEBHOOK_PUBLISHER, type WebhookPublisher } from '@eazepay/service-webhook';
import { PRISMA } from './internal/tokens.js';
import type { DecisionService } from './decision/decision.service.js';
import { POLICY_VERSION, REASON_CODES } from './decision/policy.js';
import {
  aggregateDecision,
  persistDecision,
  runDecision,
  CATALOG_SOURCE_PORT,
  DECISION_REPOSITORY_PORT,
  BASIS_CIPHER_PORT,
  CREDIT_PULL_PORT,
  DECISION_METRICS_PORT,
  NOOP_DECISION_METRICS,
  type CanonicalPrequal,
  type ConsumerTier,
  type Brand,
  type CatalogSourcePort,
  type DecisionRepositoryPort,
  type BasisCipherPort,
  type CrsCreditPullAdapter,
  type CrsSoftPull,
  type DecisionMetricsPort,
  type DegradedPath,
  offerExceedsMlaMaprCap,
  maprChargesUnproven,
  DMDC_MLA_PORT,
  type DmdcMlaPort,
} from './decision/engine/index.js';
import { ENGINE_CONFIG_V1 } from './decision/engine/config.js';
import { translateAdapterCodesToRegB } from './decision/engine/reason-code-translator.js';

// L1 — USPS state/territory code guard.
// A non-null but invalid state (e.g. 'US', 'XX') passes the null check but
// causes every lender's state_not_permitted knockout to fire, producing a
// false GEOGRAPHY adverse action (ECOA §1002.9(b)(2)). Guard both here and
// at the guard-point below in evaluate().
const USPS_STATE_CODES = new Set([
  'AL',
  'AK',
  'AZ',
  'AR',
  'CA',
  'CO',
  'CT',
  'DE',
  'FL',
  'GA',
  'HI',
  'ID',
  'IL',
  'IN',
  'IA',
  'KS',
  'KY',
  'LA',
  'ME',
  'MD',
  'MA',
  'MI',
  'MN',
  'MS',
  'MO',
  'MT',
  'NE',
  'NV',
  'NH',
  'NJ',
  'NM',
  'NY',
  'NC',
  'ND',
  'OH',
  'OK',
  'OR',
  'PA',
  'RI',
  'SC',
  'SD',
  'TN',
  'TX',
  'UT',
  'VT',
  'VA',
  'WA',
  'WV',
  'WI',
  'WY',
  'DC',
  'AS',
  'GU',
  'MP',
  'PR',
  'VI',
]);

const QUOTE_TIMEOUT_MS = 5_000;
const MAX_OFFERS = 5;
// Hard timeout for the booking call — same discipline as quotes. A hard pull +
// book round-trip is heavier than a soft quote, so it gets a wider ceiling, but
// it is still bounded so a hung lender cannot wedge an application in 'booking'.
const BOOK_TIMEOUT_MS = 15_000;

/**
 * Orchestrator: turns a `submitted` Application into either offers
 * (`offers_presented`) or a decline (`declined`). Pure side-effect:
 *
 *  1. Decision (knockouts + affordability) → instant decline if fails.
 *  2. Resolve eligible lender products from registry filtered by
 *     category and resident state.
 *  3. Per-adapter eligibility check, then bounded-parallel quote() with
 *     5s hard timeout. Errors and timeouts are recorded as LenderRoute
 *     rows (not silently dropped).
 *  4. Persist Offers ranked by total cost to the consumer (lowest first).
 *  5. Transition Application + write audit row.
 *
 * Hybrid tier waterfall (parallel within tier, descend until enough
 * offers) is the next iteration — at MVP we run all eligible adapters
 * in parallel and rank by consumer cost. Internal-favouritism is
 * structurally impossible in this version.
 */
@Injectable()
export class OrchestrationService {
  private readonly logger = new Logger(OrchestrationService.name);

  constructor(
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    private readonly registry: LenderRegistry,
    private readonly decision: DecisionService,
    @Inject(CATALOG_SOURCE_PORT) private readonly catalog: CatalogSourcePort,
    @Inject(DECISION_REPOSITORY_PORT) private readonly repository: DecisionRepositoryPort,
    @Inject(BASIS_CIPHER_PORT) private readonly cipher: BasisCipherPort,
    @Optional() private readonly risk?: RiskService,
    @Optional() @Inject(NOTIFY_PORT) private readonly notify?: NotifyPort,
    @Optional() private readonly complianceDoc?: ComplianceDocService,
    @Optional() @Inject(WEBHOOK_PUBLISHER) private readonly webhooks?: WebhookPublisher,
    // CRS soft-pull credit port (ADR-0030). @Optional() so evaluate() runs
    // without it — when absent, unconfigured, or failing, the orchestrator
    // falls back to the riskScore-derived prequal byte-identically.
    @Optional() @Inject(CREDIT_PULL_PORT) private readonly creditPull?: CrsCreditPullAdapter,
    // DMDC MLA active-duty verification port (ADR-0046). @Optional() so
    // evaluate() runs without it — when absent, unconfigured, or failing, the
    // orchestrator falls back to the bureau mlaCovered flag (default false), so
    // MLA-covered lenders stay OFF by default and no civilian is over-blocked.
    // Binding a real DMDC adapter makes coverage authoritative with no call-site
    // change.
    @Optional() @Inject(DMDC_MLA_PORT) private readonly dmdcMla?: DmdcMlaPort,
    // Decision golden-signal metrics (ADR-0037). @Optional() + NOOP fallback so
    // every emit is best-effort and a process that binds no observability adapter
    // (pure tests, World B) emits nothing. NEVER changes a decision outcome.
    @Optional()
    @Inject(DECISION_METRICS_PORT)
    private readonly metrics: DecisionMetricsPort = NOOP_DECISION_METRICS,
  ) {}

  /**
   * Wrap every metrics emit so a telemetry bug can NEVER fail a decision
   * (ADR-0037). The adapter is contractually exception-safe, but this is the
   * belt-and-braces guard at the only call site that matters — the credit
   * decision hot path.
   */
  private emitMetric(fn: (m: DecisionMetricsPort) => void): void {
    try {
      fn(this.metrics);
    } catch (err) {
      this.logger.warn({ err }, 'decision metric emit failed (non-fatal)');
    }
  }

  private async fireWebhook(input: {
    eventType: string;
    eventId: string;
    subjectType: string;
    subjectId: string;
    merchantId: string | null;
    payload: Record<string, unknown>;
  }): Promise<void> {
    if (!this.webhooks || !input.merchantId) return;
    try {
      await this.webhooks.publish(input);
    } catch (err) {
      this.logger.error({ err, eventType: input.eventType }, 'webhook publish failed');
    }
  }

  /**
   * Generate the statutory Adverse Action Notice for a declined
   * application. FAIL-LOUD (ECOA-02): a missing §1002.9 notice is a
   * fair-lending violation, so a render failure must NEVER be a silent
   * log line. On failure we:
   *   1. retry once (transient: storage blip, DB contention),
   *   2. emit a critical, alert-tagged error log monitoring routes on,
   *   3. write a durable `compliance.adverse_action_notice.failed` audit
   *      row so the gap survives log rollover and surfaces in the
   *      compliance evidence pull / SOC2 export,
   * and still return (we do not crash the consumer-facing decline flow —
   * the application is already correctly `declined`; what failed is the
   * notice artifact, which the audit row now flags for remediation).
   */
  private async fireAdverseActionNotice(
    applicationId: string,
    // G1 / ADR-0035: when a numerical credit score drove the decline, the AAN
    // must carry the FCRA §615(a)(1)/§1100F score disclosure (bureau identity +
    // contact, the score, its range, and the §609(f) key factors). The
    // disclosure is a typed, de-identified projection built at decline time
    // from the live soft-pull — it is consumer credit data, so it rides ONLY on
    // this notice path and is NEVER logged. Absent (e.g. riskScore-fallback
    // decline, no score used), the notice renders without the score block.
    disclosure?: AanBureauDisclosure,
  ): Promise<void> {
    if (!this.complianceDoc) {
      // No compliance-doc service wired is itself a misconfiguration for a
      // regulated decline path — record it loudly rather than no-op.
      this.logger.error(
        {
          applicationId,
          alert: true,
          sev: 'critical',
          // ADR-0037: uniform `signal` discriminant the documented Datadog/Sentry
          // monitor keys off (`@alert:true @signal:aan_generation_failed`).
          signal: 'aan_generation_failed',
          control: 'ECOA-02',
        },
        'AAN NOT GENERATED: compliance-doc service not configured on a decline path',
      );
      await this.recordAdverseActionFailure(applicationId, 'compliance_doc_unconfigured');
      return;
    }

    const attempt = async (): Promise<void> => {
      await this.complianceDoc!.generateAdverseActionNoticeForApplication(
        applicationId,
        // PII-first: pass the §615(a)(1) disclosure ONLY when present; the
        // generate call resolves the CRA contact from its registry and renders
        // the score block mandatorily when scoreWasUsed is true.
        disclosure ? { disclosure } : undefined,
      );
    };

    try {
      await attempt();
      return;
    } catch (firstErr) {
      this.logger.warn(
        { err: firstErr, applicationId, control: 'ECOA-02' },
        'AAN generation failed on first attempt; retrying once',
      );
      try {
        await attempt();
        return;
      } catch (secondErr) {
        // Both attempts failed. This is a statutory-notice miss — escalate.
        this.logger.error(
          {
            err: secondErr,
            applicationId,
            alert: true,
            sev: 'critical',
            signal: 'aan_generation_failed',
            control: 'ECOA-02',
          },
          'AAN GENERATION FAILED after retry — statutory Reg B notice missing; manual remediation required',
        );
        await this.recordAdverseActionFailure(
          applicationId,
          secondErr instanceof Error ? secondErr.message : String(secondErr),
        );
      }
    }
  }

  /**
   * Durable, queryable record of a missing adverse-action notice. A log
   * line can roll off; an audit row cannot. Compliance pulls this action
   * to find declines that owe a notice. Best-effort — if even this write
   * fails we still have the critical error log.
   */
  private async recordAdverseActionFailure(applicationId: string, reason: string): Promise<void> {
    try {
      await this.prisma.auditOutbox.create({
        data: {
          actorType: 'system',
          actorId: null,
          action: 'compliance.adverse_action_notice.failed',
          targetType: 'Application',
          targetId: applicationId,
          after: { control: 'ECOA-02', reason, requiresManualRemediation: true },
        },
      });
    } catch (auditErr) {
      this.logger.error(
        {
          err: auditErr,
          applicationId,
          alert: true,
          sev: 'critical',
          signal: 'aan_generation_failed',
          control: 'ECOA-02',
        },
        'failed to write AAN-failure audit row',
      );
    }
  }

  // L4 — Typed notification discriminant for AAN routing.
  // Previously the AAN path was gated on a raw string comparison
  // (`templateKey === 'application.declined'`). A typo in any future caller
  // could silently suppress a statutory notice (FCRA §615(a) / Reg B) or fire
  // one incorrectly. The explicit `firesAan: true` field makes the AAN-firing
  // intent compiler-visible and grep-able — auditors can search for
  // `firesAan: true` to enumerate every AAN trigger in the codebase.
  private async fireNotify(input: {
    userId: string;
    templateKey: string;
    /** When true, this notification triggers the §615(a)/Reg B adverse-action
     *  notice pipeline. Must only be set on genuine credit-denial paths
     *  (completeAsDeclined / completeAsDeclinedAfterHardPull). Must NOT be set
     *  on NO_OFFER or operational-error paths. ECOA-02 / FCRA §615(a). */
    firesAan?: boolean;
    /** G1 / ADR-0035: the FCRA §615(a)(1) credit-score disclosure to thread into
     *  the AAN. Only set on score-driven credit-denial paths (a real soft-pull
     *  drove the decision). De-identified credit data — forwarded straight to
     *  the notice generator, never logged. Ignored unless firesAan is true. */
    aanDisclosure?: AanBureauDisclosure;
    payload?: Record<string, unknown>;
    subjectType?: string;
    subjectId?: string;
    /** Optional merchant scope; when present, an outbound webhook with
     *  the same event name is fanned out to subscribed endpoints. */
    merchantId?: string | null;
  }): Promise<void> {
    // L4: check the explicit firesAan flag rather than the template key string.
    // This is intentionally strict: firesAan must be explicitly true, not just
    // truthy, to prevent accidental broadening through refactors.
    if (input.firesAan === true && input.subjectType === 'Application' && input.subjectId) {
      await this.fireAdverseActionNotice(input.subjectId, input.aanDisclosure);
    }

    // Outbound merchant webhook (mirrors the consumer notification).
    if (input.subjectType === 'Application' && input.subjectId) {
      await this.fireWebhook({
        eventType: input.templateKey,
        eventId: `${input.templateKey}:${input.subjectId}`,
        subjectType: input.subjectType,
        subjectId: input.subjectId,
        merchantId: input.merchantId ?? null,
        payload: input.payload ?? {},
      });
    }

    if (!this.notify) return;
    try {
      await this.notify.notify(input);
    } catch (err) {
      this.logger.error({ err, templateKey: input.templateKey }, 'notify failed');
    }
  }

  async evaluate(
    applicationId: string,
    submitCtx: { ipAddress?: string; userAgent?: string; deviceFingerprint?: string } = {},
  ): Promise<void> {
    // ADR-0037: wall-clock for the decision_latency_ms histogram. Captured at
    // entry so the measured latency includes the credit pull + engine + the
    // durable write — the full end-to-end the SLO cares about. Purely
    // observational; never gates or alters the decision.
    const decisionStartedAt = Date.now();
    const app = await this.prisma.application.findUnique({
      where: { id: applicationId },
      include: { user: { include: { consumerProfile: true } } },
    });
    if (!app) {
      this.logger.warn(`evaluate: no application ${applicationId}`);
      return;
    }
    if (app.status !== 'submitted') {
      this.logger.warn(
        `evaluate: application ${applicationId} not in 'submitted' (status=${app.status}); skipping`,
      );
      return;
    }

    // P0-4: use status:'submitted' in the where clause so this transition
    // is atomic. A second concurrent evaluate() (queue re-delivery, BullMQ
    // retry) that races here sees no matching row and gets P2025 — we
    // catch that and exit cleanly rather than double-processing.
    try {
      await this.prisma.application.update({
        where: { id: app.id, status: 'submitted' },
        data: { status: 'underwriting' },
      });
    } catch (err) {
      if (isPrismaNotFound(err)) {
        this.logger.warn(
          { applicationId },
          'evaluate: lost status race to underwriting; skipping (already in flight)',
        );
        return;
      }
      throw err;
    }

    // Risk gate. Consultative: a `decline` recommendation short-circuits
    // here BEFORE any external lender call (saves bureau cost + lender
    // SLA budget on obvious-bad apps). `manual_review` and `accept`
    // proceed normally; the assessment is persisted either way and
    // surfaces in the admin queue.
    if (this.risk) {
      try {
        const assessment = await this.risk.assess({
          applicationId: app.id,
          userId: app.userId,
          email: app.user.email,
          phone: app.user.phoneE164,
          ipAddress: submitCtx.ipAddress,
          userAgent: submitCtx.userAgent,
          deviceFingerprint: submitCtx.deviceFingerprint,
        });
        if (assessment.recommendation === 'decline') {
          this.logger.warn(
            { applicationId: app.id, score: assessment.score, reasonCodes: assessment.reasonCodes },
            'risk gate declined application pre-lender',
          );
          await this.completeAsDeclined(app.id, app.userId, assessment.reasonCodes);
          await this.fireNotify({
            userId: app.userId,
            templateKey: 'application.declined',
            firesAan: true, // L4: risk-gate decline is a credit denial — AAN required (FCRA §615(a))
            payload: { reasonCodes: assessment.reasonCodes },
            subjectType: 'Application',
            subjectId: app.id,
            merchantId: app.merchantId,
          });
          return;
        }
      } catch (err) {
        // Risk degraded — log and proceed. Better to over-route to lenders
        // than to fail-closed when our own signal layer is down.
        this.logger.error({ err, applicationId: app.id }, 'risk.assess failed; proceeding');
      }
    }

    // ── Decision engine (World A catalog-only prequal, ADR-0027) ─────────
    // Build a CanonicalPrequal from the application. Credit signals
    // (tier/ficoBand/dti/openTradelines) default to thin-file until the
    // HighSale CreditPullPort ships (item #12, DECISION-ENGINE-GAP-AUDIT).
    // annualIncomeCents uses the same assumed-income placeholder as the
    // legacy DecisionService (V1 interim — $72k/yr) so affordabilityAssessable
    // returns true and the engine produces OFFERS when lenders are eligible.
    // P0-3: guard against null residentState BEFORE calling the engine.
    // Injecting a synthetic state ('US') causes every lender's
    // state_not_permitted knockout to fire → false GEOGRAPHY adverse action
    // (ECOA §1002.9(b)(2)). The real reason is an incomplete profile, not
    // geography. We exit as NO_OFFER (no AAN, no credit denial) and the
    // consumer must complete their profile before resubmitting.
    const residentState = app.user.consumerProfile?.residentState ?? null;
    if (!residentState) {
      this.logger.warn(
        { applicationId: app.id },
        'evaluate: residentState missing — completing as no_offer (not a credit denial)',
      );
      await this.completeAsNoOffer(app.id, app.userId, ['profile_incomplete']);
      await this.fireNotify({
        userId: app.userId,
        templateKey: 'application.no_offer',
        payload: { reasonCodes: ['profile_incomplete'] },
        subjectType: 'Application',
        subjectId: app.id,
        merchantId: app.merchantId,
      });
      return;
    }

    // L1 — USPS state-code guard (ECOA §1002.9(b)(2) false-GEOGRAPHY prevention).
    // A synthetic or malformed state such as 'US' or 'XX' passes the null check
    // above but is not a real jurisdiction. Every lender's state_not_permitted
    // knockout fires against it, generating a GEOGRAPHY adverse action whose
    // stated reason is factually wrong — the real cause is an incomplete/invalid
    // profile, not geography. Treat as NO_OFFER (no credit denial, no AAN) and
    // require the consumer to correct their profile before resubmitting.
    if (!USPS_STATE_CODES.has(residentState.toUpperCase())) {
      this.logger.warn(
        { applicationId: app.id, residentState },
        'evaluate: non-USPS state code — treating as incomplete (not a credit denial)',
      );
      await this.completeAsNoOffer(app.id, app.userId, ['residentState_invalid']);
      await this.fireNotify({
        userId: app.userId,
        templateKey: 'application.no_offer',
        payload: { reasonCodes: ['residentState_invalid'] },
        subjectType: 'Application',
        subjectId: app.id,
        merchantId: app.merchantId,
      });
      return;
    }

    // ── CRS soft-pull (FCRA §604(a)(3)(A) pre-qualification) ─────────────
    // Attempt a real bureau pull through the @Optional() CreditPullPort. The
    // pull is a SOFT inquiry: no score impact, NO consumer notification. The
    // PII needed to identify the subject is resolved behind the vault seam
    // inside the adapter — never decrypted here. attemptPull() is throw-free:
    // a 'not_configured' (no env / no provider) or 'error' (network / non-2xx
    // / timeout) outcome leaves `softPull` null and the engine reads the
    // EXISTING riskScore-derived signals, byte-identical to today.
    const softPull = await this.tryCreditPull(app.id, app.userId);
    const creditPullPath: DegradedPath = softPull !== null ? 'crs-softpull' : 'riskscore-fallback';
    // ADR-0037: a real soft-pull drove the decision → no fallback. The
    // `unconfigured` / `error` fallback reasons are emitted inside tryCreditPull
    // where the distinction is known; this records the no-fallback case so the
    // counter's three buckets sum to total decisions.
    if (softPull !== null) {
      this.emitMetric((m) => m.recordCreditPullFallback({ reason: 'none' }));
    }

    // G1 / ADR-0035: the FCRA §615(a)(1) score disclosure for any AAN this run
    // may fire. Built once from the live soft-pull (undefined when no real pull
    // drove the decision). De-identified credit data — passed ONLY into the AAN
    // path via fireNotify(aanDisclosure); never logged or persisted to the spine.
    const aanDisclosure = this.toAanDisclosure(softPull);

    const ASSUMED_ANNUAL_INCOME_CENTS = 7_200_000; // $6k/mo × 12 — MVP placeholder
    // MLA coverage resolution (ADR-0046). The DMDC MLA active-duty database is
    // the DoD-authoritative source (32 CFR 232.5(b) safe harbor); the bureau
    // mlaCovered flag is only a heuristic. Order: an authoritative DMDC
    // covered/not_covered determination WINS; absent it (unwired / unconfigured
    // / error — the only outcome today, since no DMDC creds exist) fall back to
    // the bureau flag, which absent a real pull is false. So with no DMDC and no
    // pull the value is false byte-identically: MLA-covered lenders stay OFF by
    // default and the 36% cap never over-blocks a civilian (ADR-0030).
    const dmdc = await this.tryDmdcVerify(app.id, app.userId);
    const mlaCovered =
      dmdc === 'covered' ? true : dmdc === 'not_covered' ? false : (softPull?.mlaCovered ?? false);
    const prequal: CanonicalPrequal = {
      // On a real pull, derive tier from the bureau FICO; otherwise fall back
      // to the riskScore-derived tier (unchanged behaviour).
      tier:
        softPull !== null ? this.toEngineTierFromPull(softPull) : this.toEngineTier(app.riskScore),
      ficoBand: softPull?.fico ?? null,
      dti: softPull?.dti ?? null,
      openTradelines: softPull?.openTradelines ?? null,
      annualIncomeCents: ASSUMED_ANNUAL_INCOME_CENTS,
      amountCents: Number(app.requestedAmountCents),
      state: residentState.toUpperCase(),
      brand: this.toEngineBrand(app.category, app.channel),
    };

    const catalogSignal = AbortSignal.timeout(8_000);
    const products = await this.catalog.listEnabled({ signal: catalogSignal });
    const runResult = runDecision(prequal, products, { mlaCovered });
    const aggregated = aggregateDecision(prequal, runResult);

    // P0-2: Persist the §615(a) compliance record BEFORE any routing or
    // decline. Failure is NOT swallowed — we write a durable audit row then
    // rethrow so BullMQ retries and the application stays in 'underwriting'
    // until the record lands. Silently continuing would leave us with a
    // consumer-visible decline and no compliance record (FCRA §615(a) +
    // SOC 2 CC7.2 violation). The `onCaptureError` callback fires for
    // fair-lending guard violations inside persistDecision — those are
    // errors (alert: true), not warnings, because they require human review.
    const engineRequest = { ...prequal, applicationId: app.id };
    try {
      await persistDecision(
        {
          request: engineRequest,
          runResult,
          aggregated,
          merchantId: app.merchantId,
          // Must match the mlaCovered passed to runDecision so the decision
          // replays byte-identically (ADR-0030/0033).
          mlaCovered,
          highsaleSnapshotId: null,
        },
        {
          repository: this.repository,
          cipher: this.cipher,
          now: () => new Date(),
          newId: () => randomUUID(),
          // ADR-0037: count a successful encrypted dead-letter write as the
          // `dlq_writes_total{outcome:"written"}` golden signal. Fires only when
          // the best-effort DLQ insert landed; no PII.
          onDeadLetter: () => this.emitMetric((m) => m.recordDlqWrite({ outcome: 'written' })),
          onCaptureError: (err, ctx) => {
            // ADR-0037: a fair-lending guard violation in best-effort capture is
            // a critical, alert-tagged signal — count it AND emit the structured
            // alert the documented Datadog monitor keys off (no PII in either).
            this.emitMetric((m) => m.recordFailure({ stage: 'capture' }));
            this.logger.error(
              {
                alert: true,
                sev: 'critical',
                signal: 'fair_lending_capture',
                control: 'ECOA-04',
                err,
                ...ctx,
              },
              'engine event capture failed — fair-lending guard violation requires review',
            );
          },
        },
      );
    } catch (err) {
      // ADR-0037: a durable-write failure is the decision-availability error
      // signal (it rethrows for BullMQ retry + dead-letters via persistDecision).
      this.emitMetric((m) => m.recordFailure({ stage: 'persist' }));
      // Write a durable audit row so evidence survives log rollover even
      // though we are about to rethrow. The application remains in
      // 'underwriting' — BullMQ will retry the job.
      await this.prisma.auditOutbox.create({
        data: {
          actorType: 'system',
          actorId: null,
          action: 'compliance.decision_record.failed',
          targetType: 'Application',
          targetId: app.id,
          after: {
            userId: app.userId,
            error: err instanceof Error ? err.message : String(err),
          },
        },
      });
      this.logger.error(
        { err, applicationId: app.id },
        'persistDecision failed — wrote compliance.decision_record.failed audit row; rethrowing for BullMQ retry',
      );
      throw err;
    }

    // ADR-0037: the decision is now DURABLE — every disposition flows through
    // this single seam after a successful persist. Emit the golden signals:
    // `decisions_total{disposition,degraded_path}` (traffic) and
    // `decision_latency_ms{disposition}` (latency). Bounded enum labels only —
    // `aggregated.disposition` is the closed DecisionDisposition union and
    // `creditPullPath` is the closed degraded-path enum; NO id / FICO / PII.
    // Best-effort + outcome-neutral: this runs AFTER the decision is committed.
    this.emitMetric((m) => {
      m.recordDecision({ disposition: aggregated.disposition, degradedPath: creditPullPath });
      m.recordLatency(Date.now() - decisionStartedAt, { disposition: aggregated.disposition });
    });

    // Record which credit-data path produced this decision for replay +
    // governance: 'crs-softpull' (real bureau signals) vs
    // 'riskscore-fallback' (CRS unconfigured / failed → existing path). The
    // `after` payload is de-identified (path + MLA flag + permissible
    // purpose only — NEVER the FICO/DTI/PII). Best-effort: a write failure
    // here must not derail an already-persisted decision.
    try {
      await this.prisma.auditOutbox.create({
        data: {
          actorType: 'system',
          actorId: null,
          action: 'decision.credit_pull_path',
          targetType: 'Application',
          targetId: app.id,
          after: {
            creditPullPath,
            provider: softPull !== null ? 'crs' : null,
            mlaCovered,
            permissiblePurpose: softPull?.permissiblePurpose ?? null,
            policyVersion: POLICY_VERSION,
          },
        },
      });
    } catch (auditErr) {
      this.logger.error(
        { err: auditErr, applicationId: app.id, creditPullPath },
        'failed to write decision.credit_pull_path audit row (non-fatal)',
      );
    }

    // Engine knocked out the entire catalog → decline.
    if (aggregated.disposition === 'ADVERSE_ACTION') {
      const reasonCodes =
        aggregated.reasonCodes.length > 0
          ? (aggregated.reasonCodes as string[])
          : [REASON_CODES.noEligibleLender];
      await this.completeAsDeclined(app.id, app.userId, reasonCodes);
      await this.fireNotify({
        userId: app.userId,
        templateKey: 'application.declined',
        firesAan: true, // L4: engine knockout is a credit denial — AAN required (FCRA §615(a))
        // G1/ADR-0035: §615(a)(1) score disclosure when a real bureau score
        // drove this knockout (undefined on the riskScore-fallback path).
        aanDisclosure,
        payload: { reasonCodes },
        subjectType: 'Application',
        subjectId: app.id,
        merchantId: app.merchantId,
      });
      return;
    }

    // P0-1: NO_OFFER is a marketplace routing fact (brand/MLA suppressed),
    // NOT a creditworthiness denial. It must NEVER trigger an adverse action
    // notice (Reg B §1002.9). Use completeAsNoOffer() + 'application.no_offer'
    // template so fireNotify() does not route to fireAdverseActionNotice().
    if (aggregated.disposition === 'NO_OFFER') {
      await this.completeAsNoOffer(app.id, app.userId, [REASON_CODES.noEligibleLender]);
      await this.fireNotify({
        userId: app.userId,
        templateKey: 'application.no_offer',
        payload: { reasonCodes: [REASON_CODES.noEligibleLender] },
        subjectType: 'Application',
        subjectId: app.id,
        merchantId: app.merchantId,
      });
      return;
    }

    // Build the propensity-ordered include set from the engine's ranked list.
    // OFFERS and INCOMPLETE both proceed to live lender quotes — INCOMPLETE
    // means no income signal, not a program knockout, so we still call the
    // adapters (their own underwriting applies full affordability logic).
    // Engine's IncludedLender carries lenderId (the lender entity),
    // not lenderProductId (the product row). Registry candidates have both.
    // Match on lenderId — that's the correct join key here.
    const engineRankedLenderIds =
      aggregated.disposition === 'OFFERS' ? aggregated.offers.map((r) => r.lenderId) : null; // INCOMPLETE — no engine order, fall back to registry order

    const allCandidates = await this.registry.listEnabled(
      app.category,
      app.user.consumerProfile?.residentState ?? null,
    );

    // P0-1: No lenders in the registry for this category/state is also a
    // marketplace routing fact — not a creditworthiness denial. Same treatment
    // as NO_OFFER disposition above: completeAsNoOffer + 'application.no_offer'
    // template. Do NOT fire an adverse action notice here.
    if (allCandidates.length === 0) {
      await this.completeAsNoOffer(app.id, app.userId, [REASON_CODES.noEligibleLender]);
      await this.fireNotify({
        userId: app.userId,
        templateKey: 'application.no_offer',
        payload: { reasonCodes: [REASON_CODES.noEligibleLender] },
        subjectType: 'Application',
        subjectId: app.id,
        merchantId: app.merchantId,
      });
      return;
    }

    // Filter registry to engine-included lenders (engine already knocked
    // out geography + tier + amount mismatches). Sort by propensity rank so
    // the highest-approval-probability lender is called first.
    const candidates =
      engineRankedLenderIds !== null
        ? allCandidates
            .filter((c) => engineRankedLenderIds.includes(c.lenderId))
            .sort(
              (a, b) =>
                engineRankedLenderIds.indexOf(a.lenderId) -
                engineRankedLenderIds.indexOf(b.lenderId),
            )
        : allCandidates;

    const ctx: LenderEvaluationContext = {
      applicationId: app.id,
      userId: app.userId,
      category: app.category,
      requestedAmountCents: app.requestedAmountCents,
      termMonths: app.termMonths,
      residentState: app.user.consumerProfile?.residentState ?? null,
      affordabilityPasses: true,
      riskScore: app.riskScore,
    };

    type LenderResult = {
      candidate: (typeof candidates)[number];
      result: LenderQuoteResult | { outcome: 'timeout'; reasonCodes: string[] };
      latencyMs: number;
      order: number;
    };

    // ── Tier-gated waterfall descent ────────────────────────────────────────
    // Pull order: internal → prime → near_prime → bnpl → subprime.
    // Within each tier candidates are already propensity-sorted (highest first).
    // After each tier, if approvedCount >= gate (and gate > 0), descent stops.
    // gate=0 means "always run this tier completely — never stop early".
    // Display/consumer order is produced by persistResults() (lowest cost first)
    // and is unaffected by pull order.
    const TIER_ORDER = ['internal', 'prime', 'near_prime', 'bnpl', 'subprime'] as const;
    type LenderTier = (typeof TIER_ORDER)[number];

    const allResults: LenderResult[] = [];
    let approvedCount = 0;
    let globalOrder = 0;
    const tiersExecuted: string[] = [];
    const tiersSkipped: string[] = [];

    for (const tier of TIER_ORDER) {
      const tierCandidates = candidates.filter((c) => c.tier === tier);
      if (tierCandidates.length === 0) {
        tiersSkipped.push(tier);
        continue;
      }

      tiersExecuted.push(tier);

      const tierSettled = await Promise.allSettled(
        tierCandidates.map(async (cand) => {
          const order = globalOrder++;
          const start = Date.now();
          try {
            const result = await this.callWithTimeout(cand.adapter, ctx, QUOTE_TIMEOUT_MS);
            return { candidate: cand, result, latencyMs: Date.now() - start, order };
          } catch (err) {
            this.logger.error(
              { err, lender: cand.adapter.adapterKey },
              'lender adapter threw during quote()',
            );
            return {
              candidate: cand,
              result: {
                outcome: 'error',
                reasonCodes: ['adapter_exception'],
              } as LenderQuoteResult,
              latencyMs: Date.now() - start,
              order,
            };
          }
        }),
      );

      for (const settled of tierSettled) {
        if (settled.status === 'fulfilled') {
          allResults.push(settled.value);
          if (settled.value.result.outcome === 'approved') {
            approvedCount++;
          }
        } else {
          // Promise.allSettled rejection — the inner try/catch above handles
          // adapter errors so this branch only fires for truly unexpected
          // throws (e.g. OOM). Record as error so the audit row lands.
          this.logger.error(
            { reason: settled.reason, tier },
            'waterfall: unexpected settled rejection in tier',
          );
          // We cannot reconstruct the candidate here; the inner catch already
          // covers adapter-level errors. Skip to avoid a corrupt LenderResult.
        }
      }

      const gate = ENGINE_CONFIG_V1.waterfallGates[tier as LenderTier];
      if (gate > 0 && approvedCount >= gate) {
        // Gate met — mark remaining tiers as skipped and stop descending.
        const remainingTiers = TIER_ORDER.slice(TIER_ORDER.indexOf(tier) + 1);
        tiersSkipped.push(...remainingTiers);
        break;
      }
      // gate === 0: always run completely, continue to next tier.
    }

    this.logger.debug(
      {
        applicationId: app.id,
        tiersExecuted,
        tiersSkipped,
        totalLenders: allResults.length,
        approvedCount,
      },
      'waterfall descent complete',
    );

    const results = allResults;

    // R3: pass mlaCovered so persistResults can filter out MAPR-exceeding offers
    // before they are written to the DB. mlaCovered is false when no real bureau
    // pull was performed (the 36% cap must never over-block a civilian at prequal
    // — ADR-0030).
    const persistOutcome = await this.persistResults(app.id, app.userId, results, { mlaCovered });

    // Fire notifications post-commit; failures are logged but not raised.
    if (persistOutcome.outcome === 'offers_presented') {
      await this.fireNotify({
        userId: app.userId,
        templateKey: 'application.offers_presented',
        payload: { offerCount: persistOutcome.offerCount },
        subjectType: 'Application',
        subjectId: app.id,
        merchantId: app.merchantId,
      });
    } else if (persistOutcome.outcome === 'no_offer_mla') {
      // R3 — 10 U.S.C. §987: all offers exceeded the 36% MAPR cap for this
      // MLA-covered borrower. This is a marketplace/regulatory routing fact, NOT
      // a creditworthiness denial — do not fire an AAN (no firesAan, no
      // 'application.declined' template). completeAsNoOffer writes the DB record.
      await this.completeAsNoOffer(app.id, app.userId, ['mla_mapr_cap_exceeded']);
      await this.fireNotify({
        userId: app.userId,
        templateKey: 'application.no_offer',
        payload: { reasonCodes: ['mla_mapr_cap_exceeded'] },
        subjectType: 'Application',
        subjectId: app.id,
        merchantId: app.merchantId,
      });
    } else {
      await this.fireNotify({
        userId: app.userId,
        templateKey: 'application.declined',
        firesAan: true, // L4: all-lender waterfall decline is a credit denial — AAN required (FCRA §615(a))
        // G1/ADR-0035: §615(a)(1) score disclosure when a real bureau score
        // drove the decision (undefined on the riskScore-fallback path).
        aanDisclosure,
        payload: { reasonCodes: persistOutcome.reasonCodes },
        subjectType: 'Application',
        subjectId: app.id,
        merchantId: app.merchantId,
      });
    }
  }

  private async callWithTimeout(
    adapter: {
      quote: LenderEvaluationContext extends never
        ? never
        : import('@eazepay/service-lender').LenderAdapter['quote'];
    },
    ctx: LenderEvaluationContext,
    timeoutMs: number,
  ): Promise<LenderQuoteResult | { outcome: 'timeout'; reasonCodes: string[] }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const result = await Promise.race([
        adapter.quote(ctx, { signal: controller.signal }),
        new Promise<{ outcome: 'timeout'; reasonCodes: string[] }>((resolve) => {
          controller.signal.addEventListener('abort', () =>
            resolve({ outcome: 'timeout', reasonCodes: ['adapter_timeout'] }),
          );
        }),
      ]);
      return result;
    } finally {
      clearTimeout(timer);
    }
  }

  private async persistResults(
    applicationId: string,
    userId: string,
    results: Array<{
      candidate: {
        adapter: { adapterKey: string };
        lenderId: string;
        lenderProductId: string;
        lenderOfRecord: string;
      };
      result: LenderQuoteResult | { outcome: 'timeout'; reasonCodes: string[] };
      latencyMs: number;
      order: number;
    }>,
    options: { mlaCovered: boolean } = { mlaCovered: false },
  ): Promise<
    | { outcome: 'offers_presented'; offerCount: number }
    | { outcome: 'declined'; reasonCodes: string[] }
    | { outcome: 'no_offer_mla' }
  > {
    // R3 — 10 U.S.C. §987 + 32 CFR 232.4(c): MAPR cap 36% (3600 bps) for MLA-covered borrowers.
    // Filter approved quotes BEFORE persisting: offers above the cap must never
    // be presented to a covered borrower. This is the definitive gate; the
    // program-level Tier D pre-filter (maxBps: 3599) is structurally inert and
    // cannot be relied upon as the sole enforcement point.
    let approvals = results
      .filter(
        (r): r is typeof r & { result: Extract<LenderQuoteResult, { outcome: 'approved' }> } =>
          r.result.outcome === 'approved',
      )
      .sort(
        (a, b) =>
          Number(a.result.quote.totalRepayableCents) - Number(b.result.quote.totalRepayableCents),
      )
      .slice(0, MAX_OFFERS);

    if (options.mlaCovered) {
      // B8 / ADR-0046 — 10 U.S.C. §987 + 32 CFR 232.4(c): the 36% cap is tested
      // against the TRUE ALL-IN MAPR, not the interest APR. computeAllInMaprBps
      // folds the offer's covered charges (feesCents — finance charges, credit-
      // insurance/debt-cancellation premiums, ancillary + application/participation
      // fees) onto the interest aprBps, annualized over the financed amount and
      // term. A lender whose interest APR is under 36% but whose fees push the
      // all-in cost over 36% is now correctly excluded. The cap comes from the
      // pinned EngineConfig (3600 bps), not a magic literal. Fixed-point BigInt;
      // degenerate quotes fail closed (POSITIVE_INFINITY > cap).
      // HONESTY GUARD (ADR-0046 open-item, LAWYER-REQUIRED): the all-in MAPR fold
      // is INERT until adapters emit the 32 CFR 232.4(c) covered charges into
      // `feesCents`. Today they emit the origination fee or 0n, so for any offer
      // with feesCents<=0 `offerExceedsMlaMaprCap` reduces to the old interest-APR
      // filter — we CANNOT prove the all-in MAPR is at/under 36%. Rather than
      // silently present such an offer to a covered borrower (implying enforcement
      // we do not perform), exclude it: an unprovable offer is treated exactly like
      // a cap-exceeding offer. This can only ever be stricter, never looser, and it
      // forces the gap to surface (no_offer_mla) instead of passing green.
      approvals = approvals.filter(
        (a) =>
          !maprChargesUnproven(a.result.quote) &&
          !offerExceedsMlaMaprCap(a.result.quote, ENGINE_CONFIG_V1),
      );
      if (approvals.length === 0) {
        // All offers exceed the MLA MAPR cap. This is NOT an adverse action —
        // it is a marketplace/regulatory routing fact (the consumer cannot be
        // served by these products). Use completeAsNoOffer (no AAN) and signal
        // no_offer_mla so the caller skips the AAN fireNotify path.
        // NOTE: the caller (evaluate()) handles the DB write via completeAsNoOffer
        // directly; we return early here so the transaction below is skipped.
        return { outcome: 'no_offer_mla' as const };
      }
    }

    return this.prisma.$transaction(async (tx) => {
      // P2 — createMany: replace N individual lenderRoute.create() calls with a
      // single round-trip. Reduces lock-holding time proportional to lender count
      // (typically 3–8 adapters). skipDuplicates: false — a duplicate here is a
      // bug (double-processing) and should surface as a constraint error, not be
      // silently swallowed.
      await tx.lenderRoute.createMany({
        data: results.map((r) => ({
          applicationId,
          lenderId: r.candidate.lenderId,
          lenderProductId: r.candidate.lenderProductId,
          evaluationOrder: r.order,
          evaluationLatencyMs: r.latencyMs,
          outcome: mapOutcome(r.result.outcome),
          // R2 — Reg B §1002.9(b)(2): raw adapter codes are translated to
          // canonical Reg B codes before storage. Operational codes (timeout,
          // circuit_open, etc.) are suppressed. The route row carries translated
          // codes (for AAN source), not raw strings. Approved routes have no
          // reason codes.
          reasonCodes:
            r.result.outcome === 'approved'
              ? []
              : translateAdapterCodesToRegB('reasonCodes' in r.result ? r.result.reasonCodes : []),
        })),
      });

      if (approvals.length === 0) {
        // All lenders declined / errored / timed out → adverse action.
        // R2: aggregate Reg B codes across non-approved routes (already
        // translated above via translateAdapterCodesToRegB; re-translate the
        // raw codes here so the aggregate is also Reg B-clean). Limit to 4
        // principal reasons (Reg B §1002.9(b)(2) maximum).
        const rawAggregate = Array.from(
          new Set(
            results
              .filter((r) => r.result.outcome !== 'approved')
              .flatMap((r) => ('reasonCodes' in r.result ? r.result.reasonCodes : [])),
          ),
        );
        const regBCodes = translateAdapterCodesToRegB(rawAggregate).slice(0, 4);
        const declineCodes = regBCodes.length > 0 ? regBCodes : [REASON_CODES.noEligibleLender];

        await tx.application.update({
          where: { id: applicationId },
          data: {
            status: 'declined',
            decisionAt: new Date(),
            declineReasonCodes: declineCodes,
            policyVersion: POLICY_VERSION,
          },
        });
        await tx.auditOutbox.create({
          data: {
            actorType: 'system',
            actorId: null,
            action: 'application.declined',
            targetType: 'Application',
            targetId: applicationId,
            after: { reasonCodes: declineCodes, policyVersion: POLICY_VERSION },
          },
        });
        // R1 — FCRA §615(a): atomic AAN pending marker in the SAME transaction
        // as the status update. Mirrors the pattern in completeAsDeclined() for
        // the engine-knockout path. If the process crashes between this DB commit
        // and the fireNotify() call, the pending marker survives and a recovery
        // job can identify the missed notice — there is never a gap window where
        // the application is declined with no AAN evidence row.
        await tx.auditOutbox.create({
          data: {
            actorType: 'system',
            actorId: null,
            action: 'compliance.adverse_action_notice.pending',
            targetType: 'Application',
            targetId: applicationId,
            after: {
              reasonCodes: declineCodes,
              userId,
              retentionMonths: 25,
              policyVersion: POLICY_VERSION,
            },
          },
        });
        return { outcome: 'declined' as const, reasonCodes: declineCodes };
      }

      // P2 — createMany: replace N individual offer.create() calls with a single
      // round-trip. Rank is the 1-based position in the consumer-visible list
      // (lowest totalRepayableCents = rank 1).
      await tx.offer.createMany({
        data: approvals.map((a, idx) => ({
          applicationId,
          lenderProductId: a.candidate.lenderProductId,
          lenderOfRecord: a.result.quote.lenderOfRecord,
          amountCents: a.result.quote.amountCents,
          termMonths: a.result.quote.termMonths,
          aprBps: a.result.quote.aprBps,
          comparisonRateBps: a.result.quote.comparisonRateBps,
          feesCents: a.result.quote.feesCents,
          totalRepayableCents: a.result.quote.totalRepayableCents,
          rank: idx + 1,
          expiresAt: a.result.quote.expiresAt,
        })),
      });
      await tx.application.update({
        where: { id: applicationId },
        data: {
          status: 'offers_presented',
          decisionAt: new Date(),
          policyVersion: POLICY_VERSION,
        },
      });
      await tx.auditOutbox.create({
        data: {
          actorType: 'system',
          actorId: null,
          action: 'application.offers_presented',
          targetType: 'Application',
          targetId: applicationId,
          after: { offerCount: approvals.length, policyVersion: POLICY_VERSION },
        },
      });
      return { outcome: 'offers_presented' as const, offerCount: approvals.length };
    });
  }

  private toEngineBrand(category: string, channel: string): Brand {
    if (channel === 'consumer_direct') return 'direct';
    switch (category) {
      case 'medical':
        return 'medpay';
      case 'home_improvement':
        return 'tradepay';
      default:
        return 'direct';
    }
  }

  private toEngineTier(riskScore: number | null): 'A' | 'B' | 'C' | 'D' {
    if (riskScore === null || riskScore < 25) return 'D';
    if (riskScore < 50) return 'C';
    if (riskScore < 75) return 'B';
    return 'A';
  }

  /**
   * Attempt a CRS soft-pull through the @Optional() credit-pull port. ALWAYS
   * throw-free: returns the normalised bureau signals on a real pull, or null
   * when the port is unwired / unconfigured / failed. A null result is the
   * trigger for the byte-identical riskScore fallback in evaluate(). The
   * permissible purpose asserted is consumer-initiated (FCRA §604(a)(3)(A))
   * — the consumer initiated this financing application. Soft inquiry: NO
   * consumer notification is fired here.
   */
  private async tryCreditPull(applicationId: string, userId: string): Promise<CrsSoftPull | null> {
    if (!this.creditPull) {
      // ADR-0037: the port is entirely unwired → byte-identical riskScore
      // fallback. Emit the bounded `unconfigured` reason (no PII).
      this.emitMetric((m) => m.recordCreditPullFallback({ reason: 'unconfigured' }));
      return null;
    }
    // ~5s hard timeout — same discipline as the lender-quote calls.
    const signal = AbortSignal.timeout(QUOTE_TIMEOUT_MS);
    try {
      const attempt = await this.creditPull.attemptPull(
        {
          applicationId,
          userId,
          permissiblePurpose: 'consumer_initiated_credit_transaction',
          // Opaque vault reference; the adapter's subject provider resolves
          // the decrypted identifiers behind the vault audit boundary.
          subjectRef: userId,
        },
        { signal },
      );
      if (attempt.status === 'ok') return attempt.pull;
      // ADR-0037: a non-ok attempt falls back to riskScore. Map the adapter's
      // throw-free discriminant onto the bounded fallback reason — never the
      // raw reason/code string (it is a failure CLASS, not free-form).
      this.emitMetric((m) =>
        m.recordCreditPullFallback({
          reason: attempt.status === 'not_configured' ? 'unconfigured' : 'error',
        }),
      );
      return null;
    } catch (err) {
      // Defensive: attemptPull() is contractually throw-free, but never let
      // an unexpected throw abort evaluate() — fall back to riskScore.
      this.emitMetric((m) => {
        m.recordCreditPullFallback({ reason: 'error' });
        m.recordFailure({ stage: 'credit_pull' });
      });
      this.logger.error(
        { err, applicationId },
        'credit-pull attempt threw unexpectedly — falling back to riskScore path',
      );
      return null;
    }
  }

  /**
   * Attempt an authoritative DMDC MLA active-duty coverage determination
   * through the @Optional() DMDC port (ADR-0046). ALWAYS throw-free.
   *
   * Returns:
   *   'covered' / 'not_covered' — an authoritative DMDC determination; the
   *     caller uses it directly, OVERRIDING the bureau mlaCovered flag.
   *   null — the port is unwired, unconfigured, or errored (the only outcome
   *     today, since no DMDC creds exist); the caller falls back to the bureau
   *     flag. A null is NOT a coverage determination — it is "ask the bureau".
   *
   * No DMDC determination ever fails an application: a covered borrower whose
   * status cannot be verified falls back to the bureau flag, and the all-in
   * MAPR offer gate (ADR-0046) is the conservative backstop downstream.
   */
  private async tryDmdcVerify(
    applicationId: string,
    userId: string,
  ): Promise<'covered' | 'not_covered' | null> {
    if (!this.dmdcMla) {
      // Port entirely unwired (today's default) → fall back to the bureau flag.
      return null;
    }
    const signal = AbortSignal.timeout(QUOTE_TIMEOUT_MS);
    try {
      const result = await this.dmdcMla.verify(
        { applicationId, userId, subjectRef: userId },
        {
          signal,
        },
      );
      if (result.status === 'covered') return 'covered';
      if (result.status === 'not_covered') return 'not_covered';
      // 'not_configured' / 'error' → no authoritative determination; bureau flag.
      return null;
    } catch (err) {
      // Defensive: verify() is contractually throw-free, but never let an
      // unexpected throw abort evaluate() — fall back to the bureau flag.
      this.logger.error(
        { err, applicationId },
        'DMDC verify threw unexpectedly — falling back to bureau mlaCovered flag',
      );
      return null;
    }
  }

  /**
   * Derive the engine tier (A–D, best→worst) from a real bureau FICO. Bands
   * mirror the tier APR bands in ENGINE_CONFIG_V1: A ≥740, B ≥670, C ≥580,
   * D below. A null FICO (thin file) maps to D — NOT a decline; the engine's
   * thin-file routing still applies.
   */
  private toEngineTierFromPull(pull: CrsSoftPull): ConsumerTier {
    const fico = pull.fico;
    if (fico === null) return 'D';
    if (fico >= 740) return 'A';
    if (fico >= 670) return 'B';
    if (fico >= 580) return 'C';
    return 'D';
  }

  /**
   * G1 / ADR-0035: build the FCRA §615(a)(1)/§1100F credit-score disclosure for
   * the adverse-action notice from a live CRS soft-pull.
   *
   * A real pull that returned a numerical FICO IS a score "used in" the
   * decision — the engine tier (and therefore the disposition) is derived from
   * `pull.fico` via `toEngineTierFromPull`. So `scoreWasUsed` is true exactly
   * when the pull carried a finite FICO; the FICO is the score, and FICO's model
   * range is 300–850. A thin-file pull (null FICO) ran on no score, so no score
   * is disclosed (`scoreWasUsed: false`) — inventing one would itself be an FCRA
   * defect.
   *
   * SEAM CLOSED (ADR-0045): the §609(f) KEY FACTORS, score range, and bureau
   * identity are computed by the read-only CRS adapter (`mapResult`) and now
   * surfaced through the widened `CrsSoftPull` projection. This call site reads
   * them straight off the projection and forwards them into the disclosure.
   * Nothing is fabricated — only the genuinely-available bureau values are
   * disclosed; a thin-file pull (null FICO) discloses no score. The bureau key
   * is the aggregator of record ('crs'); its consumer contact is resolved in
   * compliance-doc's CRA registry.
   */
  private toAanDisclosure(pull: CrsSoftPull | null): AanBureauDisclosure | undefined {
    // No real pull → no bureau report contributed → no §615(a)(1) disclosure
    // (the decision ran on the riskScore fallback path).
    if (pull === null) return undefined;
    const fico = pull.fico;
    const scoreWasUsed = typeof fico === 'number' && Number.isFinite(fico);
    // ≤4 impact-ordered key factors (FCRA §609(f)). Forwarded whenever the pull
    // returned any — they describe the score even where the bureau supplied
    // them; the renderer prints them in their own labelled sub-block. Distinct
    // from the Reg B principal-reason codes (ADR-0030): never mixed.
    const keyFactors =
      Array.isArray(pull.keyFactors) && pull.keyFactors.length > 0
        ? pull.keyFactors.slice(0, 4)
        : undefined;
    return {
      bureauKey: pull.bureauName ?? 'crs',
      scoreWasUsed,
      ...(scoreWasUsed
        ? {
            score: fico,
            scoreRangeLow: pull.scoreRangeLow ?? 300,
            scoreRangeHigh: pull.scoreRangeHigh ?? 850,
          }
        : {}),
      ...(keyFactors ? { keyFactors } : {}),
    };
  }

  private async completeAsDeclined(
    applicationId: string,
    userId: string,
    reasonCodes: string[],
  ): Promise<void> {
    // P0-5: write the compliance.adverse_action_notice.pending row INSIDE the
    // same $transaction as the status update so there is never a gap window
    // between "application is declined" and "AAN pending record exists".
    // A non-atomic write (two separate operations) would allow a crash between
    // the two writes to leave the application declined with no AAN evidence
    // (FCRA §615(a) violation). The AAN generator updates this row to
    // 'generated' or 'failed' after it completes.
    await this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      await tx.application.update({
        where: { id: applicationId },
        data: {
          status: 'declined',
          decisionAt: new Date(),
          declineReasonCodes: reasonCodes,
          policyVersion: POLICY_VERSION,
        },
      });
      await tx.auditOutbox.create({
        data: {
          actorType: 'system',
          actorId: null,
          action: 'application.declined',
          targetType: 'Application',
          targetId: applicationId,
          after: { reasonCodes, policyVersion: POLICY_VERSION },
        },
      });
      // Atomic AAN pending marker — queryable even through log rollover.
      await tx.auditOutbox.create({
        data: {
          actorType: 'system',
          actorId: null,
          action: 'compliance.adverse_action_notice.pending',
          targetType: 'Application',
          targetId: applicationId,
          after: { reasonCodes, userId, retentionMonths: 25, policyVersion: POLICY_VERSION },
        },
      });
    });
  }

  // P0-1: New method for marketplace/routing facts that must never trigger an
  // AAN. The Prisma enum has no 'no_offer' status so we still write 'declined',
  // but the audit action ('application.no_offer') and the notification template
  // ('application.no_offer') are distinct from the creditworthiness-denial path,
  // ensuring fireNotify() does NOT route to fireAdverseActionNotice().
  private async completeAsNoOffer(
    applicationId: string,
    userId: string,
    reasonCodes: string[],
  ): Promise<void> {
    await this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      await tx.application.update({
        where: { id: applicationId },
        data: {
          status: 'declined',
          decisionAt: new Date(),
          declineReasonCodes: reasonCodes,
          policyVersion: POLICY_VERSION,
        },
      });
      await tx.auditOutbox.create({
        data: {
          actorType: 'system',
          actorId: null,
          action: 'application.no_offer',
          targetType: 'Application',
          targetId: applicationId,
          after: { reasonCodes, userId, policyVersion: POLICY_VERSION },
        },
      });
    });
  }

  // ───────────────────────────────────────────────────────────────────────
  // Offer selection → hard pull → booking loop (ADR-0034).
  // ───────────────────────────────────────────────────────────────────────
  /**
   * Books the offer a consumer affirmatively selected: fires a HARD credit
   * pull with the chosen lender (only after explicit per-lender authorization),
   * the lender books the loan, and the application transitions
   * offers_presented → funded.
   *
   * Disciplines (mirrors evaluate()):
   *  • TOCTOU guard (P0-4): the offers_presented → booking transition uses
   *    `where: { id, status: 'offers_presented' }`. A second concurrent call
   *    (double-submit) sees no matching row, gets P2025, and exits gracefully
   *    — it can NEVER double-book.
   *  • The selected offer must belong to this application and not be expired;
   *    otherwise restore offers_presented and return a clean error (no pull).
   *  • consumerAuthorization MUST be true — the hard pull never fires without
   *    explicit per-lender authorization. consumerAuthorizationAt is recorded.
   *  • Atomic booking (P0-5): the OfferSelection booked-status write + the
   *    application → funded write happen in ONE $transaction — no gap window.
   *  • A `declined_on_hard_pull` IS an adverse action → routes through the real
   *    AAN path (completeAsDeclined + 'application.declined') with Reg B codes.
   *  • An `error` / `timeout` / `not_supported` is NOT an adverse action →
   *    record the failure, restore offers_presented, NO AAN.
   *  • The consumer's CHOICE is honoured — the booking uses the selected offer's
   *    terms; EazePay economics never override it (UDAAP).
   */
  async bookSelectedOffer(input: {
    applicationId: string;
    offerId: string;
    consumerAuthorization: boolean;
  }): Promise<BookingOutcome> {
    const { applicationId, offerId } = input;

    // ── Explicit hard-pull authorization gate (FCRA) ────────────────────────
    // Reject BEFORE any status mutation or pull. A hard inquiry without
    // explicit per-lender consumer authorization is impermissible.
    if (input.consumerAuthorization !== true) {
      this.logger.warn(
        { applicationId, offerId },
        'bookSelectedOffer: missing consumer hard-pull authorization — rejecting without pulling',
      );
      return { outcome: 'authorization_required' };
    }

    // ── Load + validate the application and the selected offer ──────────────
    const app = await this.prisma.application.findUnique({
      where: { id: applicationId },
      include: { offers: { where: { id: offerId } } },
    });
    if (!app) {
      this.logger.warn({ applicationId }, 'bookSelectedOffer: no application');
      return { outcome: 'not_found' };
    }
    if (app.status !== 'offers_presented') {
      this.logger.warn(
        { applicationId, status: app.status },
        "bookSelectedOffer: application not in 'offers_presented'; skipping",
      );
      return { outcome: 'invalid_state', status: app.status };
    }

    // The selected offer must belong to THIS application and be live (not
    // expired, not withdrawn/superseded). If not, this is a clean
    // client/integration error — no pull, status untouched (still
    // offers_presented).
    const offer = app.offers[0] ?? null;
    if (offer === null) {
      this.logger.warn(
        { applicationId, offerId },
        'bookSelectedOffer: offer does not belong to this application',
      );
      return { outcome: 'offer_invalid', reason: 'offer_not_found' };
    }
    if (offer.status !== 'presented') {
      this.logger.warn(
        { applicationId, offerId, offerStatus: offer.status },
        'bookSelectedOffer: offer not in a selectable state',
      );
      return { outcome: 'offer_invalid', reason: 'offer_not_selectable' };
    }
    if (offer.expiresAt.getTime() <= Date.now()) {
      this.logger.warn({ applicationId, offerId }, 'bookSelectedOffer: selected offer expired');
      return { outcome: 'offer_invalid', reason: 'offer_expired' };
    }

    // ── TOCTOU-safe transition offers_presented → booking (P0-4) ────────────
    // A double-submit racing here matches at most once; the loser gets P2025
    // and we exit idempotently. This is the gate that makes double-booking
    // structurally impossible.
    try {
      await this.prisma.application.update({
        where: { id: applicationId, status: 'offers_presented' },
        data: { status: 'booking' },
      });
    } catch (err) {
      if (isPrismaNotFound(err)) {
        this.logger.warn(
          { applicationId, offerId },
          'bookSelectedOffer: lost status race to booking; skipping (already in flight)',
        );
        return { outcome: 'in_flight' };
      }
      throw err;
    }

    const authorizationAt = new Date();

    // Resolve the chosen lender's adapter from the registry. The offer carries
    // the lenderProductId; map it back to the registry candidate for THIS
    // application's category/state so we call the right adapter.
    const residentState = await this.residentStateFor(app.userId);
    const candidates = await this.registry.listEnabled(app.category, residentState);
    const candidate = candidates.find((c) => c.lenderProductId === offer.lenderProductId) ?? null;

    if (candidate === null) {
      // The lender that produced this offer is no longer routable (disabled,
      // de-listed). A system/config fact, NOT an adverse action — restore
      // offers_presented so the consumer can pick another offer.
      this.logger.error(
        { applicationId, offerId, lenderProductId: offer.lenderProductId },
        'bookSelectedOffer: selected offer’s lender not resolvable — restoring offers_presented',
      );
      await this.recordBookingFailureAndRestore(
        applicationId,
        offerId,
        app.merchantId,
        authorizationAt,
        'lender_not_resolvable',
      );
      return { outcome: 'error', retryable: true, reason: 'lender_not_resolvable' };
    }

    const bookingCtx: LenderBookingContext = {
      applicationId,
      userId: app.userId,
      offerId,
      category: app.category,
      residentState,
      amountCents: offer.amountCents,
      termMonths: offer.termMonths,
      aprBps: offer.aprBps,
      lenderOfRecord: offer.lenderOfRecord,
      // Opaque vault reference — the adapter's PII provider resolves the
      // decrypted applicant for the hard pull behind the vault boundary.
      subjectRef: app.userId,
      consumerAuthorizationAt: authorizationAt,
    };

    let result: LenderBookingResult;
    try {
      result = await this.bookWithTimeout(candidate.adapter, bookingCtx, BOOK_TIMEOUT_MS);
    } catch (err) {
      // Defensive: resolveBook() should be throw-free, but never let an
      // unexpected throw wedge the application in 'booking'.
      this.logger.error(
        { err, applicationId, offerId, lender: candidate.adapter.adapterKey },
        'bookSelectedOffer: adapter book() threw — restoring offers_presented',
      );
      await this.recordBookingFailureAndRestore(
        applicationId,
        offerId,
        app.merchantId,
        authorizationAt,
        'adapter_exception',
      );
      return { outcome: 'error', retryable: true, reason: 'adapter_exception' };
    }

    // ── Map the booking result ──────────────────────────────────────────────
    if (result.outcome === 'booked') {
      await this.completeAsFunded(
        applicationId,
        app.userId,
        offerId,
        app.merchantId,
        authorizationAt,
        result.lenderReference,
      );
      await this.fireNotify({
        userId: app.userId,
        templateKey: 'application.funded',
        payload: { offerId, lenderReference: result.lenderReference },
        subjectType: 'Application',
        subjectId: applicationId,
        merchantId: app.merchantId,
      });
      return { outcome: 'booked', lenderReference: result.lenderReference };
    }

    if (result.outcome === 'declined_on_hard_pull') {
      // A HARD-pull credit denial IS an adverse action (Reg B). Route through
      // the SAME atomic AAN path the decision-engine declines use — real AAN,
      // Reg B reason codes. Do NOT conflate with NO_OFFER. Record the booking
      // failure on the OfferSelection in the SAME transaction.
      const reasonCodes =
        result.reasonCodes.length > 0 ? result.reasonCodes : [REASON_CODES.noEligibleLender];
      await this.completeAsDeclinedAfterHardPull(
        applicationId,
        app.userId,
        offerId,
        app.merchantId,
        authorizationAt,
        reasonCodes,
      );
      await this.fireNotify({
        userId: app.userId,
        templateKey: 'application.declined',
        firesAan: true, // L4: hard-pull decline is a credit denial — AAN required (FCRA §615(a))
        payload: { reasonCodes, stage: 'hard_pull' },
        subjectType: 'Application',
        subjectId: applicationId,
        merchantId: app.merchantId,
      });
      return { outcome: 'declined_on_hard_pull', reasonCodes };
    }

    // error / timeout / not_supported → NOT an adverse action. Record the
    // failure and restore offers_presented so the consumer can pick another
    // offer. No AAN (a system error / unsupported lender is not a credit
    // denial).
    const failureClass =
      result.outcome === 'not_supported'
        ? 'not_supported'
        : (result.reasonCodes[0] ?? 'adapter_exception');
    this.logger.warn(
      { applicationId, offerId, lender: candidate.adapter.adapterKey, outcome: result.outcome },
      'bookSelectedOffer: non-booking, non-decline outcome — restoring offers_presented (no AAN)',
    );
    await this.recordBookingFailureAndRestore(
      applicationId,
      offerId,
      app.merchantId,
      authorizationAt,
      failureClass,
    );
    return {
      outcome: 'error',
      retryable: result.outcome !== 'not_supported',
      reason: failureClass,
    };
  }

  /** Resolve the consumer's resident state for registry routing. */
  private async residentStateFor(userId: string): Promise<string | null> {
    const profile = await this.prisma.consumerProfile.findUnique({
      where: { userId },
      select: { residentState: true },
    });
    return profile?.residentState ?? null;
  }

  /** Book with the same hard-timeout discipline as quotes. resolveBook() honours
   *  the optional adapter.book() contract → 'not_supported' when unimplemented. */
  private async bookWithTimeout(
    adapter: LenderAdapter,
    ctx: LenderBookingContext,
    timeoutMs: number,
  ): Promise<LenderBookingResult> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const result = await Promise.race([
        resolveBook(adapter, ctx, { signal: controller.signal }),
        new Promise<LenderBookingResult>((resolve) => {
          controller.signal.addEventListener('abort', () =>
            resolve({ outcome: 'error', reasonCodes: ['adapter_timeout'] }),
          );
        }),
      ]);
      return result;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * ATOMIC booking success (P0-5). The OfferSelection booked-status write, the
   * Offer accepted-status write, and the Application → funded write all happen
   * in ONE $transaction so there is never a gap window where the application is
   * funded but the booking record is missing (or vice versa).
   */
  private async completeAsFunded(
    applicationId: string,
    userId: string,
    offerId: string,
    merchantId: string | null,
    authorizationAt: Date,
    lenderReference: string,
  ): Promise<void> {
    await this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      // Upsert keeps a prior restored-error selection row reusable; on the
      // happy path it inserts.
      await tx.offerSelection.upsert({
        where: { applicationId },
        create: {
          applicationId,
          offerId,
          merchantId,
          selectedAt: authorizationAt,
          consumerAuthorizationAt: authorizationAt,
          hardPullStatus: 'passed',
          bookingStatus: 'booked',
          lenderReference,
          failureReason: null,
        },
        update: {
          offerId,
          merchantId,
          consumerAuthorizationAt: authorizationAt,
          hardPullStatus: 'passed',
          bookingStatus: 'booked',
          lenderReference,
          failureReason: null,
        },
      });
      await tx.offer.update({
        where: { id: offerId },
        data: { status: 'accepted' },
      });
      await tx.application.update({
        where: { id: applicationId },
        data: {
          status: 'funded',
          decisionAt: new Date(),
          policyVersion: POLICY_VERSION,
        },
      });
      await tx.auditOutbox.create({
        data: {
          actorType: 'system',
          actorId: null,
          action: 'application.funded',
          targetType: 'Application',
          targetId: applicationId,
          after: { offerId, lenderReference, userId, policyVersion: POLICY_VERSION },
        },
      });
    });
  }

  /**
   * ATOMIC hard-pull decline (P0-5). A hard-pull credit denial is an adverse
   * action: the OfferSelection failure-status write, the Application → declined
   * write, the audit row, AND the same-txn AAN-pending marker all land in one
   * $transaction — mirroring completeAsDeclined() so the §615(a)/Reg B notice
   * evidence can never be missing for a hard-pull denial.
   */
  private async completeAsDeclinedAfterHardPull(
    applicationId: string,
    userId: string,
    offerId: string,
    merchantId: string | null,
    authorizationAt: Date,
    reasonCodes: string[],
  ): Promise<void> {
    await this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      await tx.offerSelection.upsert({
        where: { applicationId },
        create: {
          applicationId,
          offerId,
          merchantId,
          selectedAt: authorizationAt,
          consumerAuthorizationAt: authorizationAt,
          hardPullStatus: 'failed',
          bookingStatus: 'failed',
          lenderReference: null,
          failureReason: 'declined_on_hard_pull',
        },
        update: {
          offerId,
          merchantId,
          consumerAuthorizationAt: authorizationAt,
          hardPullStatus: 'failed',
          bookingStatus: 'failed',
          lenderReference: null,
          failureReason: 'declined_on_hard_pull',
        },
      });
      await tx.application.update({
        where: { id: applicationId },
        data: {
          status: 'declined',
          decisionAt: new Date(),
          declineReasonCodes: reasonCodes,
          policyVersion: POLICY_VERSION,
        },
      });
      await tx.auditOutbox.create({
        data: {
          actorType: 'system',
          actorId: null,
          action: 'application.declined',
          targetType: 'Application',
          targetId: applicationId,
          after: { reasonCodes, stage: 'hard_pull', policyVersion: POLICY_VERSION },
        },
      });
      // Atomic AAN-pending marker — queryable even through log rollover. The
      // AAN generator (fired by fireNotify→fireAdverseActionNotice) updates it.
      await tx.auditOutbox.create({
        data: {
          actorType: 'system',
          actorId: null,
          action: 'compliance.adverse_action_notice.pending',
          targetType: 'Application',
          targetId: applicationId,
          after: {
            reasonCodes,
            userId,
            stage: 'hard_pull',
            retentionMonths: 25,
            policyVersion: POLICY_VERSION,
          },
        },
      });
    });
  }

  /**
   * ATOMIC error restore. A booking error/timeout/unsupported is NOT an adverse
   * action: record the failure on the OfferSelection and restore the
   * application to offers_presented in ONE $transaction, so the consumer can
   * pick a different offer. NO AAN — a system error is not a credit denial.
   *
   * The restore update is itself TOCTOU-guarded on status='booking' so it only
   * un-winds an application THIS call moved into booking.
   */
  private async recordBookingFailureAndRestore(
    applicationId: string,
    offerId: string,
    merchantId: string | null,
    authorizationAt: Date,
    failureClass: string,
  ): Promise<void> {
    await this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      await tx.offerSelection.upsert({
        where: { applicationId },
        create: {
          applicationId,
          offerId,
          merchantId,
          selectedAt: authorizationAt,
          consumerAuthorizationAt: authorizationAt,
          hardPullStatus: 'pending',
          bookingStatus: 'failed',
          lenderReference: null,
          failureReason: failureClass,
        },
        update: {
          offerId,
          merchantId,
          consumerAuthorizationAt: authorizationAt,
          bookingStatus: 'failed',
          lenderReference: null,
          failureReason: failureClass,
        },
      });
      await tx.application.update({
        where: { id: applicationId, status: 'booking' },
        data: { status: 'offers_presented' },
      });
      await tx.auditOutbox.create({
        data: {
          actorType: 'system',
          actorId: null,
          action: 'application.booking_failed',
          targetType: 'Application',
          targetId: applicationId,
          after: { offerId, failureReason: failureClass, policyVersion: POLICY_VERSION },
        },
      });
    });
  }
}

/**
 * Outcome of bookSelectedOffer(). De-identified — carries ids + reason codes,
 * never PII.
 */
export type BookingOutcome =
  | { outcome: 'booked'; lenderReference: string }
  | { outcome: 'declined_on_hard_pull'; reasonCodes: string[] }
  | { outcome: 'error'; retryable: boolean; reason: string }
  | { outcome: 'offer_invalid'; reason: string }
  | { outcome: 'authorization_required' }
  | { outcome: 'invalid_state'; status: string }
  | { outcome: 'in_flight' }
  | { outcome: 'not_found' };

// P0-4 helper: detect Prisma P2025 "record not found" without importing the
// heavyweight PrismaClientKnownRequestError class (which would change the
// existing `type Prisma` import). Duck-typing is sufficient and doesn't
// couple this file to Prisma's internal error hierarchy.
function isPrismaNotFound(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as { code: unknown }).code === 'P2025'
  );
}

function mapOutcome(
  o: 'approved' | 'declined' | 'error' | 'timeout' | 'eligible' | 'ineligible',
): 'approved' | 'declined' | 'error' | 'timeout' | 'eligible' | 'ineligible' {
  return o;
}
