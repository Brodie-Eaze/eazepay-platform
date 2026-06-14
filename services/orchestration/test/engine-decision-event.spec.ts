import { describe, expect, it } from 'vitest';
import { sha256Hex } from '@eazepay/shared-utils';
import {
  aggregateDecision,
  assertFeatureVectorFairLending,
  buildDecisionEvent,
  buildFeatureVector,
  persistDecision,
  projectAggregated,
  runDecision,
  serializeBatch,
  toExportRow,
  DECISION_EVENT_SCHEMA_VERSION,
  FEATURE_SCHEMA_VERSION,
  GENESIS_CURSOR,
  IdentityBasisCipher,
  InMemoryDecisionRepository,
  type CanonicalPrequal,
  type CatalogProductFingerprint,
  type DecideRequest,
  type ExportableDecisionEvent,
  type FeatureVector,
  type HighSalePriors,
  type PersistDecisionDeps,
  type PersistDecisionInput,
} from '../src/decision/engine/index.js';

/**
 * Wave 1 — DS/ML data-capture substrate (DecisionEvent + warehouse export).
 *
 * Entirely DB-free: the DecisionRepositoryPort + BasisCipherPort run through
 * the in-memory doubles and the clock/id factory are injected, so every
 * assertion is deterministic and no `@prisma/client` is touched. The export
 * core (serializeBatch / toExportRow) is pure, so its cursor + shape are
 * asserted directly.
 */

// ---- Fixtures --------------------------------------------------------------

/** Baseline applicant: tier B, TX, direct, $10,000, income $96k, FICO 720. */
const prequal: CanonicalPrequal = {
  tier: 'B',
  ficoBand: 720,
  dti: 0.32,
  openTradelines: 6,
  amountCents: 1_000_000,
  annualIncomeCents: 9_600_000,
  state: 'TX',
  brand: 'direct',
  approvabilityPct: 81,
};
const request: DecideRequest = { applicationId: 'app_123', ...prequal };

const priors: HighSalePriors = {
  approvalRate: 0.74,
  isQualified: true,
  confidenceScore: 0.9,
};

const baseProduct: CatalogProductFingerprint = {
  lenderProductId: 'lp_base',
  lenderId: 'l_base',
  tier: 'B',
  minAmountCents: '50000',
  maxAmountCents: '2000000',
  minTermMonths: 3,
  maxTermMonths: 60,
  permittedStates: ['TX', 'CA'],
  permittedBrands: [],
  enabled: true,
  priority: 10,
};
const mk = (o: Partial<CatalogProductFingerprint>): CatalogProductFingerprint => ({
  ...baseProduct,
  ...o,
});

const included1 = mk({ lenderProductId: 'lp_b1', lenderId: 'l_b1', priority: 10 });
const included2 = mk({ lenderProductId: 'lp_b2', lenderId: 'l_b2', priority: 5 });
/** Permitted in CA/NY only — a TX applicant is a GEOGRAPHY knockout (adverse). */
const stateMiss = mk({ lenderProductId: 'lp_st', lenderId: 'l_st', permittedStates: ['CA', 'NY'] });

const offersRun = runDecision(prequal, [included1, included2]);
const offersAggregated = aggregateDecision(prequal, offersRun);

const FIXED_NOW = '2026-06-01T00:00:00.000Z';

function harnessDeps(repo: InMemoryDecisionRepository): {
  deps: PersistDecisionDeps;
  captureErrors: unknown[];
} {
  const captureErrors: unknown[] = [];
  let n = 0;
  const deps: PersistDecisionDeps = {
    repository: repo,
    cipher: new IdentityBasisCipher(),
    now: () => new Date(FIXED_NOW),
    newId: () => `dec_${++n}`,
    onCaptureError: (error) => captureErrors.push(error),
  };
  return { deps, captureErrors };
}

const offersInput: PersistDecisionInput = {
  request,
  runResult: offersRun,
  aggregated: offersAggregated,
  merchantId: 'mer_1',
  highsaleSnapshotId: 'snap_1',
  priors,
};

function must<T>(value: T | undefined | null, what: string): T {
  if (value === undefined || value === null) throw new Error(`expected ${what} to be present`);
  return value;
}

// ---- A decision writes a DecisionEvent with the full feature vector --------

describe('persistDecision — DS/ML capture', () => {
  it('writes exactly one DecisionEvent carrying the full allow-listed feature vector', async () => {
    const repo = new InMemoryDecisionRepository();
    const { deps } = harnessDeps(repo);

    const result = await persistDecision(offersInput, deps);
    expect(result.replayed).toBe(false);
    expect(repo.eventCount).toBe(1);

    const event = must(repo.getEvent('dec_1'), 'decision event');

    // Join keys + tenant + the encrypted-HighSale REFERENCE (never raw PII).
    expect(event.decisionId).toBe('dec_1');
    expect(event.applicationId).toBe('app_123');
    expect(event.merchantId).toBe('mer_1');
    expect(event.highsaleSnapshotId).toBe('snap_1');

    // Full feature vector: every allow-listed credit/loan signal + priors.
    expect(event.featureVector).toEqual({
      featureSchemaVersion: FEATURE_SCHEMA_VERSION,
      tier: 'B',
      ficoBand: 720,
      dti: 0.32,
      openTradelines: 6,
      approvabilityPct: 81,
      amountCents: 1_000_000,
      annualIncomeCents: 9_600_000,
      state: 'TX',
      brand: 'direct',
      priorApprovalRate: 0.74,
      priorIsQualified: true,
      priorConfidenceScore: 0.9,
    });

    // Version pins (SR 11-7), eligibility, propensity + signed contributions.
    expect(event.configVersion).toBe(offersRun.snapshot.configDigest);
    expect(event.engineVersion).toEqual(offersRun.snapshot.versions);
    // Mirrors wire rankedLenders order — l_b2 (priority 5) ranks ahead of l_b1.
    expect(event.eligibilityResults).toEqual([
      { lenderId: 'l_b2', included: true, reasonCode: null, regBReasonCode: null },
      { lenderId: 'l_b1', included: true, reasonCode: null, regBReasonCode: null },
    ]);
    expect(event.propensityScore).toBeGreaterThan(0);
    expect(event.scoreContributions.length).toBeGreaterThan(0);

    // Disposition + offers + reason codes + the nullable outcome slot.
    expect(event.disposition).toBe('OFFERS');
    expect(event.offers).toHaveLength(2);
    expect(event.reasonCodes).toEqual([]);
    expect(event.outcome).toBeNull();
    expect(event.eventSchemaVersion).toBe(DECISION_EVENT_SCHEMA_VERSION);
  });

  it('captures an ADVERSE_ACTION decision with the ordered Reg B reason codes + per-lender exclusion', async () => {
    const repo = new InMemoryDecisionRepository();
    const { deps } = harnessDeps(repo);
    const run = runDecision(prequal, [stateMiss]);
    const aggregated = aggregateDecision(prequal, run);
    expect(aggregated.disposition).toBe('ADVERSE_ACTION');

    await persistDecision({ request, runResult: run, aggregated }, deps);
    const event = must(repo.getEvent('dec_1'), 'decision event');

    expect(event.disposition).toBe('ADVERSE_ACTION');
    expect(event.reasonCodes).toEqual(['GEOGRAPHY']);
    expect(event.offers).toEqual([]);
    expect(event.eligibilityResults).toEqual([
      {
        lenderId: 'l_st',
        included: false,
        reasonCode: 'state_not_permitted',
        regBReasonCode: 'GEOGRAPHY',
      },
    ]);
    // No merchant / snapshot supplied on this run — both null, not absent.
    expect(event.merchantId).toBeNull();
    expect(event.highsaleSnapshotId).toBeNull();
  });

  it('does NOT fail the decision when capture throws (best-effort)', async () => {
    const repo = new InMemoryDecisionRepository();
    const { deps, captureErrors } = harnessDeps(repo);
    repo.captureShouldThrow = new Error('capture_db_down');

    const result = await persistDecision(offersInput, deps);

    // The decision still succeeds + is durable; only the capture was skipped.
    expect(result.replayed).toBe(false);
    expect(result.decisionId).toBe('dec_1');
    expect(repo.size).toBe(1);
    expect(repo.getRecord('dec_1')).toBeDefined();
    expect(repo.eventCount).toBe(0);
    expect(captureErrors).toHaveLength(1);
    expect((captureErrors[0] as Error).message).toBe('capture_db_down');
  });

  it('replay does not write a second DecisionEvent', async () => {
    const repo = new InMemoryDecisionRepository();
    const { deps } = harnessDeps(repo);
    await persistDecision(offersInput, deps);
    const second = await persistDecision(offersInput, deps);
    expect(second.replayed).toBe(true);
    expect(repo.eventCount).toBe(1);
  });
});

// ---- Demographics fixture: NO prohibited field reaches DecisionEvent -------

describe('fair-lending boundary — prohibited basis cannot reach a DecisionEvent', () => {
  /**
   * A hostile upstream payload: the allow-listed prequal PLUS a demographic
   * block (gender / ethnicity / marital status / age / religion). The
   * FeatureVector type makes these structurally unreachable; this proves it at
   * runtime — `buildFeatureVector` reads only by name, so not one demographic
   * key survives into the captured vector.
   */
  const demographicPayload = {
    ...prequal,
    gender: 'female',
    ethnicity: 'hispanic',
    race: 'black',
    maritalStatus: 'married',
    religion: 'none',
    age: 41,
    nationalOrigin: 'mexico',
    numberOfChildren: 2,
  } as unknown as CanonicalPrequal;

  it('strips every demographic field from the built feature vector', () => {
    const vector = buildFeatureVector(demographicPayload, priors);

    const serialised = JSON.stringify(vector);
    expect(serialised).not.toMatch(
      /gender|ethnic|race|marital|religion|"age"|nationalOrigin|children/i,
    );
    // Only the 13 allow-listed keys are present — nothing leaked through.
    expect(Object.keys(vector).sort()).toEqual(
      [
        'amountCents',
        'annualIncomeCents',
        'approvabilityPct',
        'brand',
        'dti',
        'featureSchemaVersion',
        'ficoBand',
        'openTradelines',
        'priorApprovalRate',
        'priorConfidenceScore',
        'priorIsQualified',
        'state',
        'tier',
      ].sort(),
    );
    // The allow-listed signals still came through intact.
    expect(vector.tier).toBe('B');
    expect(vector.annualIncomeCents).toBe(9_600_000);
  });

  it('captures a DecisionEvent with no prohibited field even from a demographic payload', async () => {
    const repo = new InMemoryDecisionRepository();
    const { deps } = harnessDeps(repo);
    const run = runDecision(demographicPayload, [included1, included2]);
    const aggregated = aggregateDecision(demographicPayload, run);

    await persistDecision(
      {
        request: { applicationId: 'app_demo', ...demographicPayload },
        runResult: run,
        aggregated,
        highsaleSnapshotId: 'snap_demo',
        priors,
      },
      deps,
    );

    const event = must(repo.getEvent('dec_1'), 'decision event');
    const eventJson = JSON.stringify(event);
    expect(eventJson).not.toMatch(
      /gender|ethnic|race|marital|religion|"age"|nationalOrigin|children/i,
    );
    // And no direct identifier leaked either.
    expect(eventJson).not.toMatch(/ssn|"dob"|"name"|"email"|"phone"|"address"/i);
  });

  it('assertFeatureVectorFairLending fails CLOSED on a hand-built prohibited column', () => {
    const tainted = {
      ...buildFeatureVector(prequal, priors),
      gender: 'female',
    } as unknown as FeatureVector;
    expect(() => assertFeatureVectorFairLending(tainted)).toThrow(
      /prohibited_basis|unexpected_field/,
    );
  });

  it('assertFeatureVectorFairLending fails CLOSED on a direct identifier', () => {
    const tainted = {
      ...buildFeatureVector(prequal, priors),
      email: 'a@b.com',
    } as unknown as FeatureVector;
    expect(() => assertFeatureVectorFairLending(tainted)).toThrow(
      /direct_identifier|unexpected_field/,
    );
  });

  it('passes a clean, allow-listed vector', () => {
    expect(() => assertFeatureVectorFairLending(buildFeatureVector(prequal, priors))).not.toThrow();
  });
});

// ---- buildDecisionEvent (the pure builder) ---------------------------------

describe('buildDecisionEvent', () => {
  it('defaults priors to null when no soft-pull supplied them', () => {
    const event = buildDecisionEvent({
      decisionId: 'dec_x',
      request,
      runResult: offersRun,
      projected: projectAggregated(offersAggregated),
      merchantId: null,
      highsaleSnapshotId: null,
    });
    expect(event.featureVector.priorApprovalRate).toBeNull();
    expect(event.featureVector.priorIsQualified).toBeNull();
    expect(event.featureVector.priorConfidenceScore).toBeNull();
    expect(event.highsaleSnapshotId).toBeNull();
    expect(event.outcome).toBeNull();
  });
});

// ---- Warehouse export: expected shape --------------------------------------

/** A captured row as the cursor reader hands it over (event + id + createdAt). */
function exportable(
  id: string,
  createdAt: string,
  overrides: Partial<ExportableDecisionEvent> = {},
): ExportableDecisionEvent {
  const event = buildDecisionEvent({
    decisionId: `dec_${id}`,
    request,
    runResult: offersRun,
    projected: projectAggregated(offersAggregated),
    merchantId: 'mer_1',
    highsaleSnapshotId: 'snap_1',
    priors,
  });
  return { ...event, id, createdAt, ...overrides };
}

describe('serializeBatch — export shape', () => {
  it('emits one JSONL line per row in the flat warehouse shape', () => {
    const rows = [
      exportable('11111111-1111-1111-1111-111111111111', '2026-06-01T00:00:00.000Z'),
      exportable('22222222-2222-2222-2222-222222222222', '2026-06-01T00:00:01.000Z'),
    ];
    const batch = serializeBatch(rows, 'decision-events/v1');

    expect(batch.rowCount).toBe(2);
    expect(batch.contentType).toBe('application/x-ndjson');
    expect(batch.body.endsWith('\n')).toBe(true);

    const lines = batch.body.trimEnd().split('\n');
    expect(lines).toHaveLength(2);

    const parsed = JSON.parse(lines[0]!) as ReturnType<typeof toExportRow>;
    // Exactly the flat export columns — feature vector inlined, label nullable.
    expect(Object.keys(parsed).sort()).toEqual(Object.keys(toExportRow(rows[0]!)).sort());
    expect(parsed.decisionId).toBe('dec_11111111-1111-1111-1111-111111111111');
    expect(parsed.featureVector.tier).toBe('B');
    expect(parsed.highsaleSnapshotId).toBe('snap_1');
    expect(parsed.createdAt).toBe('2026-06-01T00:00:00.000Z');
    expect(parsed.outcome).toBeNull();
    // The flat export carries no PII / no prohibited basis.
    expect(lines.join('\n')).not.toMatch(/gender|ethnic|ssn|"dob"|"email"/i);
  });

  it('an empty batch yields no body, no key, and a null cursor', () => {
    const batch = serializeBatch([], 'decision-events/v1');
    expect(batch.body).toBe('');
    expect(batch.objectKey).toBe('');
    expect(batch.rowCount).toBe(0);
    expect(batch.nextCursor).toBeNull();
  });
});

// ---- Warehouse export: cursor watermark advances + is idempotent -----------

describe('serializeBatch — watermark cursor', () => {
  const rows = [
    exportable('11111111-1111-1111-1111-111111111111', '2026-06-01T00:00:00.000Z'),
    exportable('22222222-2222-2222-2222-222222222222', '2026-06-01T00:00:01.000Z'),
    exportable('33333333-3333-3333-3333-333333333333', '2026-06-01T00:00:02.000Z'),
  ];

  it('advances the cursor to the LAST row (createdAt, id)', () => {
    const batch = serializeBatch(rows, 'decision-events/v1');
    expect(batch.nextCursor).toEqual({
      lastCreatedAt: '2026-06-01T00:00:02.000Z',
      lastId: '33333333-3333-3333-3333-333333333333',
    });
  });

  it('strictly advances past the genesis cursor', () => {
    const batch = serializeBatch(rows, 'decision-events/v1');
    expect(batch.nextCursor!.lastCreatedAt > GENESIS_CURSOR.lastCreatedAt).toBe(true);
  });

  it('is idempotent at rest: a re-serialised identical batch yields a byte-identical key + body', () => {
    const a = serializeBatch(rows, 'decision-events/v1');
    const b = serializeBatch([...rows], 'decision-events/v1');
    expect(b.objectKey).toBe(a.objectKey);
    expect(b.body).toBe(a.body);
    expect(b.nextCursor).toEqual(a.nextCursor);
    // The key embeds the content hash, so the same bytes overwrite, not append.
    expect(a.objectKey).toContain(sha256Hex(a.body).slice(0, 16));
  });

  it('a changed batch produces a different object key (no silent collision)', () => {
    const a = serializeBatch(rows, 'decision-events/v1');
    const mutated = [
      ...rows.slice(0, 2),
      exportable('33333333-3333-3333-3333-333333333333', '2026-06-01T00:00:02.000Z', {
        propensityScore: 1,
      }),
    ];
    const b = serializeBatch(mutated, 'decision-events/v1');
    expect(b.objectKey).not.toBe(a.objectKey);
  });

  it('names the object from the FIRST row createdAt + the batch hash, colons stripped', () => {
    const batch = serializeBatch(rows, '/decision-events/v1/');
    // keyPrefix slashes trimmed; ':' and '.' replaced for S3-safe keys.
    expect(batch.objectKey).toMatch(
      /^decision-events\/v1\/2026-06-01T00-00-00-000Z_[0-9a-f]{16}\.jsonl$/,
    );
  });
});
