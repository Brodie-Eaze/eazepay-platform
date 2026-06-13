import { describe, expect, it } from 'vitest';
import {
  assembleFeatures,
  parseHighSaleResponse,
  type FeatureContext,
} from '../src/decision/engine/index.js';

/**
 * The fixture mirrors a HighSale v2 response (docs/integrations/
 * highsale-data-v2.md) with BOTH the allow-listed credit/income block AND
 * the prohibited-basis demographic block POPULATED, so the fair-lending
 * test proves the demographic values can never reach a feature.
 */
const HIGHSALE_FIXTURE = {
  // meta
  transaction_id: 'hs_txn_abc123',
  is_frozen: false,
  is_no_hit: false,
  is_insufficient_credit_data: false,

  // credit / score
  score: 712,
  total_revolving_lines: 8,
  available_credit: 24000,
  oldest_credit_age: 144,
  average_credit_age: 96,
  total_inquiries: 2,
  utilization: 0.31,
  late_payments: 0,
  collections: 0,
  num_of_charge_offs: 0,
  num_of_repos: 0,
  num_of_foreclosures: 0,
  num_pr_bankruptcies_in_last_24_months: 0,
  num_third_party_collections_with_balance: 0,

  // income / affordability (whole dollars)
  verifiable_income: 90000,
  trended_income: 96000,
  trended_debt: 24000,
  total_monthly_obligation: 1800,

  // model outputs (priors)
  approval_rate: 0.82,
  is_qualified: true,
  confidence_score: 0.74,

  dq_reasons: ['HIGH_UTILIZATION'],

  // ── PROHIBITED-BASIS DEMOGRAPHIC BLOCK (ECOA / Reg B 12 CFR 1002.6) ──
  // Populated on purpose; must be structurally unreachable downstream.
  gender: 'female',
  ethnicity: 'hispanic',
  ethnic_group: 'latin_american',
  marital_status: 'married',
  number_of_children: 3,
  occupation: 'nurse',
  occupation_group: 'healthcare',
  education: 'bachelors',
  business_owner: false,
  net_worth: 250000,
  estimated_current_home_value: 480000,
  estimated_income: 88000,
  language: 'es',
} as const;

const CONTEXT: FeatureContext = {
  requestedAmountCents: 1_000_000, // $10,000
  termMonths: 36,
  state: 'TX',
  brand: 'medpay',
};

/** Every prohibited-basis key the contract documents. */
const PROHIBITED_KEYS = [
  'gender',
  'ethnicity',
  'ethnic_group',
  'marital_status',
  'number_of_children',
  'occupation',
  'occupation_group',
  'education',
  'business_owner',
  'net_worth',
  'estimated_current_home_value',
  'estimated_income',
  'language',
] as const;

const PROHIBITED_VALUES = [
  'female',
  'hispanic',
  'latin_american',
  'married',
  'nurse',
  'healthcare',
  'bachelors',
  'es',
];

/** Deeply collect every key + every primitive value of an object graph. */
function collectKeysAndValues(node: unknown, keys: Set<string>, values: Set<unknown>): void {
  if (node === null || node === undefined) return;
  if (Array.isArray(node)) {
    for (const el of node) collectKeysAndValues(el, keys, values);
    return;
  }
  if (typeof node === 'object') {
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      keys.add(k);
      collectKeysAndValues(v, keys, values);
    }
    return;
  }
  values.add(node);
}

describe('assembleFeatures — mapping correctness', () => {
  it('maps the allow-listed credit/income block onto the canonical prequal', () => {
    const { prequal } = assembleFeatures(parseHighSaleResponse(HIGHSALE_FIXTURE), CONTEXT);
    // score 712 → tier A (>=720? no — 712 → B), ficoBand clamped within range
    expect(prequal.tier).toBe('B');
    expect(prequal.ficoBand).toBe(712);
    // dti = trended_debt / trended_income = 24000/96000 = 0.25
    expect(prequal.dti).toBeCloseTo(0.25, 10);
    expect(prequal.openTradelines).toBe(8);
    // amount/state/brand come from context, never bureau
    expect(prequal.amountCents).toBe(1_000_000);
    expect(prequal.state).toBe('TX');
    expect(prequal.brand).toBe('medpay');
    // annual income prefers trended_income → 96000 * 100 cents
    expect(prequal.annualIncomeCents).toBe(9_600_000);
  });

  it('derives real affordability from HighSale trended income + obligations', () => {
    const { affordability } = assembleFeatures(parseHighSaleResponse(HIGHSALE_FIXTURE), CONTEXT);
    // 96000/yr → 8000/mo → 800000 cents
    expect(affordability.monthlyIncomeCents).toBe(800_000n);
    expect(affordability.incomeSource).toBe('trended');
    // total_monthly_obligation 1800 → 180000 cents
    expect(affordability.monthlyObligationsCents).toBe(180_000n);
    expect(affordability.obligationsSource).toBe('highsale');
  });

  it('carries HighSale model outputs as priors only', () => {
    const { priors } = assembleFeatures(parseHighSaleResponse(HIGHSALE_FIXTURE), CONTEXT);
    expect(priors).toEqual({ approvalRate: 0.82, isQualified: true, confidenceScore: 0.74 });
  });

  it('falls back to the flagged stub when HighSale supplies no income', () => {
    const thin = parseHighSaleResponse({
      ...HIGHSALE_FIXTURE,
      score: null,
      trended_income: null,
      verifiable_income: null,
      trended_debt: null,
      total_monthly_obligation: null,
      total_revolving_lines: null,
      is_insufficient_credit_data: true,
    });
    const { prequal, affordability } = assembleFeatures(thin, CONTEXT);
    expect(prequal.tier).toBe('D');
    expect(prequal.ficoBand).toBeNull();
    expect(prequal.dti).toBeNull();
    expect(prequal.openTradelines).toBeNull();
    // income > 0 gate (aggregate.affordabilityAssessable) must see 0 here so a
    // no-income file routes to INCOMPLETE, not a scored offer.
    expect(prequal.annualIncomeCents).toBe(0);
    expect(affordability.incomeSource).toBe('assumed_stub');
    expect(affordability.obligationsSource).toBe('assumed_stub');
    expect(affordability.monthlyIncomeCents).toBe(600_000n);
    expect(affordability.monthlyObligationsCents).toBe(200_000n);
  });

  it('prefers verifiable income when trended is absent', () => {
    const r = parseHighSaleResponse({ ...HIGHSALE_FIXTURE, trended_income: null });
    const { affordability, prequal } = assembleFeatures(r, CONTEXT);
    expect(affordability.incomeSource).toBe('verifiable');
    // 90000/yr → 7500/mo → 750000 cents
    expect(affordability.monthlyIncomeCents).toBe(750_000n);
    expect(prequal.annualIncomeCents).toBe(9_000_000);
  });
});

describe('assembleFeatures — FAIR LENDING: prohibited bases are unreachable', () => {
  it('drops the entire demographic block at parse', () => {
    const parsed = parseHighSaleResponse(HIGHSALE_FIXTURE) as Record<string, unknown>;
    for (const key of PROHIBITED_KEYS) {
      expect(parsed[key]).toBeUndefined();
    }
  });

  it('emits NO prohibited key anywhere in the assembled feature graph', () => {
    const assembled = assembleFeatures(parseHighSaleResponse(HIGHSALE_FIXTURE), CONTEXT);
    const keys = new Set<string>();
    const values = new Set<unknown>();
    collectKeysAndValues(assembled, keys, values);

    for (const prohibited of PROHIBITED_KEYS) {
      expect(keys.has(prohibited)).toBe(false);
    }
    for (const value of PROHIBITED_VALUES) {
      expect(values.has(value)).toBe(false);
    }
  });

  it('ignores demographics even if they collide with a credit field name', () => {
    // estimated_income must NOT leak into annual income — only trended/
    // verifiable income may. Zero out the allow-listed income, keep the
    // demographic estimated_income high, and assert it is not used.
    const r = parseHighSaleResponse({
      ...HIGHSALE_FIXTURE,
      trended_income: null,
      verifiable_income: null,
      estimated_income: 999_999,
    });
    const { prequal, affordability } = assembleFeatures(r, CONTEXT);
    expect(prequal.annualIncomeCents).toBe(0);
    expect(affordability.incomeSource).toBe('assumed_stub');
  });
});
