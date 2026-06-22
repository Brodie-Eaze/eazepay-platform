import { describe, expect, it } from 'vitest';
import {
  BRANDS,
  CONSUMER_TIERS,
  PREQUAL_FIELD_CLASSIFICATION,
  REG_B_REASON_CODES,
  canonicalPrequalSchema,
  decideRequestSchema,
  isIncludedLender,
  isRegBReasonCode,
  toCentsString,
  toWireRankedLender,
  type ExcludedLender,
  type IncludedLender,
} from '../src/decision/engine/index.js';

// applicationId must be a UUID (Fix 2 — non-UUID produces a confusing Postgres
// type-cast 500; a clear 400 is better UX and matches the DB column type).
const APPLICATION_ID = '3f6e4b1a-8c2d-4e9f-a012-5b7d3c1e8f90';

/**
 * A payload identical in shape to what the partner-portal posts today. Money
 * fields are string-of-integer cents on the wire (ADR-0012/ADR-0044).
 */
const validRequest = {
  applicationId: APPLICATION_ID,
  tier: 'B' as const,
  ficoBand: 720,
  dti: 0.32,
  openTradelines: 6,
  amountCents: '1000000',
  annualIncomeCents: '9600000',
  state: 'TX',
  brand: 'direct' as const,
};

describe('decideRequestSchema — /v1/decide request boundary', () => {
  it('accepts a well-formed portal payload and parses cents to number', () => {
    const parsed = decideRequestSchema.parse(validRequest);
    expect(parsed.applicationId).toBe(APPLICATION_ID);
    // Wire string → internal number (ADR-0044).
    expect(parsed.amountCents).toBe(1_000_000);
    expect(parsed.annualIncomeCents).toBe(9_600_000);
  });

  it('rejects a non-UUID applicationId', () => {
    expect(() =>
      decideRequestSchema.parse({ ...validRequest, applicationId: 'app_123' }),
    ).toThrow();
  });

  it('rejects amountCents above the program envelope max ($100k)', () => {
    expect(() => decideRequestSchema.parse({ ...validRequest, amountCents: '10000001' })).toThrow();
  });

  it('accepts a thin file (null fico / dti / tradelines)', () => {
    const r = decideRequestSchema.parse({
      ...validRequest,
      ficoBand: null,
      dti: null,
      openTradelines: null,
    });
    expect(r.ficoBand).toBeNull();
  });

  it('rejects an unknown field (strict boundary)', () => {
    expect(() => decideRequestSchema.parse({ ...validRequest, ssn: '000-00-0000' })).toThrow();
  });

  it('rejects a malformed state', () => {
    expect(() => decideRequestSchema.parse({ ...validRequest, state: 'Texas' })).toThrow();
  });

  it('rejects a tier outside A–D', () => {
    expect(() => decideRequestSchema.parse({ ...validRequest, tier: 'E' })).toThrow();
  });

  it('rejects dti outside 0..1', () => {
    expect(() => decideRequestSchema.parse({ ...validRequest, dti: 1.5 })).toThrow();
  });

  it('rejects a non-positive amount', () => {
    expect(() => decideRequestSchema.parse({ ...validRequest, amountCents: '0' })).toThrow();
  });

  describe('string-of-integer cents wire codec (ADR-0044)', () => {
    it('rejects a JSON number for a money field (must be a string)', () => {
      expect(
        decideRequestSchema.safeParse({ ...validRequest, amountCents: 1_000_000 }).success,
      ).toBe(false);
      expect(
        decideRequestSchema.safeParse({ ...validRequest, annualIncomeCents: 9_600_000 }).success,
      ).toBe(false);
    });

    it('rejects a decimal / exponent / signed / padded money string', () => {
      for (const bad of ['1000.00', '1e6', '+1000', ' 1000', '1000 ', '0x10', '', '1_000']) {
        expect(decideRequestSchema.safeParse({ ...validRequest, amountCents: bad }).success).toBe(
          false,
        );
      }
    });

    it('rejects a cents magnitude beyond Number.MAX_SAFE_INTEGER (no precision loss)', () => {
      // annualIncomeCents has no upper program bound, so this exercises the
      // codec's safe-integer guard rather than a business range check.
      const overflow = (BigInt(Number.MAX_SAFE_INTEGER) + 1n).toString();
      expect(
        decideRequestSchema.safeParse({ ...validRequest, annualIncomeCents: overflow }).success,
      ).toBe(false);
    });

    it('round-trips a large in-range amount with zero float drift', () => {
      // 99_999_99 cents = $99,999.99, just under the $100k program cap. The
      // wire string parses to the exact integer with no rounding.
      const parsed = decideRequestSchema.parse({ ...validRequest, amountCents: '9999999' });
      expect(parsed.amountCents).toBe(9_999_999);
      expect(parsed.amountCents).toBe(Number(BigInt('9999999')));
    });

    it('accepts annualIncomeCents of "0" (parses to 0)', () => {
      const parsed = decideRequestSchema.parse({ ...validRequest, annualIncomeCents: '0' });
      expect(parsed.annualIncomeCents).toBe(0);
    });
  });

  it('requires applicationId on top of the prequal', () => {
    const prequalOnly = { ...validRequest } as Record<string, unknown>;
    delete prequalOnly.applicationId;
    expect(canonicalPrequalSchema.safeParse(prequalOnly).success).toBe(true);
    expect(decideRequestSchema.safeParse(prequalOnly).success).toBe(false);
  });
});

describe('RankedLender union', () => {
  it('discriminates included vs excluded on `included`', () => {
    const included: IncludedLender = {
      included: true,
      lenderId: 'l1',
      displayName: 'Lender One',
      propensityScore: 81,
      rank: 1,
      estimatedAprBps: 1499,
      estimatedMaxCents: 2_000_000,
    };
    const excluded: ExcludedLender = {
      included: false,
      lenderId: 'l2',
      displayName: 'Lender Two',
      reasonCode: 'tier_mismatch:D',
      regBReasonCode: 'CREDIT_PROFILE_NEGATIVE',
      principalReasonText: 'Credit profile does not meet program requirements',
    };
    expect(isIncludedLender(included)).toBe(true);
    expect(isIncludedLender(excluded)).toBe(false);
  });

  describe('toWireRankedLender — response money serialisation (ADR-0044)', () => {
    it('serialises included estimatedMaxCents to a string of an integer', () => {
      const included: IncludedLender = {
        included: true,
        lenderId: 'l1',
        displayName: 'Lender One',
        propensityScore: 81,
        rank: 1,
        estimatedAprBps: 1499,
        estimatedMaxCents: 2_000_000,
      };
      const wire = toWireRankedLender(included);
      expect(wire).toMatchObject({ included: true, estimatedMaxCents: '2000000' });
      // Round-trip: wire string parses back to the exact internal integer.
      expect(Number(BigInt((wire as { estimatedMaxCents: string }).estimatedMaxCents))).toBe(
        included.estimatedMaxCents,
      );
    });

    it('passes an excluded lender through unchanged (no money field)', () => {
      const excluded: ExcludedLender = {
        included: false,
        lenderId: 'l2',
        displayName: 'Lender Two',
        reasonCode: 'tier_mismatch:D',
        regBReasonCode: 'CREDIT_PROFILE_NEGATIVE',
        principalReasonText: 'Credit profile does not meet program requirements',
      };
      expect(toWireRankedLender(excluded)).toEqual(excluded);
    });

    it('toCentsString rejects a fractional cent (programmer error, never truncate)', () => {
      expect(() => toCentsString(100.5)).toThrow(RangeError);
      expect(toCentsString(0)).toBe('0');
    });
  });
});

describe('Reg B reason codes — closed set', () => {
  it('recognises every canonical code and rejects internal codes', () => {
    for (const code of REG_B_REASON_CODES) expect(isRegBReasonCode(code)).toBe(true);
    expect(isRegBReasonCode('tier_mismatch:C')).toBe(false);
    expect(isRegBReasonCode('GEOGRAPHY')).toBe(true);
  });
});

describe('PII classification', () => {
  it('classifies every prequal field', () => {
    const fields = [
      'tier',
      'ficoBand',
      'dti',
      'openTradelines',
      'amountCents',
      'annualIncomeCents',
      'state',
      'brand',
    ] as const;
    for (const f of fields) expect(PREQUAL_FIELD_CLASSIFICATION[f]).toBeTruthy();
  });
});

describe('canonical enums match the portal', () => {
  it('tiers are A–D and brands match', () => {
    expect([...CONSUMER_TIERS]).toEqual(['A', 'B', 'C', 'D']);
    expect([...BRANDS]).toEqual(['tradepay', 'medpay', 'coachpay', 'direct']);
  });
});
