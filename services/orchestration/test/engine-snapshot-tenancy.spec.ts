import { describe, expect, it } from 'vitest';
import { stableJsonSha256, sha256Hex } from '@eazepay/shared-utils';
import {
  ENGINE_CONFIG_V1,
  buildSnapshot,
  fingerprintCatalog,
  type CatalogProductFingerprint,
} from '../src/decision/engine/index.js';

/**
 * ADR-0041 (GAP-1) — reserved multi-tenant catalog scope MUST be byte-identical
 * to the pre-ADR (single global catalog) ids when the scope is null/absent.
 *
 * Why this matters: `effectiveCatalogSnapshotId` is the content-addressed id
 * that every DecisionEvent + replayed §615(a) basis is bound to, for the
 * 25-month FCRA/ECOA retention window. If reserving the tenancy seam moved any
 * unscoped id, it would re-mean every historical decision — an audit lie. These
 * tests pin the LITERAL hashes for the unscoped path; if they ever change, the
 * seam was widened in a non-additive way and the change must be rejected.
 */

// Fixture matches engine-snapshot.spec.ts exactly so the two suites pin the
// same canonical catalog.
const productA: CatalogProductFingerprint = {
  lenderProductId: 'lp_a',
  lenderId: 'l_a',
  tier: 'A',
  minAmountCents: '100000',
  maxAmountCents: '5000000',
  minTermMonths: 6,
  maxTermMonths: 60,
  permittedStates: ['TX', 'CA', 'NY'],
  permittedBrands: ['medpay', 'direct'],
  enabled: true,
  priority: 10,
};
const productB: CatalogProductFingerprint = {
  lenderProductId: 'lp_b',
  lenderId: 'l_b',
  tier: 'B',
  minAmountCents: '50000',
  maxAmountCents: '2000000',
  minTermMonths: 3,
  maxTermMonths: 48,
  permittedStates: [],
  permittedBrands: [],
  enabled: true,
  priority: 20,
};

// Captured from the pre-ADR-0041 implementation (and re-verified against an
// inline legacy normaliser). These are FROZEN: a change here means the unscoped
// `effectiveCatalogSnapshotId` moved.
const LEGACY_FINGERPRINT = '59cea36888a1de00a46f7d620f4da0a3cf993e57e520a84e391fdec041106ed8';
const LEGACY_SNAPSHOT_ID = '34d3eee56376f42a25d1fdf0a6953e9a1bfa3160c43517d9853fd66d0b8b1926';

/** The exact pre-ADR-0041 fingerprint algorithm, inlined as the reference. */
function legacyFingerprint(products: readonly CatalogProductFingerprint[]): string {
  const normalised = products
    .map((p) => ({
      ...p,
      permittedStates: [...p.permittedStates].sort(),
      permittedBrands: [...p.permittedBrands].sort(),
    }))
    .sort((a, b) => a.lenderProductId.localeCompare(b.lenderProductId));
  return stableJsonSha256(normalised);
}

describe('ADR-0041 GAP-1 — reserved tenant scope is byte-identical when unscoped', () => {
  it('fingerprintCatalog equals the FROZEN legacy hash for products with no scope', () => {
    expect(fingerprintCatalog([productA, productB])).toBe(LEGACY_FINGERPRINT);
  });

  it('fingerprintCatalog equals an inline re-derivation of the legacy algorithm', () => {
    expect(fingerprintCatalog([productA, productB])).toBe(legacyFingerprint([productA, productB]));
  });

  it('buildSnapshot (no catalogScope) equals the FROZEN legacy snapshot id', () => {
    const fp = fingerprintCatalog([productA, productB]);
    expect(buildSnapshot({ catalogFingerprint: fp }).snapshotId).toBe(LEGACY_SNAPSHOT_ID);
    // and equals the raw content-address sha256(configDigest:fingerprint)
    const expected = sha256Hex(`${stableJsonSha256(ENGINE_CONFIG_V1)}:${fp}`);
    expect(buildSnapshot({ catalogFingerprint: fp }).snapshotId).toBe(expected);
  });

  it('explicit { merchantId: null, marketplaceId: null } === absent scope (no id drift)', () => {
    const fp = fingerprintCatalog([productA, productB]);
    expect(
      buildSnapshot({
        catalogFingerprint: fp,
        catalogScope: { merchantId: null, marketplaceId: null },
      }).snapshotId,
    ).toBe(LEGACY_SNAPSHOT_ID);
  });

  it('explicit null per-row scope on a product === omitting it (no fingerprint drift)', () => {
    const scopedNull: CatalogProductFingerprint = {
      ...productA,
      merchantId: null,
      marketplaceId: null,
    };
    expect(fingerprintCatalog([scopedNull, productB])).toBe(LEGACY_FINGERPRINT);
  });
});

describe('ADR-0041 GAP-1 — a NON-null scope yields a distinct id (additive, no collision)', () => {
  it('catalog-level merchant scope changes the snapshot id', () => {
    const fp = fingerprintCatalog([productA, productB]);
    const scoped = buildSnapshot({
      catalogFingerprint: fp,
      catalogScope: { merchantId: 'merchant_1' },
    });
    expect(scoped.snapshotId).not.toBe(LEGACY_SNAPSHOT_ID);
  });

  it('two different merchants do NOT collide onto the same catalog snapshot id', () => {
    const fp = fingerprintCatalog([productA, productB]);
    const a = buildSnapshot({ catalogFingerprint: fp, catalogScope: { merchantId: 'm_a' } });
    const b = buildSnapshot({ catalogFingerprint: fp, catalogScope: { merchantId: 'm_b' } });
    expect(a.snapshotId).not.toBe(b.snapshotId);
  });

  it('a per-row merchant scope changes the catalog fingerprint (byte-identical rows do not collide)', () => {
    const m1: CatalogProductFingerprint = { ...productA, merchantId: 'm_1' };
    const m2: CatalogProductFingerprint = { ...productA, merchantId: 'm_2' };
    expect(fingerprintCatalog([m1, productB])).not.toBe(fingerprintCatalog([m2, productB]));
    // ...and both differ from the unscoped fingerprint.
    expect(fingerprintCatalog([m1, productB])).not.toBe(LEGACY_FINGERPRINT);
  });
});
