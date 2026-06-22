import { afterEach, describe, expect, it, vi } from 'vitest';
import { OrchestrationService } from '../src/orchestration.service.js';
import { DecisionService } from '../src/decision/decision.service.js';
import {
  InMemoryCatalogSource,
  InMemoryDecisionRepository,
  IdentityBasisCipher,
  type CatalogProductFingerprint,
  type CreditPullInput,
  type CrsSoftPullAttempt,
} from '../src/decision/engine/index.js';

/**
 * G1 / ADR-0035 — the orchestration AAN call site threads the FCRA §615(a)(1)
 * credit-score disclosure into the notice generator on a score-driven decline.
 *
 * Harness: a tier-A-only catalog. A LOW-FICO real pull (tier C/D) knocks the
 * product out → ADVERSE_ACTION → completeAsDeclined → fireAdverseActionNotice.
 * We spy on the compliance-doc generator and assert it was called WITH a
 * disclosure carrying the bureau key + the FICO as the score-used value. With
 * NO pull (riskScore fallback) the same decline fires WITHOUT a disclosure (no
 * bureau score drove it). The score must never be logged — only handed to the
 * generator.
 */

const APPLICATION_ID = '33333333-3333-3333-3333-333333333333';
const USER_ID = '44444444-4444-4444-4444-444444444444';

function tierAProduct(): CatalogProductFingerprint {
  return {
    lenderProductId: 'lp_prime_a',
    lenderId: 'lender_prime',
    tier: 'A',
    minAmountCents: '0',
    maxAmountCents: '10000000',
    minTermMonths: 3,
    maxTermMonths: 84,
    permittedStates: [],
    permittedBrands: [],
    enabled: true,
    priority: 1,
  };
}

interface AuditRow {
  action: string;
  targetId: string;
  after: Record<string, unknown> | null;
}

function makeFakePrisma(riskScore: number | null) {
  const audit: AuditRow[] = [];
  let status = 'submitted';
  const tx = {
    application: {
      update: ({ data }: { data: { status?: string } }) => {
        if (data.status) status = data.status;
        return Promise.resolve({});
      },
    },
    auditOutbox: {
      create: ({ data }: { data: AuditRow }) => {
        audit.push({ action: data.action, targetId: data.targetId, after: data.after ?? null });
        return Promise.resolve({});
      },
    },
  };
  const prisma = {
    application: {
      findUnique: () =>
        Promise.resolve({
          id: APPLICATION_ID,
          userId: USER_ID,
          status: 'submitted',
          merchantId: null,
          category: 'medical',
          channel: 'partner',
          requestedAmountCents: 500_000n,
          termMonths: 36,
          riskScore,
          user: {
            email: 'jane@example.test',
            phoneE164: '+15555550123',
            consumerProfile: { residentState: 'CA' },
          },
        }),
      update: ({ data }: { data: { status?: string } }) => {
        if (data.status) status = data.status;
        return Promise.resolve({});
      },
    },
    auditOutbox: {
      create: ({ data }: { data: AuditRow }) => {
        audit.push({ action: data.action, targetId: data.targetId, after: data.after ?? null });
        return Promise.resolve({});
      },
    },
    $transaction: async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx),
  };
  return { prisma, audit, getStatus: () => status };
}

const emptyRegistry = { listEnabled: () => Promise.resolve([]) };

function creditPullStub(outcome: CrsSoftPullAttempt) {
  return {
    provider: 'crs' as const,
    attemptPull: (_input: CreditPullInput) => Promise.resolve(outcome),
  };
}

/** A compliance-doc double that records every generate call's opts. */
function complianceDocSpy() {
  const calls: Array<{ applicationId: string; opts: unknown }> = [];
  return {
    spy: {
      generateAdverseActionNoticeForApplication: (applicationId: string, opts?: unknown) => {
        calls.push({ applicationId, opts });
        return Promise.resolve({
          documentId: 'doc_1',
          sha256: 'sha',
          sizeBytes: 1,
          isNew: true,
          supersededDocumentId: null,
        });
      },
    },
    calls,
  };
}

function makeService(
  prisma: ReturnType<typeof makeFakePrisma>['prisma'],
  complianceDoc: ReturnType<typeof complianceDocSpy>['spy'],
  creditPull?: ReturnType<typeof creditPullStub>,
) {
  return new OrchestrationService(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    prisma as any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    emptyRegistry as any,
    new DecisionService(),
    new InMemoryCatalogSource([tierAProduct()]),
    new InMemoryDecisionRepository(),
    new IdentityBasisCipher(),
    undefined, // risk
    undefined, // notify
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    complianceDoc as any, // complianceDoc
    undefined, // webhooks
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    creditPull as any,
  );
}

afterEach(() => vi.restoreAllMocks());

describe('evaluate() — AAN §615(a)(1) score disclosure threading (G1)', () => {
  it('a score-driven decline passes the disclosure (bureau key + FICO as score) to the generator', async () => {
    const { prisma } = makeFakePrisma(/* riskScore */ null);
    const { spy, calls } = complianceDocSpy();
    // A real pull with a LOW FICO (580 = tier C) → tier-A product knocked out →
    // ADVERSE_ACTION. The FICO drove the decision, so it is the score "used".
    const creditPull = creditPullStub({
      status: 'ok',
      pull: {
        fico: 580,
        vantage: 600,
        dti: 0.4,
        openTradelines: 3,
        mlaCovered: false,
        permissiblePurpose: 'consumer_initiated_credit_transaction',
        snapshotId: 'crs-snap-low',
        bureauName: 'crs',
        score: 580,
        scoreModel: 'fico',
        scoreRangeLow: 300,
        scoreRangeHigh: 850,
        keyFactors: [
          'Serious delinquency on accounts',
          'Too many accounts with balances',
          'Length of time accounts have been established',
          'Proportion of balances to credit limits is too high',
        ],
      },
    });

    await makeService(prisma, spy, creditPull).evaluate(APPLICATION_ID);

    expect(calls).toHaveLength(1);
    const opts = calls[0]!.opts as { disclosure?: Record<string, unknown> };
    expect(opts.disclosure).toBeDefined();
    expect(opts.disclosure?.bureauKey).toBe('crs');
    expect(opts.disclosure?.scoreWasUsed).toBe(true);
    expect(opts.disclosure?.score).toBe(580);
    expect(opts.disclosure?.scoreRangeLow).toBe(300);
    expect(opts.disclosure?.scoreRangeHigh).toBe(850);
    // ADR-0045: the ≤4 §609(f) key factors now reach the generator (and the
    // rendered notice) — the first-loan compliance blocker is closed.
    expect(opts.disclosure?.keyFactors).toEqual([
      'Serious delinquency on accounts',
      'Too many accounts with balances',
      'Length of time accounts have been established',
      'Proportion of balances to credit limits is too high',
    ]);
  });

  it('caps the key factors at 4 (FCRA §609(f)) when the bureau returns more', async () => {
    const { prisma } = makeFakePrisma(/* riskScore */ null);
    const { spy, calls } = complianceDocSpy();
    const creditPull = creditPullStub({
      status: 'ok',
      pull: {
        fico: 580,
        vantage: 600,
        dti: 0.4,
        openTradelines: 3,
        mlaCovered: false,
        permissiblePurpose: 'consumer_initiated_credit_transaction',
        snapshotId: 'crs-snap-cap',
        bureauName: 'crs',
        score: 580,
        scoreModel: 'fico',
        scoreRangeLow: 300,
        scoreRangeHigh: 850,
        keyFactors: ['f1', 'f2', 'f3', 'f4', 'f5', 'f6'],
      },
    });

    await makeService(prisma, spy, creditPull).evaluate(APPLICATION_ID);

    const opts = calls[0]!.opts as { disclosure?: { keyFactors?: string[] } };
    expect(opts.disclosure?.keyFactors).toEqual(['f1', 'f2', 'f3', 'f4']);
  });

  it('the riskScore-fallback decline fires the AAN WITHOUT a disclosure (no bureau score used)', async () => {
    const { prisma } = makeFakePrisma(/* riskScore */ null); // tier D
    const { spy, calls } = complianceDocSpy();
    const creditPull = creditPullStub({
      status: 'not_configured',
      reason: 'crs_credentials_absent',
    });

    await makeService(prisma, spy, creditPull).evaluate(APPLICATION_ID);

    expect(calls).toHaveLength(1);
    // No real pull → no §615(a)(1) disclosure (undefined opts entirely).
    expect(calls[0]!.opts).toBeUndefined();
  });

  it('a thin-file pull (null FICO) discloses the CRA but marks no score used', async () => {
    const { prisma } = makeFakePrisma(/* riskScore */ null);
    const { spy, calls } = complianceDocSpy();
    const creditPull = creditPullStub({
      status: 'ok',
      pull: {
        fico: null, // thin file → tier D → ADVERSE_ACTION, but no score to disclose
        vantage: null,
        dti: null,
        openTradelines: null,
        mlaCovered: false,
        permissiblePurpose: 'consumer_initiated_credit_transaction',
        snapshotId: 'crs-snap-thin',
        bureauName: 'crs',
        score: null,
        scoreModel: null,
        scoreRangeLow: null,
        scoreRangeHigh: null,
        keyFactors: [],
      },
    });

    await makeService(prisma, spy, creditPull).evaluate(APPLICATION_ID);

    expect(calls).toHaveLength(1);
    const opts = calls[0]!.opts as { disclosure?: Record<string, unknown> };
    expect(opts.disclosure).toBeDefined();
    expect(opts.disclosure?.bureauKey).toBe('crs');
    expect(opts.disclosure?.scoreWasUsed).toBe(false);
    expect(opts.disclosure?.score).toBeUndefined();
  });

  it('never writes the FICO score into any audit row (PII-first)', async () => {
    const { prisma, audit } = makeFakePrisma(null);
    const { spy } = complianceDocSpy();
    const creditPull = creditPullStub({
      status: 'ok',
      pull: {
        fico: 580,
        vantage: 600,
        dti: 0.4,
        openTradelines: 3,
        mlaCovered: false,
        permissiblePurpose: 'consumer_initiated_credit_transaction',
        snapshotId: 'crs-snap-low',
        bureauName: 'crs',
        score: 580,
        scoreModel: 'fico',
        scoreRangeLow: 300,
        scoreRangeHigh: 850,
        keyFactors: ['Serious delinquency on accounts', 'Too many accounts with balances'],
      },
    });

    await makeService(prisma, spy, creditPull).evaluate(APPLICATION_ID);

    const serialized = JSON.stringify(audit);
    // The score must never leak into a queryable audit payload.
    expect(serialized).not.toContain('580');
    expect(serialized.toLowerCase()).not.toContain('fico');
    expect(serialized).not.toContain('"score"');
    // ADR-0045: the §609(f) key factors are consumer credit data — they ride
    // only the in-process notice path and must never reach an audit row either.
    expect(serialized).not.toContain('Serious delinquency on accounts');
    expect(serialized.toLowerCase()).not.toContain('keyfactors');
  });
});
