/**
 * Lender store — client-side operational state for the Lender Panel
 * (`/lender-marketplace`).
 *
 * It holds TWO things, keyed by lender id:
 *   1. ADDED lenders — full `StoredLender` records created via the
 *      Panel's "Add lender" form. These don't exist in the seed
 *      `marketplaceLenders` fixture, so they only persist here until the
 *      BFF is wired.
 *   2. PATCHES — partial field edits to ANY lender (seed or added),
 *      e.g. an operator flipping global-enable. A patch is merged over
 *      the seed/added record at read time.
 *
 * `mergeLenders(seed)` is the single read surface the UI uses: it returns
 * the seed rows (with any patches applied) plus every added lender, so a
 * just-added lender appears in the Panel table immediately and resolves on
 * its detail page.
 *
 * Posture mirrors lib/vertical-lender-store.ts 1:1:
 *   - localStorage-backed so it works without the BFF deployed.
 *   - Strict validation on read; bad/partial entries are dropped.
 *   - writeAll() dispatches a same-tab + cross-tab StorageEvent so any
 *     mounted page can re-read via subscribe()/snapshot().
 *
 * This is NON-PII configuration state only (lender business data — names,
 * envelopes, tiers, endpoints). No consumer PII is ever stored here.
 *
 * TODO(DB): the durable version is server-side — a `marketplace_lender`
 * row written via `POST /v1/admin/marketplace-lenders` and patched via
 * `PATCH /v1/admin/marketplace-lenders/{id}` (tenant-scoped, audit-logged).
 * Callers keep this same read surface (mergeLenders / addLender /
 * updateLender) when that lands.
 */
import type { BrandCode } from '@eazepay/shared-types';
import {
  marketplaceLenders,
  type CreditTier,
  type MarketplaceLenderRow,
} from './marketplace-data';

const STORE_KEY = 'eazepay_lender_store_v1';

/**
 * A stored (admin-added) lender. Extends the seed row shape with a couple
 * of NON-PII fields the Add form captures that the seed fixture doesn't
 * model yet — the integration base URL and an optional referral kickback
 * in basis points (integer; no floats for money/rate values).
 */
export interface StoredLender extends MarketplaceLenderRow {
  /** API base URL captured at add-time (seed rows don't carry one). */
  apiBaseUrl?: string | null;
  /** Referral kickback in basis points (e.g. 250 = 2.50%). Optional. */
  kickbackBps?: number | null;
}

/** A partial patch applied over a seed or added lender at read time. */
export type LenderPatch = Partial<StoredLender>;

const VALID_TIERS: ReadonlySet<CreditTier> = new Set<CreditTier>([
  'prime_plus',
  'prime',
  'near_prime',
  'sub_prime',
  'no_match',
]);

const VALID_BRANDS: ReadonlySet<BrandCode> = new Set<BrandCode>([
  'tradepay',
  'medpay',
  'coachpay',
  'direct',
]);

interface StoreShape {
  /** Full records for admin-added lenders, by id. */
  added: Record<string, StoredLender>;
  /** Field patches over any lender (seed or added), by id. */
  patches: Record<string, LenderPatch>;
}

function emptyStore(): StoreShape {
  return { added: {}, patches: {} };
}

/** True for the seed-row core fields. Added records must satisfy this so a
 *  corrupt/partial entry never reaches the UI. */
function isValidStoredLender(v: unknown): v is StoredLender {
  if (!v || typeof v !== 'object') return false;
  const o = v as Record<string, unknown>;
  if (typeof o.id !== 'string' || o.id.length === 0) return false;
  if (typeof o.marketplaceId !== 'string') return false;
  if (typeof o.externalLenderId !== 'string') return false;
  if (typeof o.legalName !== 'string') return false;
  if (typeof o.displayName !== 'string') return false;
  if (!Array.isArray(o.servesTiers) || !o.servesTiers.every((t) => VALID_TIERS.has(t as CreditTier)))
    return false;
  if (!Array.isArray(o.brands) || !o.brands.every((b) => VALID_BRANDS.has(b as BrandCode)))
    return false;
  if (typeof o.minAmountCents !== 'number' || !Number.isFinite(o.minAmountCents)) return false;
  if (typeof o.maxAmountCents !== 'number' || !Number.isFinite(o.maxAmountCents)) return false;
  if (o.minScore !== null && typeof o.minScore !== 'number') return false;
  if (!Array.isArray(o.permittedStates) || !o.permittedStates.every((s) => typeof s === 'string'))
    return false;
  if (typeof o.globallyEnabled !== 'boolean') return false;
  if (typeof o.syncedAt !== 'string') return false;
  return true;
}

/** A patch is any plain object; we keep only the keys we recognise as a
 *  defensive measure (drops junk) but don't require all of them. */
function sanitizePatch(v: unknown): LenderPatch {
  if (!v || typeof v !== 'object') return {};
  const o = v as Record<string, unknown>;
  const patch: LenderPatch = {};
  if (typeof o.displayName === 'string') patch.displayName = o.displayName;
  if (typeof o.legalName === 'string') patch.legalName = o.legalName;
  if (typeof o.externalLenderId === 'string') patch.externalLenderId = o.externalLenderId;
  if (typeof o.marketplaceId === 'string') patch.marketplaceId = o.marketplaceId;
  if (typeof o.minScore === 'number' || o.minScore === null) patch.minScore = o.minScore as number | null;
  if (typeof o.minAmountCents === 'number') patch.minAmountCents = o.minAmountCents;
  if (typeof o.maxAmountCents === 'number') patch.maxAmountCents = o.maxAmountCents;
  if (typeof o.globallyEnabled === 'boolean') patch.globallyEnabled = o.globallyEnabled;
  if (typeof o.apiBaseUrl === 'string' || o.apiBaseUrl === null)
    patch.apiBaseUrl = o.apiBaseUrl as string | null;
  if (typeof o.kickbackBps === 'number' || o.kickbackBps === null)
    patch.kickbackBps = o.kickbackBps as number | null;
  if (Array.isArray(o.servesTiers) && o.servesTiers.every((t) => VALID_TIERS.has(t as CreditTier)))
    patch.servesTiers = o.servesTiers as CreditTier[];
  if (Array.isArray(o.brands) && o.brands.every((b) => VALID_BRANDS.has(b as BrandCode)))
    patch.brands = o.brands as BrandCode[];
  if (Array.isArray(o.permittedStates) && o.permittedStates.every((s) => typeof s === 'string'))
    patch.permittedStates = o.permittedStates as string[];
  return patch;
}

function readAll(): StoreShape {
  if (typeof window === 'undefined') return emptyStore();
  try {
    const raw = window.localStorage.getItem(STORE_KEY);
    if (!raw) return emptyStore();
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object') return emptyStore();
    const obj = parsed as Record<string, unknown>;

    const added: Record<string, StoredLender> = {};
    if (obj.added && typeof obj.added === 'object') {
      for (const [k, v] of Object.entries(obj.added as Record<string, unknown>)) {
        if (isValidStoredLender(v)) added[k] = v;
      }
    }
    const patches: Record<string, LenderPatch> = {};
    if (obj.patches && typeof obj.patches === 'object') {
      for (const [k, v] of Object.entries(obj.patches as Record<string, unknown>)) {
        const p = sanitizePatch(v);
        if (Object.keys(p).length > 0) patches[k] = p;
      }
    }
    return { added, patches };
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

/** Full records for every admin-added lender. */
export function getAddedLenders(): StoredLender[] {
  return Object.values(readAll().added);
}

/** Add a new lender record. Validates required fields; throws on a bad
 *  record (callers validate the form first, this is the last line). The id
 *  is the caller's stable id (`ml_…`); re-adding the same id overwrites
 *  (idempotent on retry). Reload-safe.
 *  TODO(DB): real version is `POST /v1/admin/marketplace-lenders`. */
export function addLender(record: StoredLender): void {
  if (!isValidStoredLender(record)) {
    throw new Error('addLender: invalid lender record');
  }
  const all = readAll();
  all.added = { ...all.added, [record.id]: record };
  writeAll(all);
}

/** Patch fields on any lender (seed or added). For an added lender the
 *  patch is folded into its record; for a seed lender it's kept in the
 *  patches map and applied at read time. Reload-safe.
 *  TODO(DB): real version is `PATCH /v1/admin/marketplace-lenders/{id}`. */
export function updateLender(id: string, patch: LenderPatch): void {
  if (!id) return;
  const clean = sanitizePatch(patch);
  if (Object.keys(clean).length === 0) return;
  const all = readAll();
  if (all.added[id]) {
    all.added = { ...all.added, [id]: { ...all.added[id], ...clean } };
  } else {
    all.patches = { ...all.patches, [id]: { ...all.patches[id], ...clean } };
  }
  writeAll(all);
}

/**
 * The single read surface for the UI: seed `marketplaceLenders` (with any
 * stored patches applied) plus every admin-added lender. Stored records
 * extend/override the seed by id. Pass a custom seed for testing; defaults
 * to the live fixture.
 */
export function mergeLenders(seed: MarketplaceLenderRow[] = marketplaceLenders): StoredLender[] {
  const all = readAll();
  const byId = new Map<string, StoredLender>();
  for (const row of seed) {
    byId.set(row.id, { ...row, ...all.patches[row.id] });
  }
  for (const added of Object.values(all.added)) {
    // An added id that collides with a seed id overrides it wholesale.
    byId.set(added.id, { ...added, ...all.patches[added.id] });
  }
  return Array.from(byId.values());
}

/** Resolve a single merged lender by id, or null. */
export function findMergedLender(
  id: string,
  seed: MarketplaceLenderRow[] = marketplaceLenders,
): StoredLender | null {
  return mergeLenders(seed).find((l) => l.id === id) ?? null;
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

/** Slugify a name into the trailing segment of a lender id. */
export function slugifyLenderName(name: string): string {
  return name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40);
}

/** Generate a stable lender id from a display name (`ml_<slug>_<rand>`).
 *  Uses crypto.randomUUID for the suffix to match the rest of the codebase
 *  and avoid collisions on same-named lenders. */
export function newLenderId(name: string): string {
  const slug = slugifyLenderName(name) || 'lender';
  const rand = (
    typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? crypto.randomUUID()
      : Math.random().toString(36).slice(2)
  )
    .replace(/-/g, '')
    .slice(0, 8);
  return `ml_${slug}_${rand}`;
}
