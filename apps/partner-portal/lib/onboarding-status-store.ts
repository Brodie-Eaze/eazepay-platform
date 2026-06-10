/**
 * Onboarding status store — client-side operational state for the
 * onboarding pipeline that has to survive a reload but has no backend
 * yet. Two things live here:
 *
 *   1. A status-override map (businessId → OnboardingStatus) so an
 *      operator action on the DETAIL page (approve / decline / pause)
 *      actually moves the business out of the active queue and is
 *      remembered across reloads. The seed `ONBOARDING_BUSINESSES`
 *      status is the floor; an override (if present) wins.
 *   2. A "promoted partners" array — the thin business identity we
 *      surface in the Partner Directory the instant a business is
 *      approved into it, before the real partner row exists.
 *
 * Posture mirrors lib/notifications.ts 1:1:
 *   - localStorage-backed so it works without the BFF deployed.
 *   - Strict validation on read; bad/partial entries are dropped.
 *   - writeAll() dispatches a same-tab + cross-tab StorageEvent so any
 *     mounted page can re-read via subscribe()/snapshot().
 *
 * This is NON-PII operational state only — onboarding status plus the
 * business identity already shown on-screen (legal name, contact email,
 * phone, brand). No financials, no documents, no notes. That keeps it
 * safe to hold in localStorage for the demo.
 *
 * TODO(DB): the durable version is server-side. Approve is
 * `POST /v1/onboarding/{id}/approve` writing the status transition +
 * minting the partner row (tenant-scoped, idempotency-keyed, audit-
 * logged); decline/pause are the matching transition endpoints. The
 * directory then reads `/v1/partners`, not this store. Callers
 * (detail page, pipeline list, partner directory) keep this same
 * read surface when that lands.
 */
import type { OnboardingStatus } from './onboarding-data';
import type { ProductBrand } from './master-data';

const STORE_KEY = 'eazepay_onboarding_status_v1';

/** Identity we promote into the Partner Directory on approval. Shape is
 * the subset of PartnerSummary the directory table renders. */
export interface PromotedPartner {
  id: string;
  legalName: string;
  email: string;
  phone?: string;
  /** Vertical brand label — must match a `ProductBrand` so the
   * directory's vertical filter buckets it correctly. */
  product: ProductBrand;
  /** ISO date (YYYY-MM-DD) the business was approved. */
  approvedOn: string;
}

interface StoreShape {
  /** businessId → status override (wins over the seed status). */
  overrides: Record<string, StatusOverride>;
  /** businessIds that were declined AND closed (Decline + close). */
  closed: string[];
  /** Businesses approved into the directory. */
  promoted: PromotedPartner[];
}

/** A fresh empty store — always a NEW object. Mutators (setStatus,
 * promoteToDirectory) reassign properties on the object readAll() hands
 * back, so we must never return a shared singleton or those writes would
 * leak into later "empty" reads. */
function emptyStore(): StoreShape {
  return { overrides: {}, closed: [], promoted: [] };
}

/** OnboardingStatus values we accept off localStorage. Kept in sync with
 * the union in onboarding-data.ts — plus 'paused', which the override map
 * carries for a paused-but-not-declined business even though it isn't a
 * seed status. */
const VALID_STATUSES = new Set<OnboardingStatus | 'paused'>([
  'invited',
  'started',
  'kyb_running',
  'docs_pending',
  'info_pending',
  'review',
  'approved',
  'declined',
  'paused',
]);

/** A paused business carries this override; it isn't a seed status but the
 * pipeline list treats it as "leaves the active queue" the same way. */
export type StatusOverride = OnboardingStatus | 'paused';

function isProductBrand(v: unknown): v is ProductBrand {
  return v === 'MedPay' || v === 'TradePay' || v === 'CoachPay' || v === 'Multi-brand';
}

function readAll(): StoreShape {
  if (typeof window === 'undefined') return emptyStore();
  try {
    const raw = window.localStorage.getItem(STORE_KEY);
    if (!raw) return emptyStore();
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object') return emptyStore();
    const obj = parsed as Record<string, unknown>;

    const overrides: Record<string, StatusOverride> = {};
    if (obj.overrides && typeof obj.overrides === 'object') {
      for (const [id, status] of Object.entries(obj.overrides as Record<string, unknown>)) {
        if (typeof status === 'string' && VALID_STATUSES.has(status as StatusOverride)) {
          overrides[id] = status as StatusOverride;
        }
      }
    }

    const closed: string[] = Array.isArray(obj.closed)
      ? obj.closed.filter((x): x is string => typeof x === 'string')
      : [];

    const promoted: PromotedPartner[] = [];
    if (Array.isArray(obj.promoted)) {
      for (const raw of obj.promoted) {
        if (!raw || typeof raw !== 'object') continue;
        const p = raw as Record<string, unknown>;
        if (
          typeof p.id !== 'string' ||
          typeof p.legalName !== 'string' ||
          typeof p.email !== 'string' ||
          typeof p.approvedOn !== 'string' ||
          !isProductBrand(p.product)
        ) {
          continue;
        }
        promoted.push({
          id: p.id,
          legalName: p.legalName,
          email: p.email,
          phone: typeof p.phone === 'string' ? p.phone : undefined,
          product: p.product,
          approvedOn: p.approvedOn,
        });
      }
    }

    return { overrides, closed, promoted };
  } catch {
    return emptyStore();
  }
}

function writeAll(next: StoreShape): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(STORE_KEY, JSON.stringify(next));
    // Same-tab + cross-tab nudge so mounted pages re-read. Mirrors the
    // notifications store; subscribe() listens for this key.
    window.dispatchEvent(new StorageEvent('storage', { key: STORE_KEY }));
  } catch {
    /* swallow */
  }
}

/** The override for a business, or null when none has been set (the seed
 * status applies). */
export function getStatusOverride(businessId: string): StatusOverride | null {
  return readAll().overrides[businessId] ?? null;
}

/** Record an operator-driven status transition. Reload-safe.
 * TODO(DB): real version is the matching `/v1/onboarding/{id}` transition
 * endpoint (approve/decline/pause), tenant-scoped + audit-logged. */
export function setStatus(businessId: string, status: StatusOverride): void {
  const all = readAll();
  all.overrides = { ...all.overrides, [businessId]: status };
  writeAll(all);
}

/** Mark a declined business as also closed (Decline + close). Idempotent —
 * the id is only added once. Callers should setStatus(id,'declined') too. */
export function markClosed(businessId: string): void {
  const all = readAll();
  if (all.closed.includes(businessId)) return;
  all.closed = [...all.closed, businessId];
  writeAll(all);
}

export function isClosed(businessId: string): boolean {
  return readAll().closed.includes(businessId);
}

/** All businesses promoted into the directory this session. */
export function getPromotedPartners(): PromotedPartner[] {
  return readAll().promoted;
}

/** Add a business to the Partner Directory. Idempotent on `id` — a retried
 * approval (double-click, reload-then-reapprove) updates the existing entry
 * rather than duplicating the row.
 * TODO(DB): real version mints the partner row in `POST /v1/onboarding/{id}/approve`. */
export function promoteToDirectory(partner: PromotedPartner): void {
  const all = readAll();
  const without = all.promoted.filter((p) => p.id !== partner.id);
  all.promoted = [partner, ...without];
  writeAll(all);
}

/** React external-store subscribe. Fires on same-tab writes and cross-tab
 * storage events for this store's key. Pair with snapshot() in
 * useSyncExternalStore. */
export function subscribe(onChange: () => void): () => void {
  if (typeof window === 'undefined') return () => {};
  const handler = (e: StorageEvent) => {
    if (e.key === STORE_KEY || e.key === null) onChange();
  };
  window.addEventListener('storage', handler);
  return () => window.removeEventListener('storage', handler);
}

/** Cache the last-read JSON string so useSyncExternalStore gets a stable
 * snapshot reference when nothing changed (avoids infinite re-render). */
let snapshotCache = '';
let snapshotValue: StoreShape = emptyStore();

/** Immutable snapshot of the whole store. Stable identity until a write
 * actually changes the serialized contents. */
export function snapshot(): StoreShape {
  const raw =
    typeof window === 'undefined' ? null : window.localStorage.getItem(STORE_KEY);
  const key = raw ?? '';
  if (key !== snapshotCache) {
    snapshotCache = key;
    snapshotValue = readAll();
  }
  return snapshotValue;
}

/** Server snapshot for useSyncExternalStore — always the empty store, so
 * SSR renders the seed and the client reconciles on mount. */
export function serverSnapshot(): StoreShape {
  return emptyStore();
}
