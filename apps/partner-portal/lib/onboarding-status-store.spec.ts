import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getStatusOverride,
  setStatus,
  markClosed,
  isClosed,
  getPromotedPartners,
  promoteToDirectory,
  snapshot,
  serverSnapshot,
  subscribe,
  type PromotedPartner,
} from './onboarding-status-store';

/**
 * The store reads/writes window.localStorage. vitest runs in the `node`
 * environment (see vitest.config.ts), so we stub a minimal in-memory
 * localStorage + window before each test.
 */
const partner: PromotedPartner = {
  id: 'biz_atlas_dental',
  legalName: 'Atlas Dental Group, LLC',
  email: 'lena@atlasdental.com',
  phone: '+1 (512) 555-0142',
  product: 'MedPay',
  approvedOn: '2026-06-10',
};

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
    addEventListener: (_: string, fn: (e: { key: string | null }) => void) =>
      listeners.add(fn),
    removeEventListener: (_: string, fn: (e: { key: string | null }) => void) =>
      listeners.delete(fn),
    dispatchEvent: (e: { key: string | null }) => {
      listeners.forEach((fn) => fn(e));
      return true;
    },
  });
  // The store builds a StorageEvent on write; node has no StorageEvent, so
  // route it through the same shape the stubbed window understands.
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

describe('onboarding-status-store', () => {
  it('returns null override and empty promoted on a fresh store', () => {
    expect(getStatusOverride('biz_atlas_dental')).toBeNull();
    expect(getPromotedPartners()).toEqual([]);
  });

  it('records and reads back a status override (reload-safe)', () => {
    setStatus('biz_atlas_dental', 'approved');
    expect(getStatusOverride('biz_atlas_dental')).toBe('approved');
    // snapshot reflects the same write — what the pages read via
    // useSyncExternalStore.
    expect(snapshot().overrides['biz_atlas_dental']).toBe('approved');
  });

  it('carries the non-seed "paused" override', () => {
    setStatus('biz_pacific_solar', 'paused');
    expect(getStatusOverride('biz_pacific_solar')).toBe('paused');
  });

  it('promotes a partner and is idempotent on id', () => {
    promoteToDirectory(partner);
    promoteToDirectory(partner);
    const rows = getPromotedPartners();
    expect(rows).toHaveLength(1);
    expect(rows[0]!).toMatchObject({ id: 'biz_atlas_dental', product: 'MedPay' });
  });

  it('newest promotion is first; re-promote updates in place', () => {
    promoteToDirectory(partner);
    promoteToDirectory({ ...partner, id: 'biz_pacific_solar', legalName: 'Pacific Solar Co.' });
    promoteToDirectory({ ...partner, approvedOn: '2026-06-11' });
    const rows = getPromotedPartners();
    expect(rows).toHaveLength(2);
    expect(rows[0]!.id).toBe('biz_atlas_dental');
    expect(rows[0]!.approvedOn).toBe('2026-06-11');
  });

  it('tracks the closed flag idempotently', () => {
    expect(isClosed('biz_atlas_dental')).toBe(false);
    markClosed('biz_atlas_dental');
    markClosed('biz_atlas_dental');
    expect(isClosed('biz_atlas_dental')).toBe(true);
  });

  it('drops malformed entries on read (status + product validation)', () => {
    window.localStorage.setItem(
      'eazepay_onboarding_status_v1',
      JSON.stringify({
        overrides: { biz_x: 'not_a_status', biz_y: 'declined' },
        closed: ['biz_z', 42],
        promoted: [
          { id: 'biz_bad', legalName: 'Bad', email: 'e@e.com', product: 'NopePay', approvedOn: '2026-01-01' },
          { id: 'biz_ok', legalName: 'OK', email: 'e@e.com', product: 'TradePay', approvedOn: '2026-01-01' },
        ],
      }),
    );
    expect(getStatusOverride('biz_x')).toBeNull();
    expect(getStatusOverride('biz_y')).toBe('declined');
    expect(isClosed('biz_z')).toBe(true);
    const promoted = getPromotedPartners();
    expect(promoted).toHaveLength(1);
    expect(promoted[0]!.id).toBe('biz_ok');
  });

  it('notifies subscribers on write', () => {
    const onChange = vi.fn();
    const unsub = subscribe(onChange);
    setStatus('biz_atlas_dental', 'declined');
    expect(onChange).toHaveBeenCalled();
    unsub();
    setStatus('biz_atlas_dental', 'approved');
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it('serverSnapshot is always the empty store (SSR-safe)', () => {
    setStatus('biz_atlas_dental', 'approved');
    expect(serverSnapshot().overrides).toEqual({});
    expect(serverSnapshot().promoted).toEqual([]);
  });
});
