import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getDocStatusOverride,
  setDocStatus,
  isDocStatus,
  snapshot,
  serverSnapshot,
  subscribe,
} from './onboarding-docs-store';

/**
 * The store reads/writes window.localStorage. vitest runs in the `node`
 * environment (see vitest.config.ts), so we stub a minimal in-memory
 * localStorage + window before each test. Mirrors
 * onboarding-status-store.spec.ts.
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

describe('onboarding-docs-store', () => {
  it('returns null override on a fresh store', () => {
    expect(getDocStatusOverride('biz_atlas_dental', 'd1')).toBeNull();
  });

  it('records and reads back a doc status override (reload-safe)', () => {
    setDocStatus('biz_atlas_dental', 'd1', 'received');
    expect(getDocStatusOverride('biz_atlas_dental', 'd1')).toBe('received');
    // snapshot reflects the same write — what the page reads via
    // useSyncExternalStore.
    expect(snapshot().overrides['biz_atlas_dental:d1']).toBe('received');
  });

  it('carries the operator-only "waived" status', () => {
    setDocStatus('biz_atlas_dental', 'd1', 'waived');
    expect(getDocStatusOverride('biz_atlas_dental', 'd1')).toBe('waived');
  });

  it('keys overrides by both businessId and docId (no cross-doc bleed)', () => {
    setDocStatus('biz_atlas_dental', 'd1', 'approved');
    setDocStatus('biz_atlas_dental', 'd2', 'requested');
    setDocStatus('biz_pacific_solar', 'd1', 'rejected');
    expect(getDocStatusOverride('biz_atlas_dental', 'd1')).toBe('approved');
    expect(getDocStatusOverride('biz_atlas_dental', 'd2')).toBe('requested');
    expect(getDocStatusOverride('biz_pacific_solar', 'd1')).toBe('rejected');
  });

  it('overwrites an existing override (idempotent transition)', () => {
    setDocStatus('biz_atlas_dental', 'd1', 'received');
    setDocStatus('biz_atlas_dental', 'd1', 'approved');
    expect(getDocStatusOverride('biz_atlas_dental', 'd1')).toBe('approved');
    expect(Object.keys(snapshot().overrides)).toHaveLength(1);
  });

  it('drops malformed entries on read (status validation)', () => {
    window.localStorage.setItem(
      'eazepay_onboarding_docs_v1',
      JSON.stringify({
        overrides: {
          'biz_x:d1': 'not_a_status',
          'biz_y:d2': 'approved',
          'biz_z:d3': 42,
        },
      }),
    );
    expect(getDocStatusOverride('biz_x', 'd1')).toBeNull();
    expect(getDocStatusOverride('biz_y', 'd2')).toBe('approved');
    expect(getDocStatusOverride('biz_z', 'd3')).toBeNull();
  });

  it('isDocStatus guards the valid set', () => {
    expect(isDocStatus('requested')).toBe(true);
    expect(isDocStatus('waived')).toBe(true);
    expect(isDocStatus('approved')).toBe(true);
    expect(isDocStatus('nope')).toBe(false);
    expect(isDocStatus(42)).toBe(false);
    expect(isDocStatus(null)).toBe(false);
  });

  it('notifies subscribers on write', () => {
    const onChange = vi.fn();
    const unsub = subscribe(onChange);
    setDocStatus('biz_atlas_dental', 'd1', 'received');
    expect(onChange).toHaveBeenCalled();
    unsub();
    setDocStatus('biz_atlas_dental', 'd1', 'approved');
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it('serverSnapshot is always the empty store (SSR-safe)', () => {
    setDocStatus('biz_atlas_dental', 'd1', 'approved');
    expect(serverSnapshot().overrides).toEqual({});
  });
});
