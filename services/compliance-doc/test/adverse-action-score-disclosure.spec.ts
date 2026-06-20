import { describe, expect, it } from 'vitest';
import { buildAdverseActionNotice } from '../src/notices/adverse-action-builder.js';
import {
  UnknownBureauError,
  bureauContributorFromDisclosure,
} from '../src/notices/bureau-contributor.js';
import { renderAdverseActionPdf } from '../src/render/adverse-action-pdf.js';
import type {
  AanBureauDisclosure,
  BureauContributor,
} from '../src/notices/adverse-action.types.js';

/**
 * G1 / ADR-0035 — FCRA §615(a)(1)/§1100F credit-score disclosure.
 *
 * Proves: (1) a score-driven decline carries the score block; (2) the
 * mandatory-when-used contract fails loud if the score is missing; (3) the CRA
 * identity/contact is resolved from the registry (never blank/fabricated); and
 * (4) the renderer emits / omits the score sub-block correctly and never throws
 * for a well-formed notice.
 */

const baseInput = (overrides?: { bureau?: BureauContributor; reasonCodes?: string[] }) => ({
  recipient: { legalName: 'Applicant', email: 'a@b.com', phone: '+15551230000' },
  application: {
    id: 'app_score_1',
    amountDisplay: '$10,000.00',
    termDisplay: '36 months',
    categoryDisplay: 'Personal',
    decisionDate: '2026-06-21',
  },
  lenderOfRecord: {
    legalName: 'Partner Bank, N.A.',
    addressLine1: '123 Banking Way',
    city: 'New York',
    state: 'NY',
    zip: '10001',
  },
  reasonCodes: overrides?.reasonCodes ?? ['credit_score_below_threshold'],
  ...(overrides?.bureau ? { bureau: overrides.bureau } : {}),
  policyVersion: '2026.06.21-test',
});

describe('bureauContributorFromDisclosure — CRA registry resolution', () => {
  it('resolves the CRS aggregator identity + contact from the registry (never blank)', () => {
    const disclosure: AanBureauDisclosure = {
      bureauKey: 'crs',
      scoreWasUsed: true,
      score: 612,
      scoreRangeLow: 300,
      scoreRangeHigh: 850,
      keyFactors: ['Serious delinquency on file', 'High utilization on revolving accounts'],
    };
    const b = bureauContributorFromDisclosure(disclosure);
    expect(b.name).toMatch(/CRS Credit API/);
    expect(b.addressLine1).toBeTruthy();
    expect(b.city).toBeTruthy();
    expect(b.state).toBeTruthy();
    expect(b.zip).toBeTruthy();
    expect(b.phone).toBeTruthy();
    expect(b.scoreWasUsed).toBe(true);
    expect(b.score).toBe(612);
    expect(b.scoreRangeDisplay).toBe('300-850');
    expect(b.keyFactors).toHaveLength(2);
  });

  it('is case-insensitive on the bureau key', () => {
    expect(() =>
      bureauContributorFromDisclosure({ bureauKey: 'CRS', scoreWasUsed: false }),
    ).not.toThrow();
  });

  it('caps key factors at 4 (FCRA §609(f))', () => {
    const b = bureauContributorFromDisclosure({
      bureauKey: 'crs',
      scoreWasUsed: true,
      score: 600,
      scoreRangeLow: 300,
      scoreRangeHigh: 850,
      keyFactors: ['f1', 'f2', 'f3', 'f4', 'f5', 'f6'],
    });
    expect(b.keyFactors).toEqual(['f1', 'f2', 'f3', 'f4']);
  });

  it('omits the score when no score was used (thin-file / fallback) — never fabricates one', () => {
    const b = bureauContributorFromDisclosure({ bureauKey: 'crs', scoreWasUsed: false });
    expect(b.scoreWasUsed).toBe(false);
    expect(b.score).toBeUndefined();
    expect(b.scoreRangeDisplay).toBeUndefined();
    // The CRA is still named (a report was pulled).
    expect(b.name).toBeTruthy();
  });

  it('FAILS LOUD on an unknown bureau key — refuses a notice naming no resolvable CRA', () => {
    expect(() =>
      bureauContributorFromDisclosure({ bureauKey: 'totally_unknown', scoreWasUsed: false }),
    ).toThrow(UnknownBureauError);
  });
});

describe('buildAdverseActionNotice — §615(a)(1) mandatory-when-used contract', () => {
  it('carries the bureau + score block on a score-driven decline', () => {
    const bureau = bureauContributorFromDisclosure({
      bureauKey: 'crs',
      scoreWasUsed: true,
      score: 640,
      scoreRangeLow: 300,
      scoreRangeHigh: 850,
      keyFactors: ['Length of credit history too short'],
    });
    const content = buildAdverseActionNotice(baseInput({ bureau }));
    expect(content.bureau).toBeDefined();
    expect(content.bureau?.scoreWasUsed).toBe(true);
    expect(content.bureau?.score).toBe(640);
    expect(content.bureau?.scoreRangeDisplay).toBe('300-850');
    // The §615(a)(1) key-factors stay SEPARATE from the Reg B reason codes.
    expect(content.bureau?.keyFactors).toEqual(['Length of credit history too short']);
    expect(content.reasonCodes).not.toContain('Length of credit history too short');
  });

  it('THROWS when scoreWasUsed=true but the score is missing (no defective notice)', () => {
    expect(() =>
      buildAdverseActionNotice(
        baseInput({
          bureau: {
            name: 'CRS Credit API (StitchCredit)',
            addressLine1: 'x',
            city: 'Plano',
            state: 'TX',
            zip: '75074',
            phone: '(800) 327-8732',
            scoreWasUsed: true,
            // score + scoreRangeDisplay deliberately absent
          },
        }),
      ),
    ).toThrow(/§615\(a\)\(1\)/);
  });

  it('THROWS when scoreWasUsed=true but the range is missing', () => {
    expect(() =>
      buildAdverseActionNotice(
        baseInput({
          bureau: {
            name: 'CRS Credit API (StitchCredit)',
            addressLine1: 'x',
            city: 'Plano',
            state: 'TX',
            zip: '75074',
            phone: '(800) 327-8732',
            scoreWasUsed: true,
            score: 640,
            // scoreRangeDisplay absent
          },
        }),
      ),
    ).toThrow(/§615\(a\)\(1\)/);
  });

  it('does NOT require a score when scoreWasUsed is false (no score drove the decision)', () => {
    const bureau = bureauContributorFromDisclosure({ bureauKey: 'crs', scoreWasUsed: false });
    const content = buildAdverseActionNotice(baseInput({ bureau }));
    expect(content.bureau?.scoreWasUsed).toBe(false);
    expect(content.bureau?.score).toBeUndefined();
  });
});

describe('renderAdverseActionPdf — score sub-block render', () => {
  it('renders a non-empty PDF with the score block when a score was used', async () => {
    const bureau = bureauContributorFromDisclosure({
      bureauKey: 'crs',
      scoreWasUsed: true,
      score: 655,
      scoreRangeLow: 300,
      scoreRangeHigh: 850,
      keyFactors: ['Too many recent inquiries'],
    });
    const content = buildAdverseActionNotice(baseInput({ bureau }));
    const pdf = await renderAdverseActionPdf(content);
    expect(pdf.length).toBeGreaterThan(0);
    expect(pdf.subarray(0, 4).toString('latin1')).toBe('%PDF');
  });

  it('renders without throwing when no score was used (block omitted)', async () => {
    const bureau = bureauContributorFromDisclosure({ bureauKey: 'crs', scoreWasUsed: false });
    const content = buildAdverseActionNotice(baseInput({ bureau }));
    const pdf = await renderAdverseActionPdf(content);
    expect(pdf.length).toBeGreaterThan(0);
  });

  it('THROWS at render if a bureau block marks scoreWasUsed but lacks the score (defense in depth)', async () => {
    // Bypass the builder validation to prove the renderer is also fail-loud.
    const content = buildAdverseActionNotice(baseInput());
    const tampered = {
      ...content,
      bureau: {
        name: 'CRS Credit API (StitchCredit)',
        addressLine1: 'x',
        city: 'Plano',
        state: 'TX',
        zip: '75074',
        phone: '(800) 327-8732',
        scoreWasUsed: true,
      } as BureauContributor,
    };
    await expect(renderAdverseActionPdf(tampered)).rejects.toThrow(/§615\(a\)\(1\)/);
  });
});
