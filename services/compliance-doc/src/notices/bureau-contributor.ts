import type { AanBureauDisclosure, BureauContributor } from './adverse-action.types.js';

/**
 * Consumer-reporting-agency identity + contact registry (FCRA §615(a)(1)).
 *
 * When a credit score drove an adverse action, the notice must name the CRA
 * that furnished the score AND give the consumer that CRA's contact details so
 * they can request their free report (§615(a)) and dispute (§611). The
 * orchestration layer only carries a stable bureau KEY at decline time (e.g.
 * 'crs'); the consumer-facing identity + address + phone are resolved here from
 * a vetted table so a notice can never ship a blank or fabricated CRA block
 * (ADR-0035).
 *
 * NOTE on `crs`: CRS Credit API (StitchCredit) is the score AGGREGATOR EazePay
 * pulls through (project_eazepay_credit_bureau.md). It is the contact of record
 * for the score furnished to EazePay's decision. If/when a per-bureau (Experian
 * / Equifax / TransUnion) attribution is surfaced by the upstream pull, add the
 * specific bureau entries below and key off that instead — the registry shape
 * already supports it.
 */
interface CraContact {
  /** Consumer-facing legal name of the agency. */
  name: string;
  addressLine1: string;
  city: string;
  state: string;
  zip: string;
  phone: string;
}

const CRA_REGISTRY: Readonly<Record<string, CraContact>> = {
  // CRS Credit API / StitchCredit — the aggregator of record for the pull.
  crs: {
    name: 'CRS Credit API (StitchCredit)',
    addressLine1: '500 N Central Expressway, Suite 280',
    city: 'Plano',
    state: 'TX',
    zip: '75074',
    phone: '(800) 327-8732',
  },
  experian: {
    name: 'Experian',
    addressLine1: 'P.O. Box 2002',
    city: 'Allen',
    state: 'TX',
    zip: '75013',
    phone: '(888) 397-3742',
  },
  equifax: {
    name: 'Equifax Information Services LLC',
    addressLine1: 'P.O. Box 740256',
    city: 'Atlanta',
    state: 'GA',
    zip: '30374',
    phone: '(800) 685-1111',
  },
  transunion: {
    name: 'TransUnion Consumer Solutions',
    addressLine1: 'P.O. Box 2000',
    city: 'Chester',
    state: 'PA',
    zip: '19016',
    phone: '(800) 916-8800',
  },
};

/**
 * Thrown when a disclosure references a bureau key the registry does not know.
 * Fail-loud rather than render a notice with a blank or guessed CRA block — a
 * §615(a)(1) notice that names no resolvable agency is a defect (ADR-0035).
 */
export class UnknownBureauError extends Error {
  constructor(public readonly bureauKey: string) {
    super(
      `bureau_contributor: no CRA registry entry for bureau key "${bureauKey}" — refusing to render an adverse-action notice that names no resolvable consumer reporting agency`,
    );
    this.name = 'UnknownBureauError';
  }
}

/**
 * Resolve an `AanBureauDisclosure` (what orchestration holds at decline time)
 * into the render-ready `BureauContributor` (CRA identity + contact + the
 * §615(a)(1) score disclosure).
 *
 * Invariants (ADR-0035):
 *  - The CRA identity + contact ALWAYS come from the registry — never from
 *    caller-supplied free text — so the contact block is always real.
 *  - `scoreWasUsed` is propagated so the renderer makes the score sub-block
 *    MANDATORY when a score drove the decision.
 *  - The numeric score is only attached when the disclosure carries a finite
 *    value. This function never fabricates a score; the score-presence VALIDATION
 *    (throw when used-but-missing) lives in the builder so the whole notice is
 *    validated as one statutory unit.
 */
export function bureauContributorFromDisclosure(
  disclosure: AanBureauDisclosure,
): BureauContributor {
  const cra = CRA_REGISTRY[disclosure.bureauKey.toLowerCase()];
  if (!cra) throw new UnknownBureauError(disclosure.bureauKey);

  const hasScore = typeof disclosure.score === 'number' && Number.isFinite(disclosure.score);
  const rangeDisplay =
    typeof disclosure.scoreRangeLow === 'number' &&
    Number.isFinite(disclosure.scoreRangeLow) &&
    typeof disclosure.scoreRangeHigh === 'number' &&
    Number.isFinite(disclosure.scoreRangeHigh)
      ? `${disclosure.scoreRangeLow}-${disclosure.scoreRangeHigh}`
      : undefined;

  // ≤4 key factors (FCRA §609(f)); defensively cap here too even though the
  // adapter already enforces it.
  const keyFactors =
    Array.isArray(disclosure.keyFactors) && disclosure.keyFactors.length > 0
      ? disclosure.keyFactors.slice(0, 4)
      : undefined;

  return {
    name: cra.name,
    addressLine1: cra.addressLine1,
    city: cra.city,
    state: cra.state,
    zip: cra.zip,
    phone: cra.phone,
    scoreWasUsed: disclosure.scoreWasUsed,
    ...(hasScore ? { score: disclosure.score as number } : {}),
    ...(rangeDisplay ? { scoreRangeDisplay: rangeDisplay } : {}),
    ...(keyFactors ? { keyFactors } : {}),
  };
}
