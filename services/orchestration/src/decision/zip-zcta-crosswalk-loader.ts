import { readFile } from 'node:fs/promises';
import { ZipZctaCrosswalk, type ZipZctaRecord } from './engine/zip-zcta-crosswalk.js';

/**
 * ZIP→ZCTA crosswalk LOADER (ADR-0043) — the IO boundary.
 *
 * The pure `ZipZctaCrosswalk` adapter (in `engine/`, ADR-0027) does NO IO; it is
 * constructed from parsed records. THIS module owns the `fs` read + CSV parse so
 * the engine stays standalone-pure. It is NOT imported by the decision hot path —
 * only by the production wiring that wants a correct `bisg_full` geo key.
 *
 * ── The data is PUBLIC DOMAIN + NOT committed (clean-repo rail) ──────────────
 * The ~40k-row ZIP↔ZCTA crosswalk is a public-domain U.S. Census / HUD work,
 * fetched at provisioning time to a configured path (see
 * `scripts/provision-census-bisg.sh`) and read from there — NEVER committed to
 * git. Only a tiny representative fixture lives in the repo
 * (`test/fixtures/zip-zcta-sample.csv`) to exercise this parser + the adapter in
 * CI. The file carries NO PII (it is a geographic key map, not individuals).
 *
 * ── CSV shape (documented columns, case-insensitive) ────────────────────────
 *   zip, zcta
 * (The Census/HUD crosswalk ships extra columns — e.g. a ZIP-to-ZCTA name or
 * residential-ratio. We read only `zip` + `zcta`; extra columns are ignored.)
 *
 * The parser is split out (string → records) from the file read so it is unit-
 * testable on an in-memory fixture string with no disk dependency.
 */

/** Split one CSV line on commas. The crosswalk is simple comma-delimited, no quoted commas. */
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
 * Parse the ZIP→ZCTA crosswalk CSV (string → records). Pure + testable. Expects a
 * `zip` column and a `zcta` column. Rows missing either are skipped.
 */
export function parseZipZctaCsv(csv: string): ZipZctaRecord[] {
  const lines = dataLines(csv);
  if (lines.length < 2) return [];
  const h = headerIndex(lines[0]);
  const col = (cells: string[], key: string): string | undefined => {
    const i = h.get(key);
    return i === undefined ? undefined : cells[i];
  };
  const out: ZipZctaRecord[] = [];
  for (const line of lines.slice(1)) {
    const cells = splitCsvLine(line);
    const zip = col(cells, 'zip')?.trim() ?? '';
    const zcta = col(cells, 'zcta')?.trim() ?? '';
    if (zip === '' || zcta === '') continue;
    out.push({ zip, zcta });
  }
  return out;
}

export interface ZipZctaCrosswalkPaths {
  /** Path to the ZIP→ZCTA crosswalk CSV (e.g. `$ZIP_ZCTA_CROSSWALK_PATH`). */
  crosswalkPath: string;
}

/**
 * Load the production `ZipZctaCrosswalk` from the configured file path. The ONLY
 * IO entrypoint. Production wiring calls this once at startup and hands it to the
 * sealed-path resolver so the BISG geo key matches the demographic reference.
 *
 * Throws if the file is unreadable or yields zero usable rows — a silent empty
 * load would make EVERY ZIP miss the crosswalk and degrade BISG to surname-only
 * with no signal, which is exactly the invisible degradation ADR-0039/0043 forbid.
 */
export async function loadZipZctaCrosswalk(
  paths: ZipZctaCrosswalkPaths,
): Promise<ZipZctaCrosswalk> {
  const csv = await readFile(paths.crosswalkPath, 'utf8');
  const crosswalk = new ZipZctaCrosswalk(parseZipZctaCsv(csv));
  if (crosswalk.size() === 0) {
    throw new Error(
      `ZIP→ZCTA crosswalk load produced 0 usable rows from ${paths.crosswalkPath} — check the file path + columns (expected zip,zcta)`,
    );
  }
  return crosswalk;
}
