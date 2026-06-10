import { describe, it, expect } from 'vitest';
import {
  computeHealthScore,
  invoiceHealthFromOverrides,
  BAND_LABEL,
  BAND_TEXT_CLASS,
  type InvoiceHealthInput,
} from './partner-health';
import type { PartnerSummary, ApplicationRow } from './master-data';
import type { InvoiceOverride } from './invoicing';

/* Fixed reference date — the score takes `asOf` as an explicit input so the
 * suite never reads the wall clock. */
const AS_OF = '2026-06-10';

function mkPartner(over: Partial<PartnerSummary> = {}): PartnerSummary {
  return {
    id: 'p_test',
    initials: 'TE',
    legalName: 'Test Partner LLC',
    email: 'ops@test.example',
    niche: 'medical',
    product: 'MedPay',
    status: 'approved',
    approvedOn: '2026-03-01',
    fundedCount: 10,
    netCents: 250_000_00, // $250k — at the volume anchor
    ...over,
  };
}

function mkApp(over: Partial<ApplicationRow> = {}): ApplicationRow {
  return {
    id: 'a_t1',
    customer: 'Pat Doe',
    customerEmail: 'pat@inbox.test',
    partner: 'Test Partner LLC',
    product: 'med-pay',
    amountCents: 10_000_00,
    fico: 700,
    lender: 'CrossRiver',
    status: 'funded',
    date: '2026-06-08',
    ...over,
  };
}

/** $250k volume + 10 funded + 4/4 decided positive + activity 2d ago ⇒ all factors max out. */
const HEALTHY_APPS: ApplicationRow[] = [
  mkApp({ id: 'a_t1', status: 'funded', date: '2026-06-08' }),
  mkApp({ id: 'a_t2', status: 'approved', date: '2026-06-07' }),
  mkApp({ id: 'a_t3', status: 'funded', date: '2026-06-05' }),
  mkApp({ id: 'a_t4', status: 'approved', date: '2026-06-04' }),
];

describe('partner-health', () => {
  describe('computeHealthScore — healthy partner', () => {
    it('maxes every factor: 100, healthy, no reasons', () => {
      const result = computeHealthScore(mkPartner(), {
        uiStatus: 'Approved',
        applications: HEALTHY_APPS,
        asOf: AS_OF,
      });
      expect(result.score).toBe(100);
      expect(result.band).toBe('healthy');
      expect(result.reasons).toEqual([]);
    });

    it('treats no invoice data as neutral, never a penalty', () => {
      const base = { uiStatus: 'Approved' as const, applications: HEALTHY_APPS, asOf: AS_OF };
      const none = computeHealthScore(mkPartner(), { ...base, invoices: undefined });
      const empty = computeHealthScore(mkPartner(), { ...base, invoices: [] });
      const inert = computeHealthScore(mkPartner(), {
        ...base,
        invoices: [
          // voided + paid rows are out of scope for dunning
          {
            invoiceNo: 'INV-2026-04-p_test',
            status: 'overdue',
            dueDate: '2026-01-01',
            voided: true,
            disputed: false,
          },
          {
            invoiceNo: 'INV-2026-05-p_test',
            status: 'paid',
            dueDate: '2026-01-01',
            voided: false,
            disputed: false,
          },
        ],
      });
      expect(none.score).toBe(100);
      expect(empty.score).toBe(100);
      expect(inert.score).toBe(100);
    });
  });

  describe('computeHealthScore — status gate', () => {
    it('suspension caps a perfect partner at 25 (at-risk) with the cap reason first', () => {
      const result = computeHealthScore(mkPartner(), {
        uiStatus: 'Suspended',
        applications: HEALTHY_APPS,
        asOf: AS_OF,
      });
      expect(result.score).toBe(25);
      expect(result.band).toBe('at-risk');
      expect(result.reasons[0]).toBe('Partner suspended — score capped');
    });

    it('pending caps a perfect partner at 60 (watch)', () => {
      const result = computeHealthScore(mkPartner(), {
        uiStatus: 'Pending',
        applications: HEALTHY_APPS,
        asOf: AS_OF,
      });
      expect(result.score).toBe(60);
      expect(result.band).toBe('watch');
      expect(result.reasons).toEqual(['Approval pending — score capped']);
    });

    it('derives the cap from partner.status when no live uiStatus is passed', () => {
      const declined = computeHealthScore(mkPartner({ status: 'declined' }), {
        applications: HEALTHY_APPS,
        asOf: AS_OF,
      });
      const pending = computeHealthScore(mkPartner({ status: 'pending' }), {
        applications: HEALTHY_APPS,
        asOf: AS_OF,
      });
      expect(declined.score).toBe(25);
      expect(pending.score).toBe(60);
    });
  });

  describe('computeHealthScore — brand-new partner', () => {
    const newPartner = mkPartner({ fundedCount: 0, netCents: 0, approvedOn: '2026-06-05' });

    it('reads as watch with "No funding history yet", not at-risk', () => {
      // funding 0 + approval neutral 17.5 + recency 25 (approved 5d ago) + billing 20 = 62.5 → 63
      const result = computeHealthScore(newPartner, {
        uiStatus: 'Approved',
        applications: [],
        asOf: AS_OF,
      });
      expect(result.score).toBe(63);
      expect(result.band).toBe('watch');
      expect(result.reasons).toEqual(['No funding history yet']);
    });

    it('floors a dormant zero-history partner at 50 (still watch, never at-risk)', () => {
      // approvedOn 160d ago ⇒ recency 0; raw 0 + 17.5 + 0 + 20 = 37.5 → floored to 50
      const dormant = mkPartner({ fundedCount: 0, netCents: 0, approvedOn: '2026-01-01' });
      const result = computeHealthScore(dormant, {
        uiStatus: 'Approved',
        applications: [],
        asOf: AS_OF,
      });
      expect(result.score).toBe(50);
      expect(result.band).toBe('watch');
      expect(result.reasons).toEqual([
        'No funding history yet',
        'No application activity in 160 days',
      ]);
    });

    it('suspension still wins over the new-partner floor', () => {
      const result = computeHealthScore(newPartner, {
        uiStatus: 'Suspended',
        applications: [],
        asOf: AS_OF,
      });
      expect(result.score).toBeLessThanOrEqual(25);
      expect(result.band).toBe('at-risk');
      expect(result.reasons[0]).toBe('Partner suspended — score capped');
    });
  });

  describe('computeHealthScore — at-risk with multiple reasons', () => {
    // Riverside-shaped: $39.8k across 2 deals, 1/3 decided positive, last
    // activity 100d before asOf, two overdue invoices (~19d and ~35d).
    const weak = mkPartner({ fundedCount: 2, netCents: 39_800_00, approvedOn: '2026-01-12' });
    const weakApps: ApplicationRow[] = [
      mkApp({ id: 'a_w1', status: 'declined', date: '2026-03-02' }),
      mkApp({ id: 'a_w2', status: 'declined', date: '2026-02-20' }),
      mkApp({ id: 'a_w3', status: 'funded', date: '2026-03-01' }),
    ];
    const weakInvoices: InvoiceHealthInput[] = [
      {
        invoiceNo: 'INV-2026-05-p_test',
        status: 'overdue',
        dueDate: '2026-05-21',
        voided: false,
        disputed: false,
      },
      {
        invoiceNo: 'INV-2026-04-p_test',
        status: 'overdue',
        dueDate: '2026-05-05',
        voided: false,
        disputed: false,
      },
    ];

    it('scores at-risk and surfaces the top 3 drags, biggest shortfall first', () => {
      const result = computeHealthScore(weak, {
        uiStatus: 'Approved',
        applications: weakApps,
        invoices: weakInvoices,
        asOf: AS_OF,
      });
      // funding 15.4 + approval 8.3 + recency 0 + billing 0 = 23.7 → 24
      expect(result.score).toBe(24);
      expect(result.band).toBe('at-risk');
      expect(result.reasons).toEqual([
        'No application activity in 100 days',
        '2 overdue invoices',
        'Approval rate 33% across 3 decided apps',
      ]);
      expect(result.reasons.length).toBeLessThanOrEqual(3);
    });

    it('flags a disputed invoice even when everything else is perfect', () => {
      const result = computeHealthScore(mkPartner(), {
        uiStatus: 'Approved',
        applications: HEALTHY_APPS,
        invoices: [
          {
            invoiceNo: 'INV-2026-06-p_test',
            status: 'sent',
            dueDate: '2026-07-01',
            voided: false,
            disputed: true,
          },
        ],
        asOf: AS_OF,
      });
      // billing 20 × (1 − 0.25) = 15 ⇒ total 95
      expect(result.score).toBe(95);
      expect(result.band).toBe('healthy');
      expect(result.reasons).toEqual(['1 disputed invoice']);
    });
  });

  describe('computeHealthScore — bounds and determinism', () => {
    it('never exceeds 100 on absurdly good inputs', () => {
      const whale = mkPartner({ fundedCount: 999, netCents: 100_000_000_00 });
      const result = computeHealthScore(whale, {
        uiStatus: 'Approved',
        applications: HEALTHY_APPS,
        asOf: AS_OF,
      });
      expect(result.score).toBe(100);
    });

    it('never goes below 0 on worst-case inputs', () => {
      const wreck = mkPartner({ fundedCount: 0, netCents: 0, approvedOn: '2025-01-01' });
      const result = computeHealthScore(wreck, {
        uiStatus: 'Suspended',
        applications: [],
        invoices: [
          {
            invoiceNo: 'INV-2025-01-p_test',
            status: 'overdue',
            dueDate: '2025-06-01',
            voided: false,
            disputed: true,
          },
          {
            invoiceNo: 'INV-2025-02-p_test',
            status: 'overdue',
            dueDate: '2025-07-01',
            voided: false,
            disputed: true,
          },
        ],
        asOf: AS_OF,
      });
      expect(result.score).toBeGreaterThanOrEqual(0);
      expect(result.score).toBeLessThanOrEqual(100);
      expect(Number.isInteger(result.score)).toBe(true);
    });

    it('is deterministic — same inputs, same full result', () => {
      const partner = mkPartner({ fundedCount: 2, netCents: 39_800_00 });
      const ctx = {
        uiStatus: 'Approved' as const,
        applications: [mkApp({ status: 'declined', date: '2026-04-01' })],
        invoices: [
          {
            invoiceNo: 'INV-2026-05-p_test',
            status: 'overdue' as const,
            dueDate: '2026-05-21',
            voided: false,
            disputed: false,
          },
        ],
        asOf: AS_OF,
      };
      const a = computeHealthScore(partner, ctx);
      const b = computeHealthScore(partner, ctx);
      expect(a).toEqual(b);
    });

    it('factor points always sum within the 100-point budget', () => {
      const result = computeHealthScore(mkPartner(), {
        uiStatus: 'Approved',
        applications: HEALTHY_APPS,
        asOf: AS_OF,
      });
      const total = result.factors.reduce((s, f) => s + f.max, 0);
      expect(total).toBe(100);
      for (const f of result.factors) {
        expect(f.points).toBeGreaterThanOrEqual(0);
        expect(f.points).toBeLessThanOrEqual(f.max);
      }
    });
  });

  describe('invoiceHealthFromOverrides', () => {
    const overrides: Record<string, InvoiceOverride> = {
      'INV-2026-05-p_atlas': {
        status: 'overdue',
        dueDate: '2026-05-01',
        confirm: { token: 'tok1', state: 'disputed' },
      },
      'INV-2026-05-p_helio': { status: 'paid' },
      'INV-2026-04-p_atlas': { voidedAt: '2026-05-02T00:00:00Z' },
    };

    it('projects only the requested partner’s invoices (suffix match, no bleed)', () => {
      expect(invoiceHealthFromOverrides(overrides, 'p_atlas')).toEqual([
        {
          invoiceNo: 'INV-2026-05-p_atlas',
          status: 'overdue',
          dueDate: '2026-05-01',
          voided: false,
          disputed: true,
        },
        {
          invoiceNo: 'INV-2026-04-p_atlas',
          status: 'draft',
          dueDate: undefined,
          voided: true,
          disputed: false,
        },
      ]);
    });

    it('returns empty for a partner with no overrides', () => {
      expect(invoiceHealthFromOverrides(overrides, 'p_orion')).toEqual([]);
      expect(invoiceHealthFromOverrides({}, 'p_atlas')).toEqual([]);
    });
  });

  describe('band token maps', () => {
    it('covers every band with StatusPill-equivalent semantic tones', () => {
      expect(BAND_LABEL).toEqual({ healthy: 'Healthy', watch: 'Watch', 'at-risk': 'At-risk' });
      expect(BAND_TEXT_CLASS).toEqual({
        healthy: 'text-success',
        watch: 'text-warning',
        'at-risk': 'text-danger',
      });
    });
  });
});
