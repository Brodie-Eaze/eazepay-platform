import { describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  CensusProxyReferenceData,
  imputeRace,
  normalizeSurname,
} from '../src/decision/engine/index.js';
import {
  loadCensusProxyReferenceData,
  parseCensusGeoCsv,
  parseCensusSurnameCsv,
} from '../src/decision/census-reference-loader.js';

/**
 * Production Census BISG reference (ADR-0043). Exercises the pure parser, the
 * pure `CensusProxyReferenceData` adapter, and the IO loader over the COMMITTED
 * representative fixture (NOT production data). Proves `bisg_full` produces real
 * proxy probabilities and that the documented Census column shape parses.
 */

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');
const SURNAME_FIXTURE = join(FIXTURES, 'census-bisg-sample.surnames.csv');
const GEO_FIXTURE = join(FIXTURES, 'census-bisg-sample.geo.csv');

describe('parseCensusSurnameCsv', () => {
  it('maps the documented pct* columns onto the six BISG categories (pctapi→asian)', () => {
    const csv = [
      'name,pctwhite,pctblack,pcthispanic,pctapi,pctaian,pct2prace',
      'NGUYEN,1.43,0.39,1.34,95.62,(S),1.22',
    ].join('\n');
    const recs = parseCensusSurnameCsv(csv);
    expect(recs).toHaveLength(1);
    expect(recs[0].name).toBe('NGUYEN');
    expect(recs[0].asian).toBeCloseTo(95.62); // pctapi folded into asian
    expect(recs[0].aian).toBe(0); // "(S)" suppressed cell → 0
  });

  it('skips rows with no name + ignores comment lines', () => {
    const csv = [
      '# a comment',
      'name,pctwhite,pctblack,pcthispanic,pctapi,pctaian,pct2prace',
      ',1,1,1,1,1,1',
      'SMITH,70,23,2,1,1,3',
    ].join('\n');
    const recs = parseCensusSurnameCsv(csv);
    expect(recs.map((r) => r.name)).toEqual(['SMITH']);
  });
});

describe('parseCensusGeoCsv', () => {
  it('parses geokey + six category columns', () => {
    const csv = ['geokey,white,black,hispanic,asian,aian,multiple', 'TX,41,12,40,5,1,1'].join('\n');
    const recs = parseCensusGeoCsv(csv);
    expect(recs).toHaveLength(1);
    expect(recs[0].geoKey).toBe('TX');
    expect(recs[0].hispanic).toBe(40);
  });
});

describe('CensusProxyReferenceData', () => {
  it('normalises percentages to a probability distribution + serves lookups', () => {
    const ref = new CensusProxyReferenceData(
      [{ name: 'Garcia', white: 5, black: 1, hispanic: 92, asian: 1, aian: 0, multiple: 1 }],
      [{ geoKey: 'TX', white: 41, black: 12, hispanic: 40, asian: 5, aian: 1, multiple: 1 }],
    );
    const prior = ref.surnamePrior(normalizeSurname('Garcia'));
    expect(prior).not.toBeNull();
    const total = Object.values(prior as Record<string, number>).reduce((a, b) => a + b, 0);
    expect(total).toBeCloseTo(1); // normalised
    expect((prior as Record<string, number>).hispanic).toBeGreaterThan(0.8);
    expect(ref.geoPrior('TX')).not.toBeNull();
  });

  it('skips degenerate all-zero rows rather than storing a bad prior', () => {
    const ref = new CensusProxyReferenceData(
      [{ name: 'ZEROES', white: 0, black: 0, hispanic: 0, asian: 0, aian: 0, multiple: 0 }],
      [],
    );
    expect(ref.surnamePrior('ZEROES')).toBeNull();
    expect(ref.size().surnames).toBe(0);
  });

  it('matches a 2-letter state key case-insensitively from the spine', () => {
    const ref = new CensusProxyReferenceData(
      [],
      [{ geoKey: 'tx', white: 41, black: 12, hispanic: 40, asian: 5, aian: 1, multiple: 1 }],
    );
    expect(ref.geoPrior('TX')).not.toBeNull(); // stored lower, looked up upper
  });
});

describe('loadCensusProxyReferenceData (IO) — bisg_full proxy probabilities', () => {
  it('loads the committed fixture + imputes a real posterior (bisg_full path)', async () => {
    const ref = await loadCensusProxyReferenceData({
      surnamePath: SURNAME_FIXTURE,
      geoPath: GEO_FIXTURE,
    });
    expect(ref.size().surnames).toBeGreaterThanOrEqual(5);

    // A surname + tract together → a normalised posterior (the bisg_full shape).
    const imp = imputeRace({ surname: 'Garcia', geoKey: '48201_tract_a' }, ref);
    expect(imp.posterior).not.toBeNull();
    expect(imp.usedSurname).toBe(true);
    expect(imp.usedGeo).toBe(true);
    const total = Object.values(imp.posterior as Record<string, number>).reduce((a, b) => a + b, 0);
    expect(total).toBeCloseTo(1);
    expect(imp.bucket).toBe('hispanic'); // GARCIA in a heavily-Hispanic tract
  });

  it('throws on a path that yields zero surname rows (no silent degradation)', async () => {
    await expect(
      loadCensusProxyReferenceData({ surnamePath: GEO_FIXTURE, geoPath: GEO_FIXTURE }),
    ).rejects.toThrow(/0 usable surname rows/);
  });
});
