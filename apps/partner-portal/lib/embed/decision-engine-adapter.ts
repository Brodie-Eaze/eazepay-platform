/**
 * Embed/portal → AUDITED decision-engine adapter (ELEVATION-AUDIT P1-1, ADR-0038).
 *
 * The live merchant-embed surface (`POST /api/embed/prequal`) historically ran
 * the LEGACY, un-audited scorer (`evaluateDecision` → `scoreLender` in
 * `lib/decision-engine.ts`) on FABRICATED inputs (`tier:'B'`, `state:'US'`,
 * `annualIncomeCents:0`). This adapter cuts that traffic onto the AUDITED engine
 * (`services/orchestration/.../decide.ts` `runDecision`).
 *
 * Why a portal-local mirror, not an import or an HTTP call
 * -------------------------------------------------------
 * `apps/` cannot import `@eazepay/service-orchestration` (the NestJS package
 * pulls express/Prisma/BullMQ; the apps↔services boundary is deliberate — see
 * `wire.ts:13` and `decision-engine-shadow.ts`). And `POST /v1/decide` is the
 * wrong target for the embed stage: it requires a real UUID application + JWT +
 * ownership row the embed does not have, and it PERSISTS a §615(a) basis (a
 * second PII path requiring human approval, ADR-0033). The audited
 * `runDecision` is PURE, synchronous, no-IO, no-persist — the correct primitive.
 * So this module is a FAITHFUL portal-local mirror of the audited
 * brand+amount projection, the same mirroring discipline already sanctioned for
 * `decision-engine-shadow.ts`. It returns the exact `DecideResponse` shape
 * (`{ rankedLenders }`) so `toConsumerBestOffers` and the embed wire are
 * byte-identical (no SDK change).
 *
 * Embed-stage inputs are REAL, not fabricated
 * -------------------------------------------
 * The embed body carries only `amountCents` + `vertical` (+ `termMonths`,
 * `consent`). It is the PII boundary: NO tier, NO state, NO income. We must not
 * invent them. The adapter runs the subset of the audited engine valid WITHOUT
 * a bureau pull — the brand + amount projection:
 *
 *   1. program amount envelope (audited `evaluateProgramEnvelope`)
 *   2. per-lender BRAND knockout — `brand_mismatch` is `no_offer` (SUPPRESSED,
 *      ADR-0029): a lender that doesn't serve the vertical simply does not
 *      appear. NO false GEOGRAPHY adverse-action (the legacy defect).
 *   3. per-lender AMOUNT envelope (`amount_below_min` / `amount_above_max`).
 *
 * The TIER and STATE knockouts are intentionally SKIPPED here: the data does not
 * exist at the embed stage, and under FCRA/Reg B a thin/no-hit file is NOT an
 * adverse action. The authoritative tier/state/income decision happens later in
 * the booking flow with a real soft pull (and the persisting `/v1/decide`).
 *
 * Money is integer cents via BigInt at every comparison (never float), matching
 * the audited engine so the include/exclude boundary is identical.
 */

import { SAMPLE_LENDERS, type Brand, type SampleLender } from '../api-v1/shared';
import type { RankedLender, IncludedLender, ExcludedLender } from '../decision-engine';

/** Non-PII inputs available at the embed stage. No tier/state/income exist here. */
export interface EmbedDecisionInputs {
  amountCents: number;
  brand: Brand;
}

/** Mirror of the audited `DecideResponse` (`services/orchestration/.../wire.ts`). */
export interface EmbedDecideResponse {
  rankedLenders: RankedLender[];
}

/**
 * Program-wide hard amount envelope — mirrors the audited `ENGINE_CONFIG_V1`
 * envelope (`config.ts`): floor $0 (per-lender minimums apply via the catalog),
 * cap $100,000. Kept as integer cents and compared via BigInt, exactly like
 * `evaluateProgramEnvelope`.
 */
const PROGRAM_MIN_AMOUNT_CENTS = 0n;
const PROGRAM_MAX_AMOUNT_CENTS = 10_000_000n; // $100,000

/**
 * Embed-stage estimated APR band, in bps. At the embed stage there is no tier,
 * so we cannot key the consumer-best sort on a per-tier APR. We surface each
 * lender's OWN catalog APR-band floor (`apr_band_bps.min`) — the lowest rate
 * that lender advertises — which is the honest, consumer-facing "best case"
 * estimate and is what `toConsumerBestOffers` sorts ascending (UDAAP). This is
 * an ESTIMATE, never a quote; the real rate comes from the booking flow.
 */
function estimatedAprBps(lender: SampleLender): number {
  return lender.apr_band_bps.min;
}

/**
 * Estimated max approval, in cents. The lender has cleared the amount envelope,
 * so the requested amount is within [min, max]; min() via BigInt (never float)
 * is defensive and mirrors the audited `estimatedMaxCents`.
 */
function estimatedMaxCents(amountCents: number, lender: SampleLender): number {
  const requested = BigInt(amountCents);
  const max = BigInt(lender.max_amount_cents);
  return Number(requested < max ? requested : max);
}

/**
 * Build an excluded wire row for an AMOUNT knockout. Brand mismatch never
 * reaches here — it is a `no_offer` suppression (ADR-0029) and the lender is
 * dropped entirely. Amount knockouts ARE adverse_action with an honest Reg B
 * code, mirroring the audited `KNOCKOUT_META`.
 */
function amountExcluded(
  lender: SampleLender,
  kind: 'amount_below_min' | 'amount_above_max',
): ExcludedLender {
  const regBReasonCode =
    kind === 'amount_below_min' ? 'LOAN_AMOUNT_TOO_SMALL' : 'LOAN_AMOUNT_TOO_LARGE';
  // Principal-reason text mirrors REG_B_PRINCIPAL_TEXT in lib/decision-engine.ts
  // (the legacy portal mirror, byte-equal for amount codes).
  const principalReasonText =
    kind === 'amount_below_min' ? 'Loan amount below minimum' : 'Loan amount above maximum';
  return {
    included: false,
    lenderId: lender.id,
    displayName: lender.display_name,
    reasonCode: kind,
    regBReasonCode,
    principalReasonText,
  };
}

/**
 * Per-lender brand + amount knockout — the embed-stage subset of the audited
 * `evaluateLenderKnockouts`. Order: brand (suppress) → amount, matching the
 * audited fixed order minus the tier/state rules (no data at embed stage).
 * Returns `null` for a brand suppression (the lender is dropped, never an
 * adverse-action), an `ExcludedLender` for an amount knockout, or an
 * `IncludedLender` when the lender clears both.
 */
function evaluateLender(lender: SampleLender, inputs: EmbedDecisionInputs): RankedLender | null {
  if (!lender.brands.includes(inputs.brand)) {
    // brand_mismatch is no_offer (ADR-0029): suppress, never GEOGRAPHY.
    return null;
  }
  const amount = BigInt(inputs.amountCents);
  if (amount < BigInt(lender.min_amount_cents)) {
    return amountExcluded(lender, 'amount_below_min');
  }
  if (amount > BigInt(lender.max_amount_cents)) {
    return amountExcluded(lender, 'amount_above_max');
  }
  return {
    included: true,
    lenderId: lender.id,
    displayName: lender.display_name,
    // No tier at embed stage ⇒ no propensity discrimination. The score is a
    // neutral constant; it is NEVER surfaced (the embed strips propensityScore)
    // and is not the consumer-facing sort key — APR is (toConsumerBestOffers).
    propensityScore: 0,
    rank: 0, // assigned after the consumer-best sort
    estimatedAprBps: estimatedAprBps(lender),
    estimatedMaxCents: estimatedMaxCents(inputs.amountCents, lender),
  };
}

/**
 * Run the AUDITED brand+amount projection over the embed inputs and return the
 * audited `DecideResponse` shape. Pure: no IO, no persistence, deterministic.
 *
 * If the requested amount is outside the PROGRAM envelope, no lender is offered
 * (empty list) — mirroring the audited program-gate behaviour. At the embed
 * stage we surface no program-level adverse-action rows: the embed never shows
 * excluded reasons to the consumer (offers are included-only), and the
 * authoritative adverse-action notice is produced later against a real
 * application + soft pull.
 */
export function runEmbedDecision(inputs: EmbedDecisionInputs): EmbedDecideResponse {
  const amount = BigInt(inputs.amountCents);
  if (amount < PROGRAM_MIN_AMOUNT_CENTS || amount > PROGRAM_MAX_AMOUNT_CENTS) {
    return { rankedLenders: [] };
  }

  const included: IncludedLender[] = [];
  const excluded: ExcludedLender[] = [];
  for (const lender of SAMPLE_LENDERS) {
    const row = evaluateLender(lender, inputs);
    if (row === null) continue; // brand suppression
    if (row.included) included.push(row);
    else excluded.push(row);
  }

  // Deterministic ordering. Included: lowest APR → lender id (the consumer-best
  // keys; propensity is a constant here). Excluded: lender id. The embed's
  // toConsumerBestOffers re-sorts the included set, but a deterministic order
  // out of the engine keeps replay/audit stable, mirroring runDecision.
  const rankedIncluded = included
    .sort((a, b) =>
      a.estimatedAprBps !== b.estimatedAprBps
        ? a.estimatedAprBps - b.estimatedAprBps
        : a.lenderId.localeCompare(b.lenderId),
    )
    .map((l, i) => ({ ...l, rank: i + 1 }));
  const rankedExcluded = excluded.sort((a, b) => a.lenderId.localeCompare(b.lenderId));

  return { rankedLenders: [...rankedIncluded, ...rankedExcluded] };
}
