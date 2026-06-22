/**
 * SealedProxyInputResolver — ZIP→ZCTA crosswalk + geo-match alert (ADR-0043).
 *
 * Guards the fair-lending blind spot: the resolver set the BISG geo key to the
 * consumer's USPS 5-digit ZIP, but the demographic reference is keyed by ZCTA, so
 * a raw ZIP silently MISSED the geo prior and degraded `bisg_full` toward
 * surname-only. The fix maps ZIP → ZCTA through an injected crosswalk and surfaces
 * a geo-match-rate gauge + `geo_match_rate` alert when the hit-rate is low (or no
 * crosswalk is bound) so the degradation is VISIBLE, never silent.
 *
 * The resolver is constructed directly with faithful fakes for Prisma + the PII
 * vault (the crosswalk + metrics behaviour is what we assert) — no Nest container.
 */

import { describe, expect, it, vi } from 'vitest';
import { ZipZctaCrosswalk } from '@eazepay/service-orchestration';
import type { DecisionMetricsPort, FairLendingDecisionRow } from '@eazepay/service-orchestration';
import { SealedProxyInputResolver } from '../src/app/sealed-proxy-input-resolver.js';

/** A faithful Prisma fake: snapshot → application(userId) → consumerProfile. */
function fakePrisma(opts: { zipByUser: Record<string, string | null> }) {
  return {
    highsaleSnapshot: {
      findUnique: async ({ where }: { where: { id: string } }) => ({
        application: { userId: `user-for-${where.id}` },
      }),
    },
    consumerProfile: {
      findUnique: async ({ where }: { where: { userId: string } }) => {
        if (!(where.userId in opts.zipByUser)) return null;
        // Carry the userId through the ciphertext so the vault fake can recover it.
        return {
          piiCiphertext: Buffer.from(where.userId),
          piiNonce: Buffer.from('n'),
          dataKeyCiphertext: Buffer.from('k'),
          kekId: 'kek',
          piiSchemaVersion: 1,
        };
      },
    },
  } as never;
}

/** A vault fake: "decrypts" the carried userId back to a PII object with the ZIP. */
function fakeVault(zipByUser: Record<string, string | null>) {
  return {
    open: async (_userId: never, env: { ciphertext: Buffer }) => {
      const userId = env.ciphertext.toString('utf8');
      const zip = zipByUser[userId];
      return {
        legalName: { first: 'A', last: 'Garcia' },
        address: zip === null ? undefined : { zip },
      };
    },
  } as never;
}

function rows(ids: string[]): FairLendingDecisionRow[] {
  return ids.map(
    (id): FairLendingDecisionRow => ({
      highsaleSnapshotId: id,
      state: 'TX',
      favorable: true,
      tier: 'A',
      brand: 'medpay',
    }),
  );
}

function captureMetrics() {
  const geoMatchRates: number[] = [];
  const metrics: DecisionMetricsPort = {
    recordDecision: vi.fn(),
    recordLatency: vi.fn(),
    recordFailure: vi.fn(),
    recordCreditPullFallback: vi.fn(),
    recordDlqWrite: vi.fn(),
    recordGeoMatchRate: (ratio: number) => geoMatchRates.push(ratio),
  };
  return { metrics, geoMatchRates };
}

describe('SealedProxyInputResolver — ZIP→ZCTA crosswalk', () => {
  it('maps a ZIP to its ZCTA so the geo key matches the ZCTA-keyed reference', async () => {
    const zipByUser = { 'user-for-s1': '78201' };
    const crosswalk = new ZipZctaCrosswalk([{ zip: '78201', zcta: '48201_tract_a' }]);
    const { metrics, geoMatchRates } = captureMetrics();

    const resolver = new SealedProxyInputResolver(
      fakePrisma({ zipByUser }),
      fakeVault(zipByUser),
      crosswalk,
      metrics,
    );

    const out = await resolver.resolve(rows(['s1']));
    expect(out[0].surname).toBe('Garcia');
    // The geo key is the ZCTA, NOT the raw ZIP — this is the whole fix.
    expect(out[0].geoKey).toBe('48201_tract_a');
    expect(geoMatchRates).toEqual([1]); // 1/1 ZIPs matched
  });

  it('a ZIP with no ZCTA (PO-box / point ZIP) yields a null geo key + counts as a miss', async () => {
    const zipByUser = { 'user-for-s1': '00001' }; // not in the crosswalk
    const crosswalk = new ZipZctaCrosswalk([{ zip: '78201', zcta: '48201_tract_a' }]);
    const { metrics, geoMatchRates } = captureMetrics();

    const resolver = new SealedProxyInputResolver(
      fakePrisma({ zipByUser }),
      fakeVault(zipByUser),
      crosswalk,
      metrics,
    );

    const out = await resolver.resolve(rows(['s1']));
    expect(out[0].geoKey).toBeNull(); // never hands a raw ZIP to the ZCTA reference
    expect(geoMatchRates).toEqual([0]); // 0/1 matched
  });

  it('emits the geo-match-rate gauge as matched/attempted over the pass', async () => {
    const zipByUser = {
      'user-for-s1': '78201', // hits
      'user-for-s2': '90011', // hits
      'user-for-s3': '00001', // misses (not in crosswalk)
    };
    const crosswalk = new ZipZctaCrosswalk([
      { zip: '78201', zcta: '48201_tract_a' },
      { zip: '90011', zcta: '06037_tract_b' },
    ]);
    const { metrics, geoMatchRates } = captureMetrics();

    const resolver = new SealedProxyInputResolver(
      fakePrisma({ zipByUser }),
      fakeVault(zipByUser),
      crosswalk,
      metrics,
    );

    await resolver.resolve(rows(['s1', 's2', 's3']));
    expect(geoMatchRates).toEqual([0.6667]); // 2/3, rounded to 4dp
  });

  it('does NOT emit a gauge when no profile carried a ZIP (no false zero)', async () => {
    const zipByUser = { 'user-for-s1': null }; // profile exists but no address
    const crosswalk = new ZipZctaCrosswalk([{ zip: '78201', zcta: '48201_tract_a' }]);
    const { metrics, geoMatchRates } = captureMetrics();

    const resolver = new SealedProxyInputResolver(
      fakePrisma({ zipByUser }),
      fakeVault(zipByUser),
      crosswalk,
      metrics,
    );

    await resolver.resolve(rows(['s1']));
    expect(geoMatchRates).toEqual([]); // geoAttempted == 0 → no gauge
  });
});

describe('SealedProxyInputResolver — no crosswalk bound (the legacy mismatch is made LOUD)', () => {
  it('passes the raw ZIP but logs a geo_match_rate alert (crosswalkBound:false)', async () => {
    const zipByUser = { 'user-for-s1': '78201' };
    const { metrics, geoMatchRates } = captureMetrics();
    const resolver = new SealedProxyInputResolver(
      fakePrisma({ zipByUser }),
      fakeVault(zipByUser),
      null, // NO crosswalk
      metrics,
    );
    const errorSpy = vi
      .spyOn((resolver as unknown as { logger: { error: () => void } }).logger, 'error')
      .mockImplementation(() => undefined);

    const out = await resolver.resolve(rows(['s1']));
    // Legacy behaviour: the raw ZIP is still passed (so the monitor isn't worse
    // off than before) — but it is NOT counted as matched and the alert fires.
    expect(out[0].geoKey).toBe('78201');
    expect(geoMatchRates).toEqual([0]); // raw ZIP never counts as a ZCTA match
    expect(errorSpy).toHaveBeenCalledTimes(1);
    const arg = errorSpy.mock.calls[0][0] as Record<string, unknown>;
    expect(arg.signal).toBe('geo_match_rate');
    expect(arg.crosswalkBound).toBe(false);
  });
});
