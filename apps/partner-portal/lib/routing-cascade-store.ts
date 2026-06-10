/**
 * Routing cascade store — client-side operational state for the per-vertical
 * lender WATERFALL on /routing.
 *
 * It holds the routing CASCADE per brand: the order in which lenders are
 * tried (priority 1, 2, 3…) plus which lenders are switched OFF in that
 * cascade. This is the live routing order the decision engine will apply —
 * top of the list is tried first, a disabled lender is skipped entirely.
 *
 *     cascade order (here)  →  the waterfall the engine walks per applicant
 *
 * PRECEDENCE (the two surfaces that both express "don't route here"):
 *   - Vertical Lender Setup (vertical-lender-store) is the OUTER GATE. A lender
 *     disabled for the vertical there is off everywhere and CANNOT be re-enabled
 *     in this cascade (the routing page locks its toggle + shows "Vertical off").
 *   - This cascade's `disabled` set is a WITHIN-CASCADE skip that only applies to
 *     lenders the vertical gate left available. So vertical-off ⊇ cascade-off.
 * At the DB seam these collapse into one vertical config; until then the routing
 * page reads both and the vertical gate always wins.
 *
 * The seed default is computed by the page from the registry (tier strength →
 * score floor → name); an override (if present) wins and survives reload.
 * Reordering or disabling here is an OPERATOR action, not a derived view —
 * that's the whole point: the old page only DISPLAYED a default order.
 *
 * Posture mirrors lib/vertical-lender-store.ts 1:1:
 *   - localStorage-backed so it works without the BFF deployed.
 *   - Strict validation on read; bad/partial entries are dropped.
 *   - writeAll() dispatches a same-tab + cross-tab StorageEvent so any
 *     mounted page can re-read via subscribe()/snapshot().
 *
 * This is NON-PII configuration state only (lender ordering + on/off) — safe
 * to hold in localStorage for the demo.
 *
 * TODO(DB): the durable version is server-side — a `routing_cascade` row per
 * (brand) with an ordered lender list + disabled set + changedBy + changedAt,
 * written via `PUT /v1/verticals/{brand}/cascade` (tenant-scoped, audit-
 * logged). The decision engine reads the cascade as its routing order.
 * Callers keep this same read surface (cascadeFor / setOrder / setDisabled)
 * when that lands.
 */
import type { BrandCode } from '@eazepay/shared-types';

const STORE_KEY = 'eazepay_routing_cascade_v1';

/** Per-brand cascade override: explicit lender order + the disabled set. */
export interface BrandCascade {
  /** Ordered lender ids — routing priority, position 0 tried first. */
  order: string[];
  /** Lender ids switched OFF in this cascade (skipped by the engine). */
  disabled: string[];
}

interface StoreShape {
  /** `${brand}` → cascade override (absent = page uses the derived default). */
  cascades: Record<string, BrandCascade>;
}

function emptyStore(): StoreShape {
  return { cascades: {} };
}

/** Strict per-brand cascade validation — drops anything not shaped like a
 *  cascade (string[] order + string[] disabled). Returns null on a bad entry
 *  so a single corrupt brand can't poison the rest of the store. */
function parseCascade(v: unknown): BrandCascade | null {
  if (!v || typeof v !== 'object') return null;
  const obj = v as Record<string, unknown>;
  const { order, disabled } = obj;
  if (!Array.isArray(order) || !order.every((x) => typeof x === 'string')) return null;
  if (!Array.isArray(disabled) || !disabled.every((x) => typeof x === 'string')) return null;
  return { order: order as string[], disabled: disabled as string[] };
}

function readAll(): StoreShape {
  if (typeof window === 'undefined') return emptyStore();
  try {
    const raw = window.localStorage.getItem(STORE_KEY);
    if (!raw) return emptyStore();
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object') return emptyStore();
    const obj = parsed as Record<string, unknown>;

    const cascades: Record<string, BrandCascade> = {};
    if (obj.cascades && typeof obj.cascades === 'object') {
      for (const [k, v] of Object.entries(obj.cascades as Record<string, unknown>)) {
        const c = parseCascade(v);
        if (c) cascades[k] = c;
      }
    }
    return { cascades };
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

/** The persisted cascade override for a brand, or null when none is set (the
 *  page's derived default order applies). */
export function cascadeFor(brand: BrandCode): BrandCascade | null {
  return readAll().cascades[brand] ?? null;
}

/** Persist the full lender order for a brand's cascade (priority order, index
 *  0 first). Disabled set is preserved. Reload-safe.
 *  TODO(DB): real version is `PUT /v1/verticals/{brand}/cascade`. */
export function setOrder(brand: BrandCode, order: string[]): void {
  const all = readAll();
  const prev = all.cascades[brand] ?? { order: [], disabled: [] };
  all.cascades = { ...all.cascades, [brand]: { order: [...order], disabled: prev.disabled } };
  writeAll(all);
}

/** Move a lender one step up (toward priority 1) or down within the cascade.
 *  Seeds from `seedOrder` when no override exists yet so the first nudge is
 *  relative to what's on screen. No-op if the lender is already at the edge. */
export function move(
  brand: BrandCode,
  lenderId: string,
  dir: 'up' | 'down',
  seedOrder: string[],
): void {
  const current = cascadeFor(brand)?.order ?? seedOrder;
  const order = [...current];
  const i = order.indexOf(lenderId);
  if (i === -1) return;
  const j = dir === 'up' ? i - 1 : i + 1;
  if (j < 0 || j >= order.length) return;
  // i and j are both in-bounds (guarded above) — safe to read/swap.
  const a = order[i]!;
  order[i] = order[j]!;
  order[j] = a;
  setOrder(brand, order);
}

/** Toggle a lender on/off within a brand's cascade. Disabled = the engine
 *  skips it. Reload-safe. */
export function setDisabled(brand: BrandCode, lenderId: string, disabled: boolean): void {
  const all = readAll();
  const prev = all.cascades[brand] ?? { order: [], disabled: [] };
  const set = new Set(prev.disabled);
  if (disabled) set.add(lenderId);
  else set.delete(lenderId);
  all.cascades = { ...all.cascades, [brand]: { order: prev.order, disabled: [...set] } };
  writeAll(all);
}

/** Whether a lender is switched off in this brand's cascade. */
export function isDisabled(brand: BrandCode, lenderId: string): boolean {
  return (cascadeFor(brand)?.disabled ?? []).includes(lenderId);
}

/** Clear a brand's cascade override entirely (revert to the derived default).
 *  Reload-safe. */
export function reset(brand: BrandCode): void {
  const all = readAll();
  if (!(brand in all.cascades)) return;
  const { [brand]: _drop, ...rest } = all.cascades;
  all.cascades = rest;
  writeAll(all);
}

/** React external-store subscribe. Fires on same-tab writes and cross-tab
 *  storage events for this store's key. Pair with snapshot(). */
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
 *  actually changes the serialized contents. */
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
 *  the seed defaults and the client reconciles on mount. */
export function serverSnapshot(): StoreShape {
  return emptyStore();
}
