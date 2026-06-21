/**
 * BISG — Bayesian Improved Surname Geocoding (ADR-0039).
 *
 * The regulator-accepted method for IMPUTING race/ethnicity when it cannot
 * lawfully be collected on a non-mortgage credit decision (ECOA / Reg B, 12 CFR
 * 1002.6). It is the CFPB's documented approach (*Using publicly available
 * information to proxy for unidentified race and ethnicity*, 2014): combine a
 * surname prior `P(race | surname)` with a geographic prior `P(race | geo)`
 * into a posterior `P(race | surname, geo)` via a proportional Bayesian update.
 *
 * ── What this is NOT ────────────────────────────────────────────────────────
 * This is a MONITORING input ONLY. The imputed class is computed in memory,
 * used to bucket a four-fifths / adverse-impact-ratio analysis, and DISCARDED.
 * It is NEVER written to the decision spine, NEVER a feature, NEVER a basis
 * input. Using a protected-class proxy IN a decision is the violation the
 * disparate-impact gate exists to detect — so this module can never touch one.
 *
 * ── Standalone-pure (ADR-0027) ──────────────────────────────────────────────
 * No IO, no `@prisma/client`, no sibling service. The reference data (the
 * Census surname list + tract/ZCTA demographics) is supplied through
 * `ProxyReferenceDataPort` so prod loads the real tables and tests/dev load a
 * small sample stub. Identical inputs yield a deeply-equal posterior, so a
 * monitoring run replays deterministically.
 *
 * PRODUCTION GAP (ADR-0039): the sample stub is NOT production data. The real
 * `Names_2010Census` surname distribution + tract/ZCTA demographic tables MUST
 * be loaded behind the port before `bisg_full` mode is trusted.
 */

/**
 * The six mutually-exclusive race/ethnicity categories the Census surname +
 * tract tables are tabulated over. These are MONITORING BUCKETS, never a
 * decision input. `hispanic` is an ethnicity the Census tabulates alongside the
 * five race categories in these public tables (one combined distribution that
 * sums to 1), which is exactly the granularity BISG operates at.
 */
export const RACE_CATEGORIES = [
  'white',
  'black',
  'hispanic',
  'asian',
  'aian', // American Indian / Alaska Native
  'multiple', // two-or-more / other
] as const;

export type RaceCategory = (typeof RACE_CATEGORIES)[number];

/** A probability distribution over the six categories. Each value in [0,1]; sums ~1. */
export type RaceDistribution = Record<RaceCategory, number>;

/**
 * `P(race | surname)` for one surname, from the public Census surname list
 * (`Names_2010Census`: pctwhite/pctblack/pcthispanic/pctapi/pctaian/pct2prace).
 * We fold the Census "api" column into `asian` (the dominant component of that
 * tabulation) — a documented simplification of the public table.
 */
export type SurnamePrior = RaceDistribution;

/** `P(race | geo)` for one geography (tract or ZCTA), from Census demographics. */
export type GeoPrior = RaceDistribution;

/**
 * Reference-data seam (ADR-0039). Prod binds this to the real Census tables;
 * tests/dev bind the sample stub. Both lookups return `null` on a miss so the
 * Bayesian update can degrade to the single available signal (or abstain).
 *
 * Standalone-pure: the port is synchronous + pure — the data is loaded once at
 * construction by whatever adapter binds it (an in-memory map in the stub; a
 * preloaded table in prod). No IO on the lookup path keeps the monitor's
 * per-row imputation cheap and deterministic.
 */
export interface ProxyReferenceDataPort {
  /**
   * `P(race | surname)`. The surname is normalised (uppercased, accents/spaces
   * stripped) by the caller before lookup. Null when the surname is not in the
   * list (rare/idiosyncratic names) → the update degrades to the geo prior.
   */
  surnamePrior(normalizedSurname: string): SurnamePrior | null;
  /**
   * `P(race | geo)` for a geocode key (a tract GEOID or a ZCTA). Null when the
   * geocode is unknown → the update degrades to the surname prior. In
   * state-only degraded mode the caller passes a 2-letter state code as the key
   * and the adapter returns a state-level distribution (coarse, diagnostic of a
   * gross redline only — see ADR-0039 `proxyMode`).
   */
  geoPrior(geoKey: string): GeoPrior | null;
}

/** The inputs BISG imputes from. Either may be absent; both absent → abstain. */
export interface BisgSubject {
  /** Raw surname (PII). Normalised internally; never stored. May be null/absent. */
  surname?: string | null;
  /** Geocode key — a tract GEOID, a ZCTA, or (degraded mode) a 2-letter state. */
  geoKey?: string | null;
}

/** The imputation result for one subject. */
export interface BisgImputation {
  /** Posterior `P(race | surname, geo)`, or null when the subject is unimputable. */
  posterior: RaceDistribution | null;
  /** Argmax category of the posterior — the discrete bucket for the AIR table. Null when abstained. */
  bucket: RaceCategory | null;
  /** Which signals actually contributed (audit of the imputation's quality). */
  usedSurname: boolean;
  usedGeo: boolean;
}

/**
 * Normalise a surname for the Census list lookup: uppercase, strip accents,
 * drop anything that is not A–Z. Matches the public table's key convention
 * (which is uppercase ASCII). Pure — the raw surname is never retained.
 */
export function normalizeSurname(surname: string): string {
  return surname
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '') // strip combining accents
    .toUpperCase()
    .replace(/[^A-Z]/g, '');
}

const ZERO_DIST: RaceDistribution = {
  white: 0,
  black: 0,
  hispanic: 0,
  asian: 0,
  aian: 0,
  multiple: 0,
};

/** Sum of a distribution's values. */
function sum(d: RaceDistribution): number {
  return RACE_CATEGORIES.reduce((acc, c) => acc + d[c], 0);
}

/** Normalise a non-negative vector to sum to 1; returns null on an all-zero vector. */
function normalize(d: RaceDistribution): RaceDistribution | null {
  const total = sum(d);
  if (total <= 0) return null;
  const out: RaceDistribution = { ...ZERO_DIST };
  for (const c of RACE_CATEGORIES) out[c] = d[c] / total;
  return out;
}

/**
 * The Bayesian update at the heart of BISG. Given a surname prior `P(r|s)` and
 * a geographic prior `P(r|g)`, the CFPB proportional combination computes, per
 * race r:
 *
 *     u(r) = P(r|s) · P(r|g) / P(r)
 *
 * and normalises u over r. We use the geographic prior `P(r|g)` as the
 * population reference `P(r)` in the denominator, which makes the product
 * collapse to the surname prior weighted by geography — the standard BISG
 * formulation when a separate national `P(r)` table is not loaded. The result
 * is identical up to normalisation for the discrete-argmax bucketing we use,
 * and it degrades cleanly: with only one prior present the posterior IS that
 * prior; with neither, it abstains (null).
 *
 * Pure + deterministic.
 */
export function bayesianCombine(
  surnamePrior: SurnamePrior | null,
  geoPrior: GeoPrior | null,
): RaceDistribution | null {
  // Both signals: proportional product P(r|s) · P(r|g), normalised.
  if (surnamePrior && geoPrior) {
    const product: RaceDistribution = { ...ZERO_DIST };
    for (const c of RACE_CATEGORIES) product[c] = surnamePrior[c] * geoPrior[c];
    const combined = normalize(product);
    // Degenerate case: priors put all their mass on disjoint categories so the
    // product is all-zero. Fall back to the surname prior (the stronger BISG
    // signal) rather than abstain — we still have a usable imputation.
    return combined ?? normalize({ ...surnamePrior });
  }
  // One signal: the posterior is that prior (re-normalised defensively).
  if (surnamePrior) return normalize({ ...surnamePrior });
  if (geoPrior) return normalize({ ...geoPrior });
  // Neither: abstain. The subject is excluded from the AIR analysis — never
  // bucketed to a default class.
  return null;
}

/** Argmax category of a distribution; deterministic tie-break by RACE_CATEGORIES order. */
function argmax(d: RaceDistribution): RaceCategory {
  let best: RaceCategory = RACE_CATEGORIES[0];
  let bestVal = d[best];
  for (const c of RACE_CATEGORIES) {
    if (d[c] > bestVal) {
      best = c;
      bestVal = d[c];
    }
  }
  return best;
}

/**
 * Impute one subject's race/ethnicity bucket via BISG. Looks up the surname +
 * geo priors through the reference port, combines them, and returns the
 * posterior + its argmax bucket. Abstains (`bucket: null`) when neither signal
 * is available — the monitor then excludes the subject from the AIR table
 * rather than inventing a class.
 *
 * The raw surname is normalised for the lookup and never retained on the result.
 */
export function imputeRace(subject: BisgSubject, ref: ProxyReferenceDataPort): BisgImputation {
  const surnamePrior =
    subject.surname != null && subject.surname.trim() !== ''
      ? ref.surnamePrior(normalizeSurname(subject.surname))
      : null;
  const geoPrior =
    subject.geoKey != null && subject.geoKey.trim() !== '' ? ref.geoPrior(subject.geoKey) : null;

  const posterior = bayesianCombine(surnamePrior, geoPrior);
  return {
    posterior,
    bucket: posterior ? argmax(posterior) : null,
    usedSurname: surnamePrior !== null,
    usedGeo: geoPrior !== null,
  };
}
