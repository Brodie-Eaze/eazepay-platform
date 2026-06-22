import { describe, expect, it } from 'vitest';
import {
  InMemoryDecisionRepository,
  buildFeatureVector,
  DECISION_EVENT_SCHEMA_VERSION,
  FEATURE_SCHEMA_VERSION,
  type CanonicalPrequal,
  type DecisionEventRow,
  type DurableDecisionWrite,
} from '../src/decision/engine/index.js';
import type { DecisionDisposition } from '../src/decision/engine/aggregate.js';

/**
 * InMemoryDecisionRepository.listDecisionsForFairLending (ADR-0039). Asserts the
 * monitor window read joins records (disposition + decidedAt) to their captured
 * events (state/tier/brand on the allow-listed feature vector) and projects the
 * PII-FREE monitor shape — mirroring the Prisma adapter's `decision_records ⨝
 * decision_events` query so the two adapters agree on contract.
 */

const prequal = (o: Partial<CanonicalPrequal>): CanonicalPrequal => ({
  tier: 'B',
  ficoBand: 710,
  dti: 0.34,
  openTradelines: 6,
  amountCents: 800_000,
  annualIncomeCents: 8_400_000,
  state: 'TX',
  brand: 'direct',
  ...o,
});

let seq = 0;
function uuid(): string {
  seq += 1;
  return `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`;
}

function write(
  id: string,
  disposition: DecisionDisposition,
  decidedAt: Date,
): DurableDecisionWrite {
  const retain = new Date(decidedAt.getTime() + 1);
  return {
    record: {
      id,
      applicationId: uuid(),
      merchantId: null,
      idempotencyKey: `${id}:hash`,
      disposition,
      reasonCodes: [],
      offerCount: disposition === 'OFFERS' ? 1 : 0,
      policyVersion: 'p1',
      ruleVersion: 'r1',
      scorerVersion: 's1',
      effectiveCatalogSnapshotId: 'snap',
      basisFingerprint: 'fp',
      offersValidUntil: retain,
      retainUntil: retain,
      decidedAt,
    },
    basis: {
      decisionId: id,
      ciphertext: 'ct',
      fingerprint: 'fp',
      inputsHash: 'ih',
      schemaVersion: 1,
      retainUntil: retain,
    },
    audit: {
      actorType: 'system',
      actorId: null,
      action: 'decision.decided',
      targetType: 'decision',
      targetId: id,
      after: {
        decisionId: id,
        idempotencyKey: `${id}:hash`,
        disposition,
        reasonCodes: [],
        offerCount: 0,
        versions: {
          policyVersion: 'p1',
          ruleVersion: 'r1',
          scorerVersion: 's1',
          effectiveCatalogSnapshotId: 'snap',
        },
        basisFingerprint: 'fp',
      },
    },
    idempotency: {
      key: `${id}:hash`,
      method: 'POST',
      path: '/v1/decide',
      requestHash: 'rh',
      responseCode: 200,
      responseBody: { rankedLenders: [] } as never,
    },
  };
}

function event(
  id: string,
  p: CanonicalPrequal,
  disposition: DecisionDisposition,
): DecisionEventRow {
  return {
    decisionId: id,
    applicationId: uuid(),
    merchantId: null,
    highsaleSnapshotId: null,
    featureVector: buildFeatureVector(p),
    featureSchemaVersion: FEATURE_SCHEMA_VERSION,
    configVersion: 'cfg',
    engineVersion: {
      policyVersion: 'p1',
      ruleVersion: 'r1',
      scorerVersion: 's1',
      effectiveCatalogSnapshotId: 'snap',
    },
    eligibilityResults: [],
    propensityScore: 50,
    scoreContributions: [],
    disposition,
    offers: [],
    reasonCodes: [],
    incompleteFields: [],
    outcome: null,
    eventSchemaVersion: DECISION_EVENT_SCHEMA_VERSION,
  };
}

describe('InMemoryDecisionRepository.listDecisionsForFairLending', () => {
  it('projects records + captured events into the PII-free monitor shape', async () => {
    const repo = new InMemoryDecisionRepository();
    const now = new Date('2026-06-21T00:00:00.000Z');

    const a = uuid();
    await repo.persist(write(a, 'OFFERS', now));
    await repo.captureEvent(
      event(a, prequal({ state: 'TX', tier: 'A', brand: 'medpay' }), 'OFFERS'),
    );

    const b = uuid();
    await repo.persist(write(b, 'ADVERSE_ACTION', now));
    await repo.captureEvent(event(b, prequal({ state: 'CA', tier: 'D' }), 'ADVERSE_ACTION'));

    const since = new Date(now.getTime() - 1000);
    const rows = await repo.listDecisionsForFairLending({ since });

    expect(rows).toHaveLength(2);
    const offers = rows.find((r) => r.favorable);
    const decline = rows.find((r) => !r.favorable);
    expect(offers).toMatchObject({ favorable: true, state: 'TX', tier: 'A', brand: 'medpay' });
    expect(decline).toMatchObject({ favorable: false, state: 'CA', tier: 'D', brand: 'direct' });

    // PII-free shape: the monitor keys + the sealed-resolver join reference
    // (highsaleSnapshotId — a FK, NOT PII; ADR-0043), nothing else.
    expect(Object.keys(rows[0]).sort()).toEqual([
      'brand',
      'favorable',
      'highsaleSnapshotId',
      'state',
      'tier',
    ]);
  });

  it('excludes rows decided before the window', async () => {
    const repo = new InMemoryDecisionRepository();
    const old = uuid();
    await repo.persist(write(old, 'OFFERS', new Date('2020-01-01T00:00:00.000Z')));
    await repo.captureEvent(event(old, prequal({}), 'OFFERS'));

    const rows = await repo.listDecisionsForFairLending({
      since: new Date('2026-01-01T00:00:00.000Z'),
    });
    expect(rows).toHaveLength(0);
  });

  it('excludes records that have no captured event (group inputs live on the event)', async () => {
    const repo = new InMemoryDecisionRepository();
    const now = new Date('2026-06-21T00:00:00.000Z');
    const id = uuid();
    await repo.persist(write(id, 'OFFERS', now));
    // no captureEvent → no group inputs → excluded
    const rows = await repo.listDecisionsForFairLending({ since: new Date(now.getTime() - 1000) });
    expect(rows).toHaveLength(0);
  });
});
