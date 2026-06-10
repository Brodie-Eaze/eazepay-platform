import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getAddedLenders,
  addLender,
  updateLender,
  mergeLenders,
  findMergedLender,
  subscribe,
  snapshot,
  serverSnapshot,
  newLenderId,
  slugifyLenderName,
  type StoredLender,
} from './lender-store';
import type { MarketplaceLenderRow } from './marketplace-data';

/**
 * The store reads/writes window.localStorage. vitest runs in the `node`
 * environment, so we stub a minimal in-memory localStorage + window before
 * each test. Mirrors vertical-lender-store.spec.ts 1:1.
 */
beforeEach(() => {
  const map = new Map<string, string>();
  const localStorage = {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
    removeItem: (k: string) => void map.delete(k),
    clear: () => map.clear(),
  };
  const listeners = new Set<(e: { key: string | null }) => void>();
  vi.stubGlobal('window', {
    localStorage,
    addEventListener: (_: string, fn: (e: { key: string | null }) => void) => listeners.add(fn),
    removeEventListener: (_: string, fn: (e: { key: string | null }) => void) =>
      listeners.delete(fn),
    dispatchEvent: (e: { key: string | null }) => {
      listeners.forEach((fn) => fn(e));
      return true;
    },
  });
  vi.stubGlobal(
    'StorageEvent',
    class {
      key: string | null;
      constructor(_type: string, init: { key?: string | null }) {
        this.key = init.key ?? null;
      }
    },
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const SEED: MarketplaceLenderRow[] = [
  {
    id: 'ml_seed_a',
    marketplaceId: 'mkt_engine_tech',
    externalLenderId: 'seed_A',
    legalName: 'Seed A Finance, LLC',
    displayName: 'Seed A',
    servesTiers: ['prime', 'near_prime'],
    brands: ['medpay'],
    minAmountCents: 100_000,
    maxAmountCents: 50_000_00,
    minScore: 660,
    permittedStates: [],
    globallyEnabled: true,
    syncedAt: '2026-05-04T06:00:00Z',
  },
];

function makeLender(overrides: Partial<StoredLender> = {}): StoredLender {
  return {
    id: 'ml_added_x',
    marketplaceId: 'mkt_in_house',
    externalLenderId: 'added_X',
    legalName: 'Added X Capital LLC',
    displayName: 'Added X',
    servesTiers: ['prime_plus', 'prime'],
    brands: ['tradepay'],
    minAmountCents: 200_000,
    maxAmountCents: 80_000_00,
    minScore: 700,
    permittedStates: ['CA', 'TX'],
    globallyEnabled: true,
    syncedAt: '2026-06-10T00:00:00Z',
    apiBaseUrl: 'https://api.addedx.example.com',
    kickbackBps: 250,
    ...overrides,
  };
}

describe('lender-store', () => {
  it('returns no added lenders on a fresh store; merge is just the seed', () => {
    expect(getAddedLenders()).toEqual([]);
    expect(mergeLenders(SEED).map((l) => l.id)).toEqual(['ml_seed_a']);
    expect(snapshot().added).toEqual({});
  });

  it('adds a lender that appears in the merged list and resolves by id (reload-safe)', () => {
    addLender(makeLender());
    expect(getAddedLenders().map((l) => l.id)).toEqual(['ml_added_x']);
    const merged = mergeLenders(SEED);
    expect(merged.map((l) => l.id).sort()).toEqual(['ml_added_x', 'ml_seed_a']);
    const found = findMergedLender('ml_added_x', SEED);
    expect(found?.displayName).toBe('Added X');
    expect(found?.kickbackBps).toBe(250);
  });

  it('re-adding the same id overwrites (idempotent on retry)', () => {
    addLender(makeLender({ displayName: 'First' }));
    addLender(makeLender({ displayName: 'Second' }));
    expect(getAddedLenders()).toHaveLength(1);
    expect(findMergedLender('ml_added_x', SEED)?.displayName).toBe('Second');
  });

  it('rejects an invalid record', () => {
    // minScore as a string violates the contract.
    expect(() => addLender(makeLender({ minScore: 'bad' as unknown as number }))).toThrow();
    expect(getAddedLenders()).toEqual([]);
  });

  it('patches a SEED lender and the patch wins at read time', () => {
    updateLender('ml_seed_a', { globallyEnabled: false, minScore: 720 });
    const found = findMergedLender('ml_seed_a', SEED);
    expect(found?.globallyEnabled).toBe(false);
    expect(found?.minScore).toBe(720);
    // The seed fixture itself is untouched (override is read-time).
    expect(SEED[0]!.globallyEnabled).toBe(true);
  });

  it('patches an ADDED lender by folding into its record', () => {
    addLender(makeLender());
    updateLender('ml_added_x', { globallyEnabled: false });
    expect(getAddedLenders()[0]!.globallyEnabled).toBe(false);
    expect(findMergedLender('ml_added_x', SEED)?.globallyEnabled).toBe(false);
  });

  it('drops unknown patch keys (defensive sanitization)', () => {
    updateLender('ml_seed_a', { foo: 'bar', globallyEnabled: false } as never);
    expect(snapshot().patches['ml_seed_a']).toEqual({ globallyEnabled: false });
  });

  it('a no-op patch (no recognised keys) does not write', () => {
    updateLender('ml_seed_a', { foo: 'bar' } as never);
    expect(snapshot().patches['ml_seed_a']).toBeUndefined();
  });

  it('notifies subscribers on write', () => {
    let hits = 0;
    const unsub = subscribe(() => void hits++);
    addLender(makeLender());
    expect(hits).toBe(1);
    unsub();
    updateLender('ml_added_x', { globallyEnabled: false });
    expect(hits).toBe(1); // no further calls after unsubscribe
  });

  it('serverSnapshot is always the empty store (SSR seed)', () => {
    addLender(makeLender());
    expect(serverSnapshot()).toEqual({ added: {}, patches: {} });
  });

  it('survives a corrupt localStorage payload (drops to empty)', () => {
    window.localStorage.setItem('eazepay_lender_store_v1', '{not json');
    expect(getAddedLenders()).toEqual([]);
    expect(mergeLenders(SEED).map((l) => l.id)).toEqual(['ml_seed_a']);
  });

  it('drops a corrupt added entry but keeps valid ones', () => {
    window.localStorage.setItem(
      'eazepay_lender_store_v1',
      JSON.stringify({ added: { good: makeLender(), bad: { id: 'x' } }, patches: {} }),
    );
    expect(getAddedLenders().map((l) => l.id)).toEqual(['ml_added_x']);
  });

  it('newLenderId is slug-prefixed and unique per call', () => {
    expect(slugifyLenderName('  Helia Medical & Co!! ')).toBe('helia_medical_co');
    const a = newLenderId('Helia Medical');
    const b = newLenderId('Helia Medical');
    expect(a.startsWith('ml_helia_medical_')).toBe(true);
    expect(a).not.toBe(b);
  });
});
