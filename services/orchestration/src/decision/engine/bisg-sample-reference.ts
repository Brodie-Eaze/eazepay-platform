import {
  RACE_CATEGORIES,
  normalizeSurname,
  type GeoPrior,
  type ProxyReferenceDataPort,
  type RaceCategory,
  type RaceDistribution,
  type SurnamePrior,
} from './bisg.js';

/**
 * SAMPLE BISG reference data (ADR-0039) — NOT PRODUCTION DATA.
 *
 * A tiny, hand-authored stand-in for the public Census reference tables, built
 * ONLY to exercise the BISG machinery + the monitor spec without a database. It
 * holds a handful of representative surnames and geographies whose distributions
 * are plausible-but-illustrative, not authoritative.
 *
 * ⛔ PRODUCTION: load the real public tables before trusting `bisg_full` mode:
 *   • surnames  — Census `Names_2010Census` (pctwhite/pctblack/pcthispanic/
 *                 pctapi/pctaian/pct2prace per surname).
 *   • geography — Census tract (or ZCTA) race/ethnicity demographics.
 * Bind a `ProxyReferenceDataPort` adapter over those tables in apps/api and the
 * monitor flips from `state_only` degraded mode to `bisg_full` automatically.
 *
 * Standalone-pure (ADR-0027): an in-memory map, no IO.
 */

/** Build a normalised six-category distribution from a partial spec (rest → 0, then normalised). */
function dist(spec: Partial<RaceDistribution>): RaceDistribution {
  const raw: RaceDistribution = {
    white: spec.white ?? 0,
    black: spec.black ?? 0,
    hispanic: spec.hispanic ?? 0,
    asian: spec.asian ?? 0,
    aian: spec.aian ?? 0,
    multiple: spec.multiple ?? 0,
  };
  const total = RACE_CATEGORIES.reduce((acc, c) => acc + raw[c], 0);
  if (total <= 0) return raw;
  const out = { ...raw };
  for (const c of RACE_CATEGORIES) out[c] = raw[c] / total;
  return out;
}

/**
 * Illustrative surname priors. Values are representative of the directional
 * skews the real Census table encodes (e.g. WASHINGTON skews Black, GARCIA
 * skews Hispanic, NGUYEN skews Asian) but are NOT the real percentages.
 */
const SAMPLE_SURNAMES: Record<string, SurnamePrior> = {
  SMITH: dist({ white: 70, black: 23, hispanic: 2, asian: 1, aian: 1, multiple: 3 }),
  JOHNSON: dist({ white: 60, black: 34, hispanic: 2, asian: 1, aian: 1, multiple: 2 }),
  WASHINGTON: dist({ white: 5, black: 90, hispanic: 2, asian: 0, aian: 1, multiple: 2 }),
  GARCIA: dist({ white: 5, black: 1, hispanic: 92, asian: 1, aian: 0, multiple: 1 }),
  RODRIGUEZ: dist({ white: 4, black: 1, hispanic: 93, asian: 1, aian: 0, multiple: 1 }),
  NGUYEN: dist({ white: 2, black: 1, hispanic: 1, asian: 95, aian: 0, multiple: 1 }),
  KIM: dist({ white: 3, black: 1, hispanic: 1, asian: 94, aian: 0, multiple: 1 }),
  BEGAY: dist({ white: 2, black: 0, hispanic: 3, asian: 0, aian: 93, multiple: 2 }),
  WILLIAMS: dist({ white: 46, black: 48, hispanic: 3, asian: 1, aian: 1, multiple: 1 }),
};

/**
 * Illustrative geographic priors. Keyed by BOTH a sample tract GEOID and a
 * 2-letter state, so the same stub serves `bisg_full` (tract) and `state_only`
 * (state) degraded mode. State-level distributions are deliberately coarse.
 */
const SAMPLE_GEO: Record<string, GeoPrior> = {
  // Sample tract GEOIDs (bisg_full path).
  '48201_tract_a': dist({ white: 20, black: 10, hispanic: 65, asian: 3, aian: 1, multiple: 1 }),
  '06037_tract_b': dist({ white: 30, black: 8, hispanic: 48, asian: 12, aian: 1, multiple: 1 }),
  '36061_tract_c': dist({ white: 55, black: 18, hispanic: 18, asian: 7, aian: 0, multiple: 2 }),

  // State-level (state_only degraded path). Coarse, diagnostic of a gross redline only.
  TX: dist({ white: 41, black: 12, hispanic: 40, asian: 5, aian: 1, multiple: 1 }),
  CA: dist({ white: 36, black: 6, hispanic: 39, asian: 15, aian: 1, multiple: 3 }),
  NY: dist({ white: 55, black: 16, hispanic: 19, asian: 8, aian: 1, multiple: 1 }),
  FL: dist({ white: 53, black: 16, hispanic: 26, asian: 3, aian: 1, multiple: 1 }),
  GA: dist({ white: 52, black: 32, hispanic: 10, asian: 4, aian: 1, multiple: 1 }),
  NC: dist({ white: 62, black: 21, hispanic: 10, asian: 3, aian: 2, multiple: 2 }),
  WA: dist({ white: 65, black: 4, hispanic: 13, asian: 9, aian: 2, multiple: 7 }),
  AZ: dist({ white: 54, black: 5, hispanic: 32, asian: 3, aian: 4, multiple: 2 }),
  IL: dist({ white: 60, black: 14, hispanic: 18, asian: 6, aian: 1, multiple: 1 }),
  OH: dist({ white: 78, black: 13, hispanic: 4, asian: 2, aian: 1, multiple: 2 }),
};

/**
 * The sample reference adapter — a pure in-memory `ProxyReferenceDataPort`.
 * Surname lookups normalise the key; geo lookups are exact on the provided key
 * (tract GEOID in full mode, 2-letter state in degraded mode).
 */
export class SampleProxyReferenceData implements ProxyReferenceDataPort {
  surnamePrior(normalizedSurname: string): SurnamePrior | null {
    return SAMPLE_SURNAMES[normalizedSurname] ?? null;
  }

  geoPrior(geoKey: string): GeoPrior | null {
    return SAMPLE_GEO[geoKey] ?? null;
  }
}

/** Test/diagnostic helper — the sample surname keys (already normalised). */
export const SAMPLE_SURNAME_KEYS: readonly string[] = Object.keys(SAMPLE_SURNAMES);

/** Test/diagnostic helper — assert a surname is in the sample list (normalised). */
export function sampleHasSurname(surname: string): boolean {
  return normalizeSurname(surname) in SAMPLE_SURNAMES;
}

/** Test/diagnostic helper — the dominant sample bucket for a surname, or null on a miss. */
export function sampleDominantBucket(surname: string): RaceCategory | null {
  const prior = SAMPLE_SURNAMES[normalizeSurname(surname)];
  if (!prior) return null;
  let best: RaceCategory = RACE_CATEGORIES[0];
  for (const c of RACE_CATEGORIES) if (prior[c] > prior[best]) best = c;
  return best;
}
