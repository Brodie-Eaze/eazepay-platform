import { describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  CensusProxyReferenceData,
  ZipZctaCrosswalk,
  imputeRace,
  normalizeZip,
} from '../src/decision/engine/index.js';
import {
  loadZipZctaCrosswalk,
  parseZipZctaCsv,
} from '../src/decision/zip-zcta-crosswalk-loader.js';
import { parseCensusGeoCsv } from '../src/decision/census-reference-loader.js';

/**
 * ZIP→ZCTA crosswalk (ADR-0043) — the fix for the BISG geo-key mismatch. A
 * consumer address carries a USPS 5-digit ZIP, but the demographic reference is
 * keyed by ZCTA; without this mapping the geo prior silently drops out. Exercises
 * the pure normaliser, the pure adapter, the IO loader over the committed fixture,
 * and the end-to-end ZIP → ZCTA → geoPrior wiring.
 */

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');
const CROSSWALK_FIXTURE = join(FIXTURES, 'zip-zcta-sample.csv');
const GEO_FIXTURE = join(FIXTURES, 'census-bisg-sample.geo.csv');

describe('normalizeZip', () => {
  it('keeps a clean 5-digit ZIP', () => {
    expect(normalizeZip('78201')).toBe('78201');
  });
  it('strips a ZIP+4 suffix down to the 5-digit key', () => {
    expect(normalizeZip('78201-6789')).toBe('78201');
  });
  it('strips non-digits and takes the first five', () => {
    expect(normalizeZip(' 78201 ')).toBe('78201');
  });
  it('returns empty on fewer than five digits (a miss, never a bad key)', () => {
    expect(normalizeZip('782')).toBe('');
    expect(normalizeZip('')).toBe('');
  });
});

describe('parseZipZctaCsv', () => {
  it('parses zip + zcta columns and ignores comments + blank rows', () => {
    const csv = ['# a comment', 'zip,zcta', '78201,48201_tract_a', ',missing_zip', '90011,'].join(
      '\n',
    );
    const recs = parseZipZctaCsv(csv);
    expect(recs).toEqual([{ zip: '78201', zcta: '48201_tract_a' }]);
  });
});

describe('ZipZctaCrosswalk', () => {
  it('maps a ZIP (incl. ZIP+4) to its ZCTA, null on a miss', () => {
    const xwalk = new ZipZctaCrosswalk([{ zip: '78201', zcta: '48201_tract_a' }]);
    expect(xwalk.zctaForZip('78201')).toBe('48201_tract_a');
    expect(xwalk.zctaForZip('78201-1234')).toBe('48201_tract_a'); // +4 normalised
    expect(xwalk.zctaForZip('00000')).toBeNull(); // unmapped (e.g. PO-box ZIP)
    expect(xwalk.size()).toBe(1);
  });

  it('skips degenerate rows (blank zip or blank zcta)', () => {
    const xwalk = new ZipZctaCrosswalk([
      { zip: '', zcta: 'x' },
      { zip: '78201', zcta: '' },
    ]);
    expect(xwalk.size()).toBe(0);
  });
});

describe('loadZipZctaCrosswalk (IO)', () => {
  it('loads the committed fixture and resolves ZIP → ZCTA', async () => {
    const xwalk = await loadZipZctaCrosswalk({ crosswalkPath: CROSSWALK_FIXTURE });
    expect(xwalk.size()).toBeGreaterThanOrEqual(2);
    expect(xwalk.zctaForZip('78201')).toBe('48201_tract_a');
  });

  it('throws on a 0-row file (no silent degradation)', async () => {
    // The geo fixture has no `zip`/`zcta` columns → 0 usable rows → must throw.
    await expect(loadZipZctaCrosswalk({ crosswalkPath: GEO_FIXTURE })).rejects.toThrow(
      /0 usable rows/,
    );
  });
});

describe('end-to-end: ZIP → ZCTA → geoPrior (the bug this fixes)', () => {
  it('a raw ZIP MISSES the ZCTA-keyed reference, but the crosswalked ZCTA HITS', async () => {
    const xwalk = await loadZipZctaCrosswalk({ crosswalkPath: CROSSWALK_FIXTURE });
    const geoRef = new CensusProxyReferenceData(
      [{ name: 'GARCIA', white: 5, black: 1, hispanic: 92, asian: 1, aian: 0, multiple: 1 }],
      parseCensusGeoCsv(
        ['geokey,white,black,hispanic,asian,aian,multiple', '48201_tract_a,20,10,65,3,1,1'].join(
          '\n',
        ),
      ),
    );

    // BEFORE the fix: the resolver handed the raw ZIP '78201' to geoPrior — a miss.
    expect(geoRef.geoPrior('78201')).toBeNull();

    // AFTER the fix: ZIP → ZCTA via the crosswalk, then geoPrior on the ZCTA — a hit.
    const zcta = xwalk.zctaForZip('78201');
    expect(zcta).toBe('48201_tract_a');
    expect(geoRef.geoPrior(zcta as string)).not.toBeNull();

    // And the full BISG imputation now uses BOTH signals (not surname-only).
    const imp = imputeRace({ surname: 'Garcia', geoKey: zcta }, geoRef);
    expect(imp.usedSurname).toBe(true);
    expect(imp.usedGeo).toBe(true);
    expect(imp.bucket).toBe('hispanic');
  });
});
