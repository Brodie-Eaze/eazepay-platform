import {
  RACE_CATEGORIES,
  normalizeSurname,
  type GeoPrior,
  type ProxyReferenceDataPort,
  type RaceDistribution,
  type SurnamePrior,
} from './bisg.js';

/**
 * Production BISG reference data (ADR-0043) — backed by the PUBLIC-DOMAIN U.S.
 * Census tables. This is the real counterpart to `SampleProxyReferenceData`.
 *
 * ── Standalone-pure (ADR-0027) ──────────────────────────────────────────────
 * This adapter holds two in-memory `Map`s and does NO IO: it is CONSTRUCTED from
 * already-parsed records that a non-pure loader (`census-reference-loader.ts`,
 * which lives outside the engine and owns the `fs`/object-storage read) hands it.
 * The lookup path is O(1) map gets — identical shape + cost to the sample stub —
 * so the monitor's per-row imputation is unchanged. Identical inputs yield a
 * deeply-equal posterior, so a monitoring run replays deterministically.
 *
 * ── What the data is ────────────────────────────────────────────────────────
 *   • surnames  — Census `Names_2010Census` (pctwhite/pctblack/pcthispanic/
 *                 pctapi/pctaian/pct2prace per surname). PUBLIC DOMAIN. The Census
 *                 "api" column folds into `asian` (the dominant component), exactly
 *                 as `bisg.ts` / the sample stub document.
 *   • geography — Census tract (or ZCTA) race/ethnicity demographics. PUBLIC
 *                 DOMAIN. Keyed by the GEOID (full BISG) and/or a 2-letter state
 *                 (state_only degraded mode), so the SAME adapter serves both
 *                 proxy modes — the monitor picks the key.
 *
 * These tables are population AGGREGATES, not individuals — they carry NO PII.
 * The PII (a consumer's actual surname + geocode) is resolved separately through
 * the sealed-path `ProxyInputResolver` (ADR-0039/0043), never here.
 */

/**
 * A parsed Census surname record, already split into the six BISG categories as
 * RAW shares (any non-negative scale — counts or percentages; normalised here).
 * The loader maps the documented Census columns onto this shape:
 *   pctwhite→white, pctblack→black, pcthispanic→hispanic, pctapi→asian,
 *   pctaian→aian, pct2prace→multiple.
 */
export interface CensusSurnameRecord {
  /** The surname AS PROVIDED by the Census file (uppercase ASCII). Normalised here. */
  name: string;
  white: number;
  black: number;
  hispanic: number;
  asian: number;
  aian: number;
  multiple: number;
}

/**
 * A parsed Census geography record (tract GEOID, ZCTA, or 2-letter state) with
 * the six-category race/ethnicity shares (counts or percentages; normalised here).
 */
export interface CensusGeoRecord {
  /** The geocode key — a tract GEOID, a ZCTA, or a 2-letter state code. */
  geoKey: string;
  white: number;
  black: number;
  hispanic: number;
  asian: number;
  aian: number;
  multiple: number;
}

/** Build a normalised six-category distribution from a record; null on all-zero. */
function toDistribution(rec: {
  white: number;
  black: number;
  hispanic: number;
  asian: number;
  aian: number;
  multiple: number;
}): RaceDistribution | null {
  const raw: RaceDistribution = {
    white: nonNeg(rec.white),
    black: nonNeg(rec.black),
    hispanic: nonNeg(rec.hispanic),
    asian: nonNeg(rec.asian),
    aian: nonNeg(rec.aian),
    multiple: nonNeg(rec.multiple),
  };
  const total = RACE_CATEGORIES.reduce((acc, c) => acc + raw[c], 0);
  if (total <= 0) return null;
  const out: RaceDistribution = { ...raw };
  for (const c of RACE_CATEGORIES) out[c] = raw[c] / total;
  return out;
}

/** Coerce a value to a finite, non-negative number (a malformed cell → 0). */
function nonNeg(n: number): number {
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * The production `ProxyReferenceDataPort` over the Census tables. Constructed
 * from parsed records (the loader owns the IO); pure on the lookup path.
 *
 * Rows whose six shares do not normalise (all-zero / malformed) are SKIPPED at
 * build time rather than stored as a degenerate prior — a degenerate surname
 * prior would silently distort every imputation that hits it. `size()` exposes
 * how many usable rows were loaded so the loader/provisioning step can assert a
 * sane load (e.g. the full surname list is ~150k rows; a tiny count means the
 * file path was wrong).
 */
export class CensusProxyReferenceData implements ProxyReferenceDataPort {
  private readonly surnames = new Map<string, SurnamePrior>();
  private readonly geos = new Map<string, GeoPrior>();

  constructor(
    surnameRecords: readonly CensusSurnameRecord[],
    geoRecords: readonly CensusGeoRecord[],
  ) {
    for (const rec of surnameRecords) {
      const dist = toDistribution(rec);
      if (!dist) continue; // skip degenerate rows — never store an all-zero prior
      const key = normalizeSurname(rec.name);
      if (key === '') continue;
      this.surnames.set(key, dist);
    }
    for (const rec of geoRecords) {
      const dist = toDistribution(rec);
      if (!dist) continue;
      const key = rec.geoKey.trim();
      if (key === '') continue;
      // Geo keys are exact (GEOID/ZCTA are already canonical; state codes are
      // upper-cased so a 'tx' file value matches a 'TX' lookup from the spine).
      this.geos.set(key.length === 2 ? key.toUpperCase() : key, dist);
    }
  }

  surnamePrior(normalizedSurname: string): SurnamePrior | null {
    return this.surnames.get(normalizedSurname) ?? null;
  }

  geoPrior(geoKey: string): GeoPrior | null {
    const key = geoKey.trim();
    const direct = this.geos.get(key);
    if (direct) return direct;
    // A 2-letter state key from the spine may be lower-cased; try upper-cased.
    return key.length === 2 ? (this.geos.get(key.toUpperCase()) ?? null) : null;
  }

  /** Number of usable (normalised) surname / geo rows loaded — a load-sanity probe. */
  size(): { surnames: number; geos: number } {
    return { surnames: this.surnames.size, geos: this.geos.size };
  }
}
