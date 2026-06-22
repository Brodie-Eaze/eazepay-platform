import { readFile } from 'node:fs/promises';
import {
  CensusProxyReferenceData,
  type CensusGeoRecord,
  type CensusSurnameRecord,
} from './engine/census-proxy-reference.js';

/**
 * Census BISG reference LOADER (ADR-0043) — the IO boundary.
 *
 * The pure `CensusProxyReferenceData` adapter (in `engine/`, ADR-0027) does NO
 * IO; it is constructed from parsed records. THIS module owns the `fs` read +
 * CSV parse so the engine stays standalone-pure. It is NOT imported by the
 * decision hot path — only by the production wiring that wants `bisg_full`.
 *
 * ── The data is PUBLIC DOMAIN + NOT committed (clean-repo rail) ──────────────
 * The ~150k-row 2010 Census Surname List + the tract/ZCTA demographics are
 * public-domain U.S. Census works, fetched at provisioning time to a configured
 * path (see `scripts/provision-census-bisg.sh`) and read from there — NEVER
 * committed to git. Only a tiny representative fixture lives in the repo
 * (`test/fixtures/census-bisg-sample.csv`) to exercise this parser + the adapter
 * in CI. The files carry NO PII (population aggregates, not individuals).
 *
 * ── CSV shape (documented Census columns) ───────────────────────────────────
 * Surname file — header row with (at least) these columns, case-insensitive:
 *   name, pctwhite, pctblack, pcthispanic, pctapi, pctaian, pct2prace
 *   (the Census `pctapi` column folds into `asian`; suppressed "(S)" cells → 0)
 * Geo file — header row with:
 *   geokey, white, black, hispanic, asian, aian, multiple
 *   (geokey = tract GEOID, ZCTA, or a 2-letter state for the degraded mode)
 *
 * The parser is split out (string → records) from the file read so it is unit-
 * testable on an in-memory fixture string with no disk dependency.
 */

/** Census "(S)" = suppressed small cell. Parse to 0; never NaN. */
function parseShare(raw: string | undefined): number {
  if (raw === undefined) return 0;
  const t = raw.trim();
  if (t === '' || t === '(S)') return 0;
  const n = Number(t);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/** Split one CSV line on commas. The Census files are simple comma-delimited, no quoted commas. */
function splitCsvLine(line: string): string[] {
  return line.split(',').map((c) => c.trim());
}

/** Build a header→index map (lower-cased) from the first non-empty CSV line. */
function headerIndex(headerLine: string | undefined): Map<string, number> {
  const idx = new Map<string, number>();
  if (headerLine === undefined) return idx;
  splitCsvLine(headerLine).forEach((col, i) => idx.set(col.toLowerCase(), i));
  return idx;
}

/** Read non-empty, non-comment lines from CSV text. */
function dataLines(csv: string): string[] {
  return csv
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== '' && !l.startsWith('#'));
}

/**
 * Parse the Census surname CSV (string → records). Pure + testable. Maps the
 * documented `pct*` columns onto the six BISG categories (`pctapi`→asian). Rows
 * missing the name column are skipped.
 */
export function parseCensusSurnameCsv(csv: string): CensusSurnameRecord[] {
  const lines = dataLines(csv);
  if (lines.length < 2) return [];
  const h = headerIndex(lines[0]);
  const col = (cells: string[], key: string): string | undefined => {
    const i = h.get(key);
    return i === undefined ? undefined : cells[i];
  };
  const out: CensusSurnameRecord[] = [];
  for (const line of lines.slice(1)) {
    const cells = splitCsvLine(line);
    const nameRaw = col(cells, 'name');
    const name = nameRaw?.trim() ?? '';
    if (name === '') continue;
    out.push({
      name,
      white: parseShare(col(cells, 'pctwhite')),
      black: parseShare(col(cells, 'pctblack')),
      hispanic: parseShare(col(cells, 'pcthispanic')),
      asian: parseShare(col(cells, 'pctapi')),
      aian: parseShare(col(cells, 'pctaian')),
      multiple: parseShare(col(cells, 'pct2prace')),
    });
  }
  return out;
}

/**
 * Parse the Census geography CSV (string → records). Pure + testable. Expects a
 * `geokey` column + the six category columns. Rows missing the key are skipped.
 */
export function parseCensusGeoCsv(csv: string): CensusGeoRecord[] {
  const lines = dataLines(csv);
  if (lines.length < 2) return [];
  const h = headerIndex(lines[0]);
  const col = (cells: string[], key: string): string | undefined => {
    const i = h.get(key);
    return i === undefined ? undefined : cells[i];
  };
  const out: CensusGeoRecord[] = [];
  for (const line of lines.slice(1)) {
    const cells = splitCsvLine(line);
    const geoKeyRaw = col(cells, 'geokey');
    const geoKey = geoKeyRaw?.trim() ?? '';
    if (geoKey === '') continue;
    out.push({
      geoKey,
      white: parseShare(col(cells, 'white')),
      black: parseShare(col(cells, 'black')),
      hispanic: parseShare(col(cells, 'hispanic')),
      asian: parseShare(col(cells, 'asian')),
      aian: parseShare(col(cells, 'aian')),
      multiple: parseShare(col(cells, 'multiple')),
    });
  }
  return out;
}

export interface CensusReferencePaths {
  /** Path to the Census surname CSV (e.g. `$CENSUS_SURNAME_PATH`). */
  surnamePath: string;
  /** Path to the Census tract/ZCTA/state geography CSV (e.g. `$CENSUS_GEO_PATH`). */
  geoPath: string;
}

/**
 * Load the production `CensusProxyReferenceData` from the configured file paths.
 * The ONLY IO entrypoint. Production wiring calls this once at startup and binds
 * the result to `PROXY_REFERENCE_DATA_PORT` to flip the monitor to `bisg_full`.
 *
 * Throws if a file is unreadable or yields zero usable surname rows — a silent
 * empty load would degrade BISG to geo-only without any signal, which is exactly
 * the kind of invisible degradation ADR-0039 forbids.
 */
export async function loadCensusProxyReferenceData(
  paths: CensusReferencePaths,
): Promise<CensusProxyReferenceData> {
  const [surnameCsv, geoCsv] = await Promise.all([
    readFile(paths.surnamePath, 'utf8'),
    readFile(paths.geoPath, 'utf8'),
  ]);
  const ref = new CensusProxyReferenceData(
    parseCensusSurnameCsv(surnameCsv),
    parseCensusGeoCsv(geoCsv),
  );
  const { surnames } = ref.size();
  if (surnames === 0) {
    throw new Error(
      `census BISG load produced 0 usable surname rows from ${paths.surnamePath} — check the file path + columns`,
    );
  }
  return ref;
}
