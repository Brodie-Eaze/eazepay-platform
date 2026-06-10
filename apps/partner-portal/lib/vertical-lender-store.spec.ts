import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  overrideFor,
  setEnabled,
  subscribe,
  snapshot,
  serverSnapshot,
} from './vertical-lender-store';

/**
 * The store reads/writes window.localStorage. vitest runs in the `node`
 * environment, so we stub a minimal in-memory localStorage + window before
 * each test. Mirrors onboarding-status-store.spec.ts 1:1.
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

describe('vertical-lender-store', () => {
  it('returns null on a fresh store (lender default applies)', () => {
    expect(overrideFor('medpay', 'ml_x')).toBeNull();
    expect(snapshot().overrides).toEqual({});
  });

  it('records and reads back a vertical override (reload-safe)', () => {
    setEnabled('tradepay', 'ml_orion', false);
    expect(overrideFor('tradepay', 'ml_orion')).toBe(false);
    expect(snapshot().overrides['tradepay:ml_orion']).toBe(false);
  });

  it('scopes overrides per brand — same lender id, different verticals', () => {
    setEnabled('medpay', 'ml_shared', false);
    setEnabled('coachpay', 'ml_shared', true);
    expect(overrideFor('medpay', 'ml_shared')).toBe(false);
    expect(overrideFor('coachpay', 'ml_shared')).toBe(true);
    // tradepay was never set for this lender → still default (null).
    expect(overrideFor('tradepay', 'ml_shared')).toBeNull();
  });

  it('passing null clears the override back to default', () => {
    setEnabled('medpay', 'ml_y', true);
    expect(overrideFor('medpay', 'ml_y')).toBe(true);
    setEnabled('medpay', 'ml_y', null);
    expect(overrideFor('medpay', 'ml_y')).toBeNull();
    expect(snapshot().overrides['medpay:ml_y']).toBeUndefined();
  });

  it('clearing one override leaves the others intact', () => {
    setEnabled('medpay', 'ml_a', false);
    setEnabled('medpay', 'ml_b', true);
    setEnabled('medpay', 'ml_a', null);
    expect(overrideFor('medpay', 'ml_a')).toBeNull();
    expect(overrideFor('medpay', 'ml_b')).toBe(true);
  });

  it('notifies subscribers on write', () => {
    let hits = 0;
    const unsub = subscribe(() => void hits++);
    setEnabled('medpay', 'ml_z', false);
    expect(hits).toBe(1);
    unsub();
    setEnabled('medpay', 'ml_z', true);
    expect(hits).toBe(1); // no further calls after unsubscribe
  });

  it('serverSnapshot is always the empty store (SSR seed)', () => {
    setEnabled('medpay', 'ml_q', false);
    expect(serverSnapshot().overrides).toEqual({});
  });

  it('survives a corrupt localStorage payload (drops to empty)', () => {
    window.localStorage.setItem('eazepay_vertical_lender_config_v1', '{not json');
    expect(overrideFor('medpay', 'ml_x')).toBeNull();
    expect(snapshot().overrides).toEqual({});
  });
});
