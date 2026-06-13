import { runDecision, type RunDecisionOpts } from './decide.js';
import { aggregateDecision } from './aggregate.js';
import { disparateImpactGate, type DisparateImpactResult } from './disparate-impact.js';
import type { ImpactObservation, DisparateImpactOptions } from './disparate-impact.js';
import type { CanonicalPrequal } from './financials.js';
import type { CatalogProductFingerprint } from './snapshot.js';

/**
 * Fairness gate (P7a, ADR-0029 §5) — the ENFORCED edge of the four-fifths
 * monitor. `disparate-impact.ts` is pure ratio math over a list of tagged
 * outcomes; on its own it decides nothing. This module is the seam that
 * actually runs representative applicants through the REAL engine
 * (runDecision → aggregateDecision), derives each one's favourable outcome
 * from the live disposition, and feeds those outcomes into the gate. It is
 * what turns the fair-lending claim from a re-export into a runnable
 * pre-launch check (see the spec that asserts it on a representative fixture).
 *
 * Group labels are a MONITORING dimension supplied by the caller (a proxy
 * bucket — e.g. a geography region), never a decision input. The engine
 * never sees the label; each applicant is decided on its canonical prequal
 * alone. The gate then asks: does the favourable-outcome rate differ across
 * those buckets beyond the four-fifths band? (ADR-0029: a predicate that
 * proxies a prohibited basis, e.g. geography proxying race, must be flagged.)
 *
 * Standalone-pure (ADR-0027): counting + division over deterministic engine
 * runs, no IO. The same fixture + config + catalog always yields the same
 * verdict, so the gate result is itself replayable.
 */

/**
 * One representative applicant for the fairness fixture: a canonical prequal
 * tagged with the monitoring group it belongs to. The group is metadata for
 * the gate only — it is NOT part of the prequal the engine decides on.
 */
export interface FairnessSample {
  /** Monitoring group / proxy bucket (e.g. a geography region). */
  group: string;
  prequal: CanonicalPrequal;
}

/**
 * A favourable outcome for fair-lending purposes is an actual presented
 * offer. INCOMPLETE, ADVERSE_ACTION and NO_OFFER are all non-favourable:
 * the consumer walked away without credit, whatever the legal disposition.
 * We deliberately count from the AGGREGATED disposition (not raw
 * rankedLenders) so the gate measures the consumer-visible result.
 */
function isFavorable(
  prequal: CanonicalPrequal,
  products: readonly CatalogProductFingerprint[],
  opts: RunDecisionOpts,
): boolean {
  const runResult = runDecision(prequal, products, opts);
  return aggregateDecision(prequal, runResult).disposition === 'OFFERS';
}

export interface FairnessGateOptions extends DisparateImpactOptions {
  /** Engine run options (config override, MLA coverage) applied to every sample. */
  run?: RunDecisionOpts;
}

/**
 * Run the four-fifths fairness gate over a representative fixture against a
 * fixed catalog. Each sample is decided by the real engine; its favourable
 * flag is the live `OFFERS` disposition; the tagged outcomes are then scored
 * by disparateImpactGate. The `passes` field is the launch verdict — a CI /
 * pre-launch test asserts it true (ADR-0029 §5: disparate-impact testing is a
 * launch gate, not a backlog item).
 */
export function evaluateFairnessGate(
  samples: readonly FairnessSample[],
  catalog: readonly CatalogProductFingerprint[],
  opts: FairnessGateOptions = {},
): DisparateImpactResult {
  const { run = {}, ...impactOpts } = opts;
  const observations: ImpactObservation[] = samples.map((s) => ({
    group: s.group,
    favorable: isFavorable(s.prequal, catalog, run),
  }));
  return disparateImpactGate(observations, impactOpts);
}
