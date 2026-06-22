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
 * evaluate() ⇄ CRS soft-pull integration (ADR-0030).
 *
 * Proves the two halves of the wire-in:
 *   • With a CONFIGURED pull returning a high FICO, the engine reasons over
 *     the REAL bureau tier (tier A), so a tier-A-only catalog product is
 *     INCLUDED → disposition OFFERS.
 *   • With the pull UNCONFIGURED (the default), evaluate() is byte-identical
 *     to today: the riskScore-derived tier (D for a null riskScore) knocks
 *     the same product out → disposition ADVERSE_ACTION.
 *
 * The catalog is tier-gated so the ONLY thing that changes the outcome is the
 * tier the engine saw — i.e. whether the CRS FICO or the riskScore drove it.
 * The flow is stopped right after the engine (registry returns no candidates),
 * so the two dispositions surface as distinct terminal audit actions:
 *   OFFERS         → registry empty → completeAsNoOffer → 'application.no_offer'
 *   ADVERSE_ACTION → completeAsDeclined → 'application.declined'
 */

const APPLICATION_ID = '33333333-3333-3333-3333-333333333333';
const USER_ID = '44444444-4444-4444-4444-444444444444';

/** A single tier-A-only catalog product. Included ⇔ the prequal tier is 'A'. */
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

/** Captures every auditOutbox row a run writes; stands in for the real DB. */
interface AuditRow {
  action: string;
  targetId: string;
  after: Record<string, unknown> | null;
}

/**
 * A minimal Prisma double that exercises exactly the evaluate() surface:
 * application.findUnique/update, auditOutbox.create, and a $transaction that
 * runs the callback against the same fake (completeAsNoOffer /
 * completeAsDeclined only touch application.update + auditOutbox.create).
 */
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

/** A registry that finds no candidates — stops the flow right after the engine. */
const emptyRegistry = { listEnabled: () => Promise.resolve([]) };

/** Build a credit-pull double whose attemptPull returns the given outcome. */
function creditPullStub(outcome: CrsSoftPullAttempt) {
  return {
    provider: 'crs' as const,
    attemptPull: (_input: CreditPullInput) => Promise.resolve(outcome),
  };
}

function makeService(
  prisma: ReturnType<typeof makeFakePrisma>['prisma'],
  creditPull?: ReturnType<typeof creditPullStub>,
) {
  // The OrchestrationService constructor is positional; pass doubles for the
  // required ports and leave the optional ones (risk/notify/etc.) undefined.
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
    undefined, // complianceDoc
    undefined, // webhooks
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    creditPull as any, // creditPull port (optional)
  );
}

afterEach(() => vi.restoreAllMocks());

describe('evaluate() — CRS soft-pull drives the engine tier', () => {
  it('with a configured high-FICO pull, the engine sees tier A → OFFERS (no_offer once registry is empty)', async () => {
    const { prisma, audit } = makeFakePrisma(/* riskScore */ null);
    const creditPull = creditPullStub({
      status: 'ok',
      pull: {
        fico: 760, // ≥740 → tier A
        vantage: 770,
        dti: 0.2,
        openTradelines: 5,
        mlaCovered: false,
        permissiblePurpose: 'consumer_initiated_credit_transaction',
        snapshotId: 'crs-snap-1',
        bureauName: 'crs',
        score: 760,
        scoreModel: 'fico',
        scoreRangeLow: 300,
        scoreRangeHigh: 850,
        keyFactors: [],
      },
    });

    await makeService(prisma, creditPull).evaluate(APPLICATION_ID);

    // Path recorded as crs-softpull for replay + governance.
    const pathRow = audit.find((a) => a.action === 'decision.credit_pull_path');
    expect(pathRow?.after?.creditPullPath).toBe('crs-softpull');
    expect(pathRow?.after?.provider).toBe('crs');
    expect(pathRow?.after?.permissiblePurpose).toBe('consumer_initiated_credit_transaction');

    // Tier A → tier-A product included → OFFERS → empty registry → no_offer.
    expect(audit.some((a) => a.action === 'application.no_offer')).toBe(true);
    expect(audit.some((a) => a.action === 'application.declined')).toBe(false);
  });

  it('with the pull UNCONFIGURED, evaluate() falls back to the riskScore tier → ADVERSE_ACTION (byte-identical to today)', async () => {
    const { prisma, audit } = makeFakePrisma(/* riskScore */ null); // null → tier D
    const creditPull = creditPullStub({
      status: 'not_configured',
      reason: 'crs_credentials_absent',
    });

    await makeService(prisma, creditPull).evaluate(APPLICATION_ID);

    const pathRow = audit.find((a) => a.action === 'decision.credit_pull_path');
    expect(pathRow?.after?.creditPullPath).toBe('riskscore-fallback');
    expect(pathRow?.after?.provider).toBeNull();

    // Tier D ≠ product tier A → tier_mismatch knockout → ADVERSE_ACTION.
    expect(audit.some((a) => a.action === 'application.declined')).toBe(true);
    expect(audit.some((a) => a.action === 'application.no_offer')).toBe(false);
  });

  it('with NO credit-pull port injected at all, behaviour matches the unconfigured fallback', async () => {
    const { prisma, audit } = makeFakePrisma(/* riskScore */ null);

    // No creditPull arg → @Optional() port absent.
    await makeService(prisma, undefined).evaluate(APPLICATION_ID);

    const pathRow = audit.find((a) => a.action === 'decision.credit_pull_path');
    expect(pathRow?.after?.creditPullPath).toBe('riskscore-fallback');
    expect(audit.some((a) => a.action === 'application.declined')).toBe(true);
  });

  it('a failed pull (error) also falls back to the riskScore tier — never blocks the decision', async () => {
    const { prisma, audit } = makeFakePrisma(/* riskScore */ null);
    const creditPull = creditPullStub({ status: 'error', code: 'crs_http_error' });

    await makeService(prisma, creditPull).evaluate(APPLICATION_ID);

    const pathRow = audit.find((a) => a.action === 'decision.credit_pull_path');
    expect(pathRow?.after?.creditPullPath).toBe('riskscore-fallback');
    expect(audit.some((a) => a.action === 'application.declined')).toBe(true);
  });

  it('threads mlaCovered from the pull into the decision-path audit', async () => {
    const { prisma, audit } = makeFakePrisma(/* riskScore */ null);
    const creditPull = creditPullStub({
      status: 'ok',
      pull: {
        fico: 760,
        vantage: 770,
        dti: 0.2,
        openTradelines: 5,
        mlaCovered: true, // covered servicemember
        permissiblePurpose: 'consumer_initiated_credit_transaction',
        snapshotId: 'crs-snap-2',
        bureauName: 'crs',
        score: 760,
        scoreModel: 'fico',
        scoreRangeLow: 300,
        scoreRangeHigh: 850,
        keyFactors: [],
      },
    });

    await makeService(prisma, creditPull).evaluate(APPLICATION_ID);

    const pathRow = audit.find((a) => a.action === 'decision.credit_pull_path');
    expect(pathRow?.after?.mlaCovered).toBe(true);
  });
});
