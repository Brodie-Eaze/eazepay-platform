import { sha256Hex, stableJsonSha256 } from '@eazepay/shared-utils';
import type { Brand } from './financials.js';
import type { EngineVersionPins } from './decision-engine.port.js';
import {
  ENGINE_CONFIG_V1,
  ENGINE_POLICY_VERSION,
  ENGINE_RULE_VERSION,
  ENGINE_SCORER_VERSION,
  type EngineConfig,
} from './config.js';

/**
 * Reserved multi-tenant catalog scope (ADR-0041, GAP-1).
 *
 * Identifies WHOSE catalog was evaluated. Today there is exactly one global
 * catalog, so every field here is `null`/absent and contributes NOTHING to the
 * fingerprint — the unscoped path stays byte-identical to the pre-ADR-0041 ids
 * (proven by test). The seam exists so a future per-merchant / per-marketplace
 * catalog can be added *additively*: a non-null scope yields a distinct
 * `effectiveCatalogSnapshotId` while every historical (null-scope) id is
 * provably unchanged — never re-meaning a 25-month-retained id.
 *
 * NOT implemented here: multi-catalog routing, per-tenant queries, scope
 * resolution. This only RESERVES the scope at the seam.
 */
export interface CatalogScope {
  /** Owning merchant; `null` = the single global catalog (today's only case). */
  merchantId?: string | null;
  /** Owning marketplace; `null` = the single global catalog. */
  marketplaceId?: string | null;
}

/**
 * Fold a scope into a hashed payload ONLY when it carries a non-null value.
 * An all-null / absent scope returns `undefined`, so `JSON.stringify`
 * (inside `stableJsonSha256`) omits it entirely and the bytes are identical
 * to the unscoped path. This is the mechanism behind the byte-identical
 * invariant in ADR-0041: null scope ≡ "the global catalog," whose id must not
 * move.
 */
function normaliseScope(
  scope: CatalogScope | null | undefined,
): { merchantId: string; marketplaceId?: string } | { marketplaceId: string } | undefined {
  if (!scope) return undefined;
  const merchantId = scope.merchantId ?? null;
  const marketplaceId = scope.marketplaceId ?? null;
  if (merchantId === null && marketplaceId === null) return undefined;
  // Build with only the non-null keys so the hashed shape is minimal and
  // stable regardless of whether the caller passed explicit `null`s.
  const out: { merchantId?: string; marketplaceId?: string } = {};
  if (merchantId !== null) out.merchantId = merchantId;
  if (marketplaceId !== null) out.marketplaceId = marketplaceId;
  return out as { merchantId: string; marketplaceId?: string } | { marketplaceId: string };
}

/**
 * The eligibility-relevant projection of one catalog product. Any change
 * to these fields MUST change the catalog fingerprint (and therefore the
 * snapshot id), so a replayed decision provably saw the same catalog.
 * Money is string-of-integer cents (ADR-0012).
 *
 * `merchantId` / `marketplaceId` (ADR-0041, GAP-1) are the RESERVED per-row
 * tenant scope. They are nullable and, when `null`/absent, contribute nothing
 * to the fingerprint (see `fingerprintCatalog`) — so today's single global
 * catalog hashes byte-identically to before they existed.
 */
export interface CatalogProductFingerprint {
  lenderProductId: string;
  lenderId: string;
  tier: string;
  minAmountCents: string;
  maxAmountCents: string;
  minTermMonths: number;
  maxTermMonths: number;
  /** Empty = nationwide. */
  permittedStates: string[];
  /** Brand allowlist. Empty = serves every brand (no restriction). */
  permittedBrands: Brand[];
  enabled: boolean;
  priority: number;
  /**
   * Reserved tenant scope (ADR-0041). `null`/absent = the global catalog.
   * When non-null it is folded into the fingerprint so two tenants' otherwise
   * identical product rows do NOT collide onto the same id.
   */
  merchantId?: string | null;
  /** Reserved tenant scope (ADR-0041). `null`/absent = the global catalog. */
  marketplaceId?: string | null;
}

/**
 * Content fingerprint of the catalog the engine evaluated against.
 * Order-independent: products and permitted-states are sorted first, so
 * a row-order change in the DB never changes the fingerprint — only a
 * change to an eligibility-relevant value does.
 *
 * Tenant scope (ADR-0041): per-row `merchantId`/`marketplaceId` are folded in
 * ONLY when non-null. With every row's scope `null`/absent (today's single
 * global catalog) the hashed payload is byte-identical to the pre-ADR-0041
 * shape — the property the 25-month retention window depends on.
 */
export function fingerprintCatalog(products: readonly CatalogProductFingerprint[]): string {
  const normalised = products
    .map((p) => {
      // Strip the reserved scope keys from the base spread so an explicit
      // `null` never reaches the hashed payload; re-attach only when non-null.
      const { merchantId: _m, marketplaceId: _mk, ...rest } = p;
      const scope = normaliseScope({ merchantId: p.merchantId, marketplaceId: p.marketplaceId });
      return {
        ...rest,
        permittedStates: [...p.permittedStates].sort(),
        permittedBrands: [...p.permittedBrands].sort(),
        ...(scope !== undefined && { scope }),
      };
    })
    .sort((a, b) => a.lenderProductId.localeCompare(b.lenderProductId));
  return stableJsonSha256(normalised);
}

export interface EngineConfigSnapshot {
  /** effectiveCatalogSnapshotId — binds the config blob AND the catalog. */
  snapshotId: string;
  versions: EngineVersionPins;
  configDigest: string;
  catalogFingerprint: string;
  config: EngineConfig;
}

/**
 * Resolve the snapshot a decision is computed under. The snapshot id
 * binds BOTH the engine config and the exact catalog evaluated — an id
 * that omitted the catalog would let a catalog change replay under the
 * same id, which is an audit lie (ADR-0028). The catalog fingerprint is
 * therefore required, never defaulted.
 *
 * `catalogScope` (ADR-0041, GAP-1) is the RESERVED catalog-level tenant scope.
 * It is folded into the snapshot id ONLY when it carries a non-null value; an
 * all-null / absent scope leaves the id byte-identical to the pre-ADR-0041
 * computation. We do NOT implement tenant-scoped catalog resolution here — the
 * scope is reserved so adding it later is additive, never re-meaning a prior id.
 */
export function buildSnapshot(input: {
  catalogFingerprint: string;
  config?: EngineConfig;
  catalogScope?: CatalogScope | null;
}): EngineConfigSnapshot {
  const config = input.config ?? ENGINE_CONFIG_V1;
  const configDigest = stableJsonSha256(config);
  const scope = normaliseScope(input.catalogScope);
  // Scope suffix is appended ONLY when non-null, so the unscoped id is
  // byte-identical to before (sha256Hex of `${configDigest}:${fingerprint}`).
  const scopeSuffix = scope === undefined ? '' : `:${stableJsonSha256(scope)}`;
  const snapshotId = sha256Hex(`${configDigest}:${input.catalogFingerprint}${scopeSuffix}`);
  return {
    snapshotId,
    versions: {
      policyVersion: ENGINE_POLICY_VERSION,
      ruleVersion: ENGINE_RULE_VERSION,
      scorerVersion: ENGINE_SCORER_VERSION,
      effectiveCatalogSnapshotId: snapshotId,
    },
    configDigest,
    catalogFingerprint: input.catalogFingerprint,
    config,
  };
}
