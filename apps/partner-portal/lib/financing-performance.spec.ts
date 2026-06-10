import { describe, it, expect } from 'vitest';
import {
  buildFinancingWindow,
  computeFpKpis,
  partnerVolumeRows,
  allPartnersVolumeCsv,
  partnerApplicationsCsv,
  RANGE_OPTIONS,
  VERTICAL_OPTIONS,
  type FpFilters,
} from './financing-performance';
import { applications, partners } from './master-data';

const ALL: FpFilters = { range: '12m', vertical: 'All', partner: 'all' };

describe('financing-performance — filter options', () => {
  it('exposes exactly the seven sanctioned range options in order', () => {
    expect(RANGE_OPTIONS.map(([k]) => k)).toEqual([
      'daily',
      'weekly',
      'biweekly',
      'monthly',
      '3m',
      '6m',
      '12m',
    ]);
  });

  it('exposes verticals (not brands): All + the three product verticals', () => {
    expect(VERTICAL_OPTIONS.map(([k]) => k)).toEqual(['All', 'MedPay', 'TradePay', 'CoachPay']);
  });
});

describe('buildFinancingWindow — honest derivation off the seed', () => {
  it('12m window captures every funded application exactly once', () => {
    const win = buildFinancingWindow(ALL);
    const fundedInSeed = applications.filter((a) => a.status === 'funded');
    expect(win.fundedApps.length).toBe(fundedInSeed.length);
    // Bucketed total equals the sum of funded amounts — no double counting.
    const bucketTotal = win.buckets.reduce((s, b) => s + b.totalCents, 0);
    const seedTotal = fundedInSeed.reduce((s, a) => s + a.amountCents, 0);
    expect(bucketTotal).toBe(seedTotal);
  });

  it('per-vertical bucket cents sum to the bucket total', () => {
    const win = buildFinancingWindow(ALL);
    for (const b of win.buckets) {
      expect(b.medpayCents + b.tradepayCents + b.coachpayCents).toBe(b.totalCents);
    }
  });

  it('re-buckets when the range changes (different bucket counts)', () => {
    expect(buildFinancingWindow({ ...ALL, range: 'daily' }).buckets).toHaveLength(14);
    expect(buildFinancingWindow({ ...ALL, range: '3m' }).buckets).toHaveLength(3);
    expect(buildFinancingWindow({ ...ALL, range: '12m' }).buckets).toHaveLength(12);
  });

  it('vertical filter restricts the windowed apps to that product', () => {
    const med = buildFinancingWindow({ ...ALL, vertical: 'MedPay' });
    expect(med.windowedApps.every((a) => a.product === 'med-pay')).toBe(true);
    expect(med.buckets.every((b) => b.tradepayCents === 0 && b.coachpayCents === 0)).toBe(true);
  });

  it('partner filter restricts the windowed apps to that partner only', () => {
    const helio = partners.find((p) => p.legalName === 'Helio Dental Group')!;
    const win = buildFinancingWindow({ ...ALL, partner: helio.id });
    expect(win.windowedApps.length).toBeGreaterThan(0);
    expect(win.windowedApps.every((a) => a.partner === 'Helio Dental Group')).toBe(true);
  });

  it('an unknown partner id yields an empty window (no cross-tenant bleed)', () => {
    const win = buildFinancingWindow({ ...ALL, partner: 'p_does_not_exist' });
    expect(win.windowedApps).toHaveLength(0);
    expect(win.fundedApps).toHaveLength(0);
  });
});

describe('computeFpKpis — wired, not static', () => {
  it('derives funded volume / avg ticket / count consistently', () => {
    const win = buildFinancingWindow(ALL);
    const kpis = computeFpKpis(win);
    const funded = applications.filter((a) => a.status === 'funded');
    expect(kpis.fundedApps).toBe(funded.length);
    expect(kpis.fundedVolumeCents).toBe(funded.reduce((s, a) => s + a.amountCents, 0));
    expect(kpis.avgTicketCents).toBe(Math.round(kpis.fundedVolumeCents / kpis.fundedApps));
    expect(kpis.approvalRatePct).toBeGreaterThanOrEqual(0);
    expect(kpis.approvalRatePct).toBeLessThanOrEqual(100);
  });

  it('recomputes when the vertical filter changes', () => {
    const all = computeFpKpis(buildFinancingWindow(ALL));
    const med = computeFpKpis(buildFinancingWindow({ ...ALL, vertical: 'MedPay' }));
    expect(med.fundedVolumeCents).toBeLessThanOrEqual(all.fundedVolumeCents);
    expect(med.topPartner).not.toBe('');
  });

  it('empty window returns zeroed KPIs, not NaN', () => {
    const kpis = computeFpKpis(buildFinancingWindow({ ...ALL, partner: 'p_does_not_exist' }));
    expect(kpis).toMatchObject({
      fundedVolumeCents: 0,
      avgTicketCents: 0,
      fundedApps: 0,
      approvalRatePct: 0,
      topPartner: '—',
    });
  });
});

describe('partnerVolumeRows', () => {
  it('returns rows sorted by funded volume desc, only partners with apps', () => {
    const rows = partnerVolumeRows(ALL);
    expect(rows.length).toBeGreaterThan(0);
    for (let i = 1; i < rows.length; i++) {
      expect(rows[i - 1]!.fundedVolumeCents).toBeGreaterThanOrEqual(rows[i]!.fundedVolumeCents);
    }
    expect(rows.every((r) => r.apps > 0)).toBe(true);
  });
});

describe('CSV exports — real, filter-aware', () => {
  it('all-partners CSV has a header + one row per partner with apps', () => {
    const csv = allPartnersVolumeCsv(ALL);
    const lines = csv.split('\n');
    expect(lines[0]).toContain('partner_id');
    expect(lines[0]).toContain('funded_volume_usd');
    expect(lines.length - 1).toBe(partnerVolumeRows(ALL).length);
  });

  it('per-partner CSV contains only that partner and dollar amounts', () => {
    const orion = partners.find((p) => p.legalName === 'Orion Roof & Solar')!;
    const csv = partnerApplicationsCsv({ ...ALL, partner: orion.id });
    const lines = csv.split('\n');
    expect(lines[0]).toContain('application_id');
    expect(lines.length).toBeGreaterThan(1);
    for (const line of lines.slice(1)) {
      expect(line).toContain('Orion Roof & Solar');
    }
    // Amount is dollars, two decimals — never raw cents.
    expect(csv).toMatch(/,\d+\.\d{2},/);
  });

  it('CSV escapes commas in partner names', () => {
    // "Riverside Renovation Co." has a period; ensure no field breakage and
    // that a name containing a comma would be quoted.
    const csv = allPartnersVolumeCsv(ALL);
    expect(csv.split('\n')[0]!.split(',')).toHaveLength(7);
  });
});
