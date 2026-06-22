import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import {
  compareConfigShadow,
  SHADOW_RUN_REPOSITORY_PORT,
  type CanonicalPrequal,
  type CatalogProductFingerprint,
  type EngineConfig,
  type ShadowRunRepositoryPort,
} from './engine/index.js';
import {
  challengerConfigRegistry,
  type ChallengerConfigRegistry,
} from './engine/challenger-registry.js';

/**
 * Live champion-challenger shadow runner (ADR-0047, lane B9).
 *
 * Per real `/v1/decide` request, AFTER the served (champion) decision is durable
 * and the response is built, the controller fires this — WITHOUT awaiting it — to
 * run the registered CHALLENGER config alongside the champion and persist the
 * deltas. It is the live counterpart to the previously dead-code comparators:
 * it REUSES `compareConfigShadow` (config-shadow.ts) as the diff primitive over
 * the SAME prequal + products the champion ran on.
 *
 * THREE invariants make it safe on the hot path:
 *   1. Off the response path — the controller does not await `run()`, so a slow
 *      challenger can never delay the already-returned response.
 *   2. Throw-free by contract — `run()` catches EVERYTHING (a challenger that
 *      throws, a persistence failure) and only logs. A shadow row is analytics,
 *      never the system of record (ADR-0033 best-effort spirit).
 *   3. Inert unless configured — no challenger registered → immediate no-op; the
 *      module flag gates whether this service is even constructed (ADR-0047 §4).
 *
 * Catalog-only (ADR-0031): the challenger is a second `runDecision` over the
 * catalog, never a live `LenderAdapter` call.
 */
@Injectable()
export class ShadowRunnerService {
  private readonly logger = new Logger(ShadowRunnerService.name);

  constructor(
    // Optional so the service can be constructed (flag on) without a bound
    // repository — then a shadow run computes the diff and logs it but persists
    // nothing, rather than failing to boot. Mirrors the @Optional() metrics port.
    @Optional()
    @Inject(SHADOW_RUN_REPOSITORY_PORT)
    private readonly repository?: ShadowRunRepositoryPort,
    private readonly registry: ChallengerConfigRegistry = challengerConfigRegistry,
  ) {}

  /**
   * Run the challenger alongside the champion and persist the deltas. NEVER
   * throws — every failure is caught and logged. NEVER mutates or reads the
   * served response. Returns void; the caller fires-and-forgets.
   *
   * `championConfig` is the config the served decision actually ran under, used
   * as the comparator's PRIMARY arm so the deltas are champion → challenger.
   */
  async run(input: {
    decisionId: string;
    merchantId: string | null;
    prequal: CanonicalPrequal;
    products: readonly CatalogProductFingerprint[];
    championConfig: EngineConfig;
    mlaCovered: boolean;
  }): Promise<void> {
    try {
      const challenger = this.registry.active();
      // Inert when no challenger is nominated — the steady state by default.
      if (challenger === null) return;

      const result = compareConfigShadow({
        prequal: input.prequal,
        products: input.products,
        primaryConfig: input.championConfig,
        shadowConfig: challenger,
        mlaCovered: input.mlaCovered,
      });

      // The live shadow signal — what an operator watches before activating the
      // challenger. PII-free: ids, integer score, config version, booleans only.
      this.logger.log(
        {
          decisionId: input.decisionId,
          merchantId: input.merchantId,
          challengerConfigVersion: challenger.configVersion,
          includedSetStable: result.includedSetStable,
          orderStable: result.orderStable,
          topOfferStable: result.topOfferStable,
          maxAbsScoreDelta: result.maxAbsScoreDelta,
        },
        'shadow run completed',
      );

      // Best-effort persist — a shadow row is analytics, never the system of
      // record. When no repository is bound (flag on, adapter absent) we have
      // already emitted the live signal above; skip the write.
      await this.repository?.record({
        decisionId: input.decisionId,
        merchantId: input.merchantId,
        challengerConfigVersion: challenger.configVersion,
        includedSetStable: result.includedSetStable,
        orderStable: result.orderStable,
        topOfferStable: result.topOfferStable,
        maxAbsScoreDelta: result.maxAbsScoreDelta,
        scoreDeltas: result.scoreDeltas,
      });
    } catch (err) {
      // The served response already returned; a shadow failure is contained
      // here. Log the error WITHOUT the prequal / any PII.
      this.logger.warn(
        { err, decisionId: input.decisionId, merchantId: input.merchantId },
        'shadow run failed — served decision unaffected',
      );
    }
  }
}
