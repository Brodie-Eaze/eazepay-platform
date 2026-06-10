/**
 * Vertical lender store — client-side operational state for the
 * Vertical Lender Setup page (the repurposed "Partner Access").
 *
 * It holds ONE thing: a per-vertical availability override map keyed by
 * `${brand}:${lenderId}` → boolean. This is the VERTICAL-level default —
 * "is this lender available to the MedPay vertical at all" — which sits
 * UPSTREAM of the per-account control in the Control Panel:
 *
 *     vertical default (here)  →  per-account override (Control Panel)
 *
 * The seed default is each lender's `globallyEnabled` flag; an override
 * (if present) wins. Disabling a lender for a vertical here means no
 * merchant in that vertical can route to it, regardless of their
 * per-account setting — this is the master switch, the per-account toggle
 * is the fine-grained one. That hierarchy is exactly why this page is NOT
 * redundant with the Control Panel (Brodie's walkthrough question).
 *
 * Posture mirrors lib/onboarding-status-store.ts 1:1:
 *   - localStorage-backed so it works without the BFF deployed.
 *   - Strict validation on read; bad/partial entries are dropped.
 *   - writeAll() dispatches a same-tab + cross-tab StorageEvent so any
 *     mounted page can re-read via subscribe()/snapshot().
 *
 * This is NON-PII configuration state only (which lender is on for which
 * vertical) — safe to hold in localStorage for the demo.
 *
 * TODO(DB): the durable version is server-side — a `vertical_lender_config`
 * row per (brand, lenderId) with enabled + changedBy + changedAt, written
 * via `PUT /v1/verticals/{brand}/lenders/{lenderId}` (tenant-scoped,
 * audit-logged). The decision engine then reads the vertical config as the
 * outer gate before applying per-account overrides. Callers keep this same
 * read surface (overrideFor / setEnabled) when that lands.
 */
import type { BrandCode } from '@eazepay/shared-types';

const STORE_KEY = 'eazepay_vertical_lender_config_v1';

/** Composite key for the override map: `${brand}:${lenderId}`. */
function keyFor(brand: BrandCode, lenderId: string): string {
  return `${brand}:${lenderId}`;
}

interface StoreShape {
  /** `${brand}:${lenderId}` → enabled (wins over the lender's globallyEnabled). */
  overrides: Record<string, boolean>;
}

function emptyStore(): StoreShape {
  return { overrides: {} };
}

function readAll(): StoreShape {
  if (typeof window === 'undefined') return emptyStore();
  try {
    const raw = window.localStorage.getItem(STORE_KEY);
    if (!raw) return emptyStore();
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object') return emptyStore();
    const obj = parsed as Record<string, unknown>;

    const overrides: Record<string, boolean> = {};
    if (obj.overrides && typeof obj.overrides === 'object') {
      for (const [k, v] of Object.entries(obj.overrides as Record<string, unknown>)) {
        if (typeof v === 'boolean') overrides[k] = v;
      }
    }
    return { overrides };
  } catch {
    return emptyStore();
  }
}

function writeAll(next: StoreShape): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(STORE_KEY, JSON.stringify(next));
    // Same-tab + cross-tab nudge so mounted pages re-read.
    window.dispatchEvent(new StorageEvent('storage', { key: STORE_KEY }));
  } catch {
    /* swallow */
  }
}

/** The vertical-level override for a lender, or null when none is set (the
 * lender's globallyEnabled default applies). */
export function overrideFor(brand: BrandCode, lenderId: string): boolean | null {
  return readAll().overrides[keyFor(brand, lenderId)] ?? null;
}

/** Set (or clear) the vertical-level availability for a lender. Passing
 * `null` reverts to the lender's globallyEnabled default. Reload-safe.
 * TODO(DB): real version is `PUT /v1/verticals/{brand}/lenders/{lenderId}`. */
export function setEnabled(brand: BrandCode, lenderId: string, enabled: boolean | null): void {
  const all = readAll();
  const k = keyFor(brand, lenderId);
  if (enabled === null) {
    const { [k]: _drop, ...rest } = all.overrides;
    all.overrides = rest;
  } else {
    all.overrides = { ...all.overrides, [k]: enabled };
  }
  writeAll(all);
}

/** React external-store subscribe. Fires on same-tab writes and cross-tab
 * storage events for this store's key. Pair with snapshot(). */
export function subscribe(onChange: () => void): () => void {
  if (typeof window === 'undefined') return () => {};
  const handler = (e: StorageEvent) => {
    if (e.key === STORE_KEY || e.key === null) onChange();
  };
  window.addEventListener('storage', handler);
  return () => window.removeEventListener('storage', handler);
}

let snapshotCache = '';
let snapshotValue: StoreShape = emptyStore();

/** Immutable snapshot of the whole store. Stable identity until a write
 * actually changes the serialized contents. */
export function snapshot(): StoreShape {
  const raw = typeof window === 'undefined' ? null : window.localStorage.getItem(STORE_KEY);
  const key = raw ?? '';
  if (key !== snapshotCache) {
    snapshotCache = key;
    snapshotValue = readAll();
  }
  return snapshotValue;
}

/** Server snapshot for useSyncExternalStore — always empty, so SSR renders
 * the seed defaults and the client reconciles on mount. */
export function serverSnapshot(): StoreShape {
  return emptyStore();
}
