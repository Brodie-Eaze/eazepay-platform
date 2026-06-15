/**
 * Merchant PUBLIC key — the embeddable, rate-limited credential for the
 * merchant SDK (`/embed/eazepay.js` → `/api/embed/prequal`).
 *
 * This is intentionally DISTINCT from the partner secret API key:
 *
 *   secret key (sk_*)   server-to-server, full power, NEVER ships to a
 *                       browser. Lives in the partner's backend.
 *   public key (pk_*)   embeddable, appears in the merchant's page source
 *                       in plain sight (it's a `data-merchant` attribute).
 *                       Low-privilege: it can ONLY drive soft-pull prequal
 *                       through the rate-limited embed endpoint. It can
 *                       never read PII, list applications, or move money.
 *
 * THREAT MODEL — why "well-formed" is not "authentic":
 *   Because the public key is visible in page source, anyone can copy it.
 *   The defence against abuse is therefore NOT secrecy but (a) per-key
 *   rate limiting (see the route), (b) the iframe PII boundary (no PII is
 *   ever exposed to the holder of the key), and (c) — once the key store
 *   lands — an origin allowlist bound to each key so a stolen pk_ only
 *   works from the merchant's own domain.
 *
 * KEY STORE IS A FOLLOW-UP (documented, not faked):
 *   There is no merchant-key lookup table yet. This module validates only
 *   the SHAPE of the key today. The lookup (key → merchant id, status,
 *   allowed origins, quota) is the next step. Until it is wired:
 *
 *     • production (`NODE_ENV==='production'`)  → FAIL CLOSED. We refuse
 *       to authenticate a shape-only key in prod, because doing so would
 *       accept ANY well-formed string as a live merchant. `validateMerchantKey`
 *       returns `{ ok:false, reason:'key_store_unconfigured' }`.
 *     • non-production                          → accept a well-formed key
 *       so the demo / local embed flow works without a DB.
 *
 *   The opt-in escape hatch for a real key store is `EMBED_KEY_STORE_READY`
 *   (set truthy once the lookup is wired). DO NOT set it in prod until the
 *   table actually exists — it is the switch that flips prod from
 *   fail-closed to "validate against the store".
 */

/** A merchant public key: `pk_` + 24–64 url-safe base62 chars. */
const MERCHANT_KEY_RE = /^pk_[A-Za-z0-9]{24,64}$/;

export type MerchantKeyVerdict =
  | { ok: true; merchantKey: string }
  | { ok: false; reason: MerchantKeyFailureReason; status: number };

export type MerchantKeyFailureReason =
  | 'missing_key'
  | 'malformed_key'
  | 'key_store_unconfigured'
  | 'unknown_key';

/** True iff the key matches the public-key shape. Pure, no IO. */
export function isWellFormedMerchantKey(key: unknown): key is string {
  return typeof key === 'string' && MERCHANT_KEY_RE.test(key);
}

/**
 * Whether the merchant-key lookup table is wired. Default OFF. Truthy only
 * for `1|true|yes|on` (case-insensitive). Until this is on, prod has no
 * authentic key source and MUST fail closed.
 */
export function isKeyStoreReady(): boolean {
  const v = process.env.EMBED_KEY_STORE_READY;
  return v != null && /^(1|true|yes|on)$/i.test(v);
}

/**
 * Validate a merchant public key.
 *
 * Order of checks (fail-closed posture):
 *   1. present + well-formed shape           → else 401/400.
 *   2. production + key store NOT ready       → 503 fail-closed. We refuse
 *      to treat a shape-only key as authentic in production.
 *   3. (future) look the key up in the store  → 401 on unknown.
 *
 * Returns a discriminated verdict; the route maps it to a Problem Details
 * response. No PII, no secrets, no logging here — caller logs.
 */
export function validateMerchantKey(key: unknown): MerchantKeyVerdict {
  if (key == null || key === '') {
    return { ok: false, reason: 'missing_key', status: 401 };
  }
  if (!isWellFormedMerchantKey(key)) {
    return { ok: false, reason: 'malformed_key', status: 400 };
  }

  const isProd = process.env.NODE_ENV === 'production';

  // FAIL CLOSED in production until the key store exists. A well-formed
  // string is NOT proof of a real merchant; accepting one in prod would
  // let anyone mint a key by matching the regex.
  if (isProd && !isKeyStoreReady()) {
    return { ok: false, reason: 'key_store_unconfigured', status: 503 };
  }

  // TODO(embed-key-store): when EMBED_KEY_STORE_READY is true, replace this
  // block with a lookup:
  //   const row = await getMerchantKey(key);
  //   if (!row || row.status !== 'active') return unknown_key (401);
  //   enforce row.allowedOrigins against the request Origin here / in route.
  // For now (non-prod, or prod-with-store-flag-but-no-table) we accept the
  // well-formed key so the embed demo loop closes.
  return { ok: true, merchantKey: key };
}
