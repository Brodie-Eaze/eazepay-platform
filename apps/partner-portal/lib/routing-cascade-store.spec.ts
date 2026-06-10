import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  cascadeFor,
  setOrder,
  move,
  setDisabled,
  isDisabled,
  reset,
  subscribe,
  snapshot,
  serverSnapshot,
} from './routing-cascade-store';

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

describe('routing-cascade-store', () => {
  it('returns null on a fresh store (derived default applies)', () => {
    expect(cascadeFor('medpay')).toBeNull();
    expect(snapshot().cascades).toEqual({});
  });

  it('persists an explicit order (reload-safe)', () => {
    setOrder('medpay', ['ml_b', 'ml_a', 'ml_c']);
    expect(cascadeFor('medpay')?.order).toEqual(['ml_b', 'ml_a', 'ml_c']);
    expect(snapshot().cascades.medpay?.order).toEqual(['ml_b', 'ml_a', 'ml_c']);
  });

  it('scopes cascades per brand', () => {
    setOrder('medpay', ['ml_a', 'ml_b']);
    setOrder('tradepay', ['ml_x', 'ml_y']);
    expect(cascadeFor('medpay')?.order).toEqual(['ml_a', 'ml_b']);
    expect(cascadeFor('tradepay')?.order).toEqual(['ml_x', 'ml_y']);
    expect(cascadeFor('coachpay')).toBeNull();
  });

  it('move up swaps a lender toward priority 1, seeding from the screen order', () => {
    move('medpay', 'ml_b', 'up', ['ml_a', 'ml_b', 'ml_c']);
    expect(cascadeFor('medpay')?.order).toEqual(['ml_b', 'ml_a', 'ml_c']);
  });

  it('move down swaps a lender toward the tail', () => {
    setOrder('medpay', ['ml_a', 'ml_b', 'ml_c']);
    move('medpay', 'ml_a', 'down', []);
    expect(cascadeFor('medpay')?.order).toEqual(['ml_b', 'ml_a', 'ml_c']);
  });

  it('move is a no-op at the edges', () => {
    setOrder('medpay', ['ml_a', 'ml_b']);
    move('medpay', 'ml_a', 'up', []);
    move('medpay', 'ml_b', 'down', []);
    expect(cascadeFor('medpay')?.order).toEqual(['ml_a', 'ml_b']);
  });

  it('move is a no-op for an unknown lender id (nothing persisted)', () => {
    move('medpay', 'ml_ghost', 'up', ['ml_a', 'ml_b']);
    expect(cascadeFor('medpay')).toBeNull();
  });

  it('toggles a lender off and back on, preserving order', () => {
    setOrder('medpay', ['ml_a', 'ml_b']);
    setDisabled('medpay', 'ml_b', true);
    expect(isDisabled('medpay', 'ml_b')).toBe(true);
    expect(cascadeFor('medpay')?.order).toEqual(['ml_a', 'ml_b']);
    setDisabled('medpay', 'ml_b', false);
    expect(isDisabled('medpay', 'ml_b')).toBe(false);
  });

  it('disabling is idempotent (no duplicate ids)', () => {
    setDisabled('medpay', 'ml_a', true);
    setDisabled('medpay', 'ml_a', true);
    expect(cascadeFor('medpay')?.disabled).toEqual(['ml_a']);
  });

  it('reset clears a brand override back to the derived default', () => {
    setOrder('medpay', ['ml_b', 'ml_a']);
    setDisabled('medpay', 'ml_a', true);
    reset('medpay');
    expect(cascadeFor('medpay')).toBeNull();
    expect(snapshot().cascades.medpay).toBeUndefined();
  });

  it('reset on an absent brand is a harmless no-op', () => {
    reset('coachpay');
    expect(cascadeFor('coachpay')).toBeNull();
  });

  it('notifies subscribers on write', () => {
    let hits = 0;
    const unsub = subscribe(() => void hits++);
    setOrder('medpay', ['ml_a']);
    expect(hits).toBe(1);
    unsub();
    setOrder('medpay', ['ml_b']);
    expect(hits).toBe(1); // no further calls after unsubscribe
  });

  it('serverSnapshot is always the empty store (SSR seed)', () => {
    setOrder('medpay', ['ml_a']);
    expect(serverSnapshot().cascades).toEqual({});
  });

  it('survives a corrupt localStorage payload (drops to empty)', () => {
    window.localStorage.setItem('eazepay_routing_cascade_v1', '{not json');
    expect(cascadeFor('medpay')).toBeNull();
    expect(snapshot().cascades).toEqual({});
  });

  it('drops a single malformed brand entry without poisoning the rest', () => {
    window.localStorage.setItem(
      'eazepay_routing_cascade_v1',
      JSON.stringify({
        cascades: {
          medpay: { order: ['ml_a', 'ml_b'], disabled: [] },
          tradepay: { order: 'not-an-array', disabled: [] },
          coachpay: { order: ['ml_x'], disabled: [42] },
        },
      }),
    );
    expect(cascadeFor('medpay')?.order).toEqual(['ml_a', 'ml_b']);
    expect(cascadeFor('tradepay')).toBeNull();
    expect(cascadeFor('coachpay')).toBeNull();
  });
});
