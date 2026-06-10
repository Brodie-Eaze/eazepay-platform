/**
 * Onboarding documents store — operator-controlled document status that
 * has to survive a reload but has no backend yet.
 *
 * Unlike KYB outcomes and integration funnel steps (which arrive via
 * provider webhooks), a business-document status — Requested → Received →
 * Approved → Waived — is something the EazePay team SETS by hand as they
 * chase and clear each upload. So this store holds a manual override map
 * keyed by `${businessId}:${docId}` → status. The seed doc status is the
 * floor; an override (if present) wins.
 *
 * Posture mirrors lib/onboarding-status-store.ts 1:1:
 *   - localStorage-backed so it works without the BFF deployed.
 *   - Strict validation on read; bad/partial entries are dropped.
 *   - writeAll() dispatches a same-tab + cross-tab StorageEvent so any
 *     mounted page can re-read via subscribe()/snapshot().
 *
 * This is NON-PII operational state only — a per-document workflow status,
 * never the document itself. No file contents, no financials. That keeps
 * it safe to hold in localStorage for the demo.
 *
 * TODO(DB): the durable version is server-side —
 * `PATCH /v1/onboarding/{businessId}/documents/{docId}` writing the status
 * transition (tenant-scoped, idempotency-keyed, audit-logged). Callers keep
 * this same read surface when that lands.
 */

const STORE_KEY = 'eazepay_onboarding_docs_v1';

/** Operator-settable document workflow status. Covers the seed statuses
 * ('requested' | 'received' | 'approved' | 'rejected') plus 'waived', which
 * the operator can pick when a requested document is no longer needed. */
export type DocStatus = 'requested' | 'received' | 'approved' | 'rejected' | 'waived';

const VALID_STATUSES = new Set<DocStatus>([
  'requested',
  'received',
  'approved',
  'rejected',
  'waived',
]);

export function isDocStatus(v: unknown): v is DocStatus {
  return typeof v === 'string' && VALID_STATUSES.has(v as DocStatus);
}

/** The localStorage key for a doc override: `${businessId}:${docId}`. */
function docKey(businessId: string, docId: string): string {
  return `${businessId}:${docId}`;
}

interface StoreShape {
  /** `${businessId}:${docId}` → status override (wins over the seed status). */
  overrides: Record<string, DocStatus>;
}

/** A fresh empty store — always a NEW object, never a shared singleton, so
 * a mutator's reassignment can't leak into a later "empty" read. */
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

    const overrides: Record<string, DocStatus> = {};
    if (obj.overrides && typeof obj.overrides === 'object') {
      for (const [key, status] of Object.entries(obj.overrides as Record<string, unknown>)) {
        if (isDocStatus(status)) {
          overrides[key] = status;
        }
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
    // Same-tab + cross-tab nudge so mounted pages re-read. Mirrors the
    // status store; subscribe() listens for this key.
    window.dispatchEvent(new StorageEvent('storage', { key: STORE_KEY }));
  } catch {
    /* swallow */
  }
}

/** The override for a document, or null when none has been set (the seed
 * status applies). */
export function getDocStatusOverride(businessId: string, docId: string): DocStatus | null {
  return readAll().overrides[docKey(businessId, docId)] ?? null;
}

/** Record an operator-driven document status change. Reload-safe. Idempotent
 * — re-setting the same status is a no-op-equivalent overwrite.
 * TODO(DB): real version is
 * `PATCH /v1/onboarding/{businessId}/documents/{docId}` (status transition,
 * tenant-scoped + audit-logged). */
export function setDocStatus(businessId: string, docId: string, status: DocStatus): void {
  const all = readAll();
  all.overrides = { ...all.overrides, [docKey(businessId, docId)]: status };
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
