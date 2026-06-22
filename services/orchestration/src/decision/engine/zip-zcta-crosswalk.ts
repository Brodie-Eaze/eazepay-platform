/**
 * ZIP → ZCTA crosswalk (ADR-0043) — closes the BISG geo-key mismatch.
 *
 * ── The bug this fixes ──────────────────────────────────────────────────────
 * Consumer addresses carry a USPS 5-digit ZIP code (`ConsumerProfile` PII blob,
 * `address.zip`). But the Census demographic reference (`CensusProxyReferenceData`,
 * the geo prior `P(race | geo)`) is keyed by ZCTA / tract GEOID, NOT by ZIP code.
 *
 * A USPS ZIP is an operational delivery-route identifier; a ZCTA (ZIP Code
 * Tabulation Area) is the Census's *areal* approximation of it. They are NOT the
 * same key space: many ZIPs (PO-box-only, point/unique ZIPs, military) have no
 * ZCTA at all, and even where they overlap the numeric strings differ. Feeding a
 * raw ZIP into `geoPrior(zip)` therefore MISSES for a large fraction of ZIPs and
 * returns `null` — which makes BISG silently drop the geographic signal and
 * degrade `bisg_full` toward surname-only, biasing the disparate-impact verdict.
 * That silent degradation is exactly what ADR-0039/0043 forbid.
 *
 * This adapter maps a 5-digit ZIP to its ZCTA so the resolver hands the monitor a
 * geo key the reference data is actually keyed by, AND exposes counts so the
 * resolver can emit a geo-match-rate gauge + alert when the hit rate is low —
 * making the degradation VISIBLE instead of silent.
 *
 * ── Standalone-pure (ADR-0027) ──────────────────────────────────────────────
 * Holds one in-memory `Map` and does NO IO; it is CONSTRUCTED from already-parsed
 * records that a non-pure loader (`zip-zcta-crosswalk-loader.ts`, which owns the
 * `fs` read) hands it. The lookup is an O(1) map get. Identical shape + cost to
 * the surname/geo adapters.
 *
 * ── The data is PUBLIC DOMAIN + NOT committed ───────────────────────────────
 * The crosswalk is a public-domain U.S. Census / HUD ZIP↔ZCTA table (~40k rows).
 * It carries NO PII (it is a geographic key map, not individuals). It is fetched
 * at provisioning time to a configured path and read from there — NEVER committed.
 * Only a tiny representative fixture lives in the repo to exercise this in CI.
 */

/** A parsed crosswalk record: one USPS 5-digit ZIP and the ZCTA it maps to. */
export interface ZipZctaRecord {
  /** USPS 5-digit ZIP code (the key the consumer address carries). */
  zip: string;
  /** The Census ZCTA the ZIP maps to (the key the demographic reference uses). */
  zcta: string;
}

/**
 * Normalise a raw address ZIP to a 5-digit crosswalk key. The PII schema allows
 * ZIP+4 (`12345-6789`); the crosswalk is keyed by the 5-digit ZIP, so we strip
 * any +4 suffix and any non-digit, then take the first five digits. Returns '' on
 * anything that does not yield five digits (the caller then treats it as a miss).
 */
export function normalizeZip(rawZip: string): string {
  const digits = rawZip.replace(/\D/g, '');
  return digits.length >= 5 ? digits.slice(0, 5) : '';
}

/**
 * The in-memory ZIP→ZCTA crosswalk. Constructed from parsed records (the loader
 * owns the IO); pure on the lookup path.
 *
 * Rows with a blank ZIP or blank ZCTA are SKIPPED at build time rather than
 * stored as a degenerate mapping. `size()` exposes how many usable rows were
 * loaded so the loader/provisioning step can assert a sane load (the full table
 * is ~40k rows; a tiny count means the file path/columns were wrong).
 */
export class ZipZctaCrosswalk {
  private readonly map = new Map<string, string>();

  constructor(records: readonly ZipZctaRecord[]) {
    for (const rec of records) {
      const zip = normalizeZip(rec.zip);
      const zcta = rec.zcta.trim();
      if (zip === '' || zcta === '') continue; // never store a degenerate mapping
      this.map.set(zip, zcta);
    }
  }

  /**
   * Map a (possibly ZIP+4) address ZIP to its ZCTA, or null on a miss. A miss is
   * a real signal — the caller counts it toward the geo-match-rate gauge — NOT a
   * silent degradation.
   */
  zctaForZip(rawZip: string): string | null {
    const zip = normalizeZip(rawZip);
    if (zip === '') return null;
    return this.map.get(zip) ?? null;
  }

  /** Number of usable ZIP→ZCTA rows loaded — a load-sanity probe. */
  size(): number {
    return this.map.size;
  }
}
