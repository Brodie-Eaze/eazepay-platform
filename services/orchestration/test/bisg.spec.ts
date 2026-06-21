import { describe, expect, it } from 'vitest';
import {
  RACE_CATEGORIES,
  SampleProxyReferenceData,
  bayesianCombine,
  imputeRace,
  normalizeSurname,
  type RaceDistribution,
  type SurnamePrior,
} from '../src/decision/engine/index.js';

/**
 * BISG machinery (ADR-0039). The monitoring-only protected-class proxy. These
 * assert the imputation math + degradation behaviour against the SAMPLE
 * reference (NOT production Census data — see bisg-sample-reference.ts).
 */

const ref = new SampleProxyReferenceData();

function sumDist(d: RaceDistribution): number {
  return RACE_CATEGORIES.reduce((acc, c) => acc + d[c], 0);
}

describe('normalizeSurname', () => {
  it('uppercases, strips accents and non-letters', () => {
    expect(normalizeSurname("O'Brien")).toBe('OBRIEN');
    expect(normalizeSurname('garcía')).toBe('GARCIA');
    expect(normalizeSurname('  Nguyen-Tran ')).toBe('NGUYENTRAN');
  });
});

describe('bayesianCombine', () => {
  it('returns null when neither prior is present (abstain — never invents a class)', () => {
    expect(bayesianCombine(null, null)).toBeNull();
  });

  it('degrades to the single available prior (re-normalised to sum 1)', () => {
    const surname = ref.surnamePrior('GARCIA');
    expect(surname).not.toBeNull();
    const out = bayesianCombine(surname, null);
    expect(out).not.toBeNull();
    expect(sumDist(out as RaceDistribution)).toBeCloseTo(1, 6);
  });

  it('combines two priors proportionally and normalises to sum 1', () => {
    const surname = ref.surnamePrior('SMITH');
    const geo = ref.geoPrior('GA');
    const out = bayesianCombine(surname, geo);
    expect(out).not.toBeNull();
    expect(sumDist(out as RaceDistribution)).toBeCloseTo(1, 6);
  });

  it('falls back to the surname prior when priors put mass on disjoint categories', () => {
    // Surname all-white, geo all-black → zero product. Must not abstain; falls
    // back to the (stronger) surname signal rather than dropping the subject.
    const allWhite: SurnamePrior = {
      white: 1,
      black: 0,
      hispanic: 0,
      asian: 0,
      aian: 0,
      multiple: 0,
    };
    const allBlack: RaceDistribution = {
      white: 0,
      black: 1,
      hispanic: 0,
      asian: 0,
      aian: 0,
      multiple: 0,
    };
    const out = bayesianCombine(allWhite, allBlack);
    expect(out).not.toBeNull();
    expect((out as RaceDistribution).white).toBe(1);
  });

  it('is deterministic — identical inputs yield a deeply-equal posterior', () => {
    const a = bayesianCombine(ref.surnamePrior('NGUYEN'), ref.geoPrior('CA'));
    const b = bayesianCombine(ref.surnamePrior('NGUYEN'), ref.geoPrior('CA'));
    expect(a).toEqual(b);
  });
});

describe('imputeRace', () => {
  it('imputes a bucket combining surname + geo, honouring the dominant surname signal', () => {
    // GARCIA strongly skews hispanic; combined with any geo the argmax stays hispanic.
    const out = imputeRace({ surname: 'Garcia', geoKey: 'TX' }, ref);
    expect(out.usedSurname).toBe(true);
    expect(out.usedGeo).toBe(true);
    expect(out.bucket).toBe('hispanic');
  });

  it('degrades to state-only (geo) when surname is absent — the monitor degraded path', () => {
    const out = imputeRace({ surname: null, geoKey: 'GA' }, ref);
    expect(out.usedSurname).toBe(false);
    expect(out.usedGeo).toBe(true);
    expect(out.bucket).not.toBeNull();
  });

  it('degrades to surname-only when geo is unknown', () => {
    const out = imputeRace({ surname: 'Nguyen', geoKey: 'ZZ_unknown' }, ref);
    expect(out.usedSurname).toBe(true);
    expect(out.usedGeo).toBe(false);
    expect(out.bucket).toBe('asian');
  });

  it('ABSTAINS (bucket null) when neither signal resolves — excluded from AIR, never defaulted', () => {
    const out = imputeRace({ surname: 'Zzqxq_no_match', geoKey: 'ZZ_unknown' }, ref);
    expect(out.usedSurname).toBe(false);
    expect(out.usedGeo).toBe(false);
    expect(out.posterior).toBeNull();
    expect(out.bucket).toBeNull();
  });
});
