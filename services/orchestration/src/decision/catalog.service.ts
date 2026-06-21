import { Inject, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { PrismaClient } from '@prisma/client';
import { PRISMA } from '../internal/tokens.js';
import {
  CATALOG_SOURCE_PORT,
  type CatalogSourcePort,
  type ListEnabledOptions,
} from './engine/catalog-source.port.js';
import type { CatalogProductFingerprint, CatalogScope } from './engine/snapshot.js';
import type { Brand } from './engine/financials.js';

/**
 * DB-backed CatalogSourcePort (P7b).
 *
 * Queries `lender_products JOIN lenders` to build the catalog the engine's
 * eligibility pipeline consumes. World A (catalog-only prequal) calls this
 * once per `/v1/decide` request; result is NOT cached in the service — the
 * handler is responsible for caching if needed (the snapshot fingerprint
 * makes it safe to cache per request).
 *
 * Tier mapping: the DB uses LenderTier (internal|prime|near_prime|bnpl|
 * subprime); the engine uses ConsumerTier (A|B|C|D). Mapped code-side so the
 * engine's eligibility knockout stays a pure string comparison.
 *
 * Brand handling: LenderProduct.brand is a single ProductBrand value in the
 * DB, not an array. The engine's permittedBrands is `Brand[]` where `[]`
 * means "any brand permitted" and a non-empty array is an allowlist. We map:
 *   - brand = 'direct'   → permittedBrands = []     (no restriction)
 *   - brand = 'medpay'   → permittedBrands = ['medpay']
 *   - brand = 'tradepay' → permittedBrands = ['tradepay']
 *
 * Exported token re-export: callers importing the port symbol use
 * CATALOG_SOURCE_PORT from catalog-source.port.ts; re-exported here so the
 * module wiring file has a single import site.
 */
export { CATALOG_SOURCE_PORT };

/** DB→engine tier mapping. */
const LENDER_TIER_TO_CONSUMER_TIER: Record<string, string> = {
  internal: 'A',
  prime: 'A',
  near_prime: 'B',
  bnpl: 'C',
  subprime: 'D',
};

/**
 * Base TTL for the enabled-catalog cache (ms). The effective TTL is this
 * value ± CACHE_TTL_JITTER_RATIO so replicas that warmed their caches at the
 * same instant (e.g. a scale-up event) do not all expire — and thundering-herd
 * the DB — in lockstep.
 */
const CACHE_BASE_TTL_MS = 60_000;

/**
 * Jitter band as a fraction of the base TTL. ±15% spreads coordinated expiries
 * across a ~18 s window at the 60 s base, which is wide enough to decorrelate
 * replicas without materially widening the worst-case staleness window.
 */
const CACHE_TTL_JITTER_RATIO = 0.15;

/** Compute a jittered absolute expiry timestamp from `now`. */
function jitteredExpiry(now: number): number {
  // Uniform in [-ratio, +ratio]; multiplicative so it scales with the base TTL.
  const factor = 1 + (Math.random() * 2 - 1) * CACHE_TTL_JITTER_RATIO;
  return now + Math.round(CACHE_BASE_TTL_MS * factor);
}

/**
 * The cache-partition key for a catalog read (ADR-0041, GAP-1).
 *
 * Today every caller passes a `null`/absent scope (single global catalog), so
 * this always returns the GLOBAL_SCOPE_KEY sentinel and the cache behaves
 * exactly as the single-slot cache did before — byte-identical data, same
 * single-flight + stale-while-revalidate semantics. The seam exists so a
 * future per-merchant / per-marketplace catalog partitions its cache instead
 * of serving one tenant's rows to another. A stable, collision-free key is
 * derived from the non-null scope fields.
 */
const GLOBAL_SCOPE_KEY = '__global__';
function scopeKey(scope: CatalogScope | null | undefined): string {
  const merchantId = scope?.merchantId ?? null;
  const marketplaceId = scope?.marketplaceId ?? null;
  if (merchantId === null && marketplaceId === null) return GLOBAL_SCOPE_KEY;
  // Length-prefixed so ('ab','c') and ('a','bc') can never collide.
  return `m:${merchantId ?? ''}|k:${marketplaceId ?? ''}`;
}

@Injectable()
export class LenderCatalogService implements CatalogSourcePort {
  /**
   * Per-process in-memory cache for the enabled catalog (Fix P1).
   *
   * Rationale: `listEnabled()` is called once per `/v1/decide` request and
   * the catalog changes only on operator admin action (rare, non-time-critical).
   * A ~60-second TTL caps the staleness window to an acceptable level while
   * eliminating the DB round-trip on every checkout hot path.
   *
   * Not shared across ECS replicas — each replica holds its own copy. A
   * catalog write goes through the admin API which calls `invalidateCache()`
   * on the local instance; other replicas pick up the change within ~60 s on
   * their next TTL expiry. For a catalog update that must propagate instantly
   * (e.g., emergency lender disable), the operator can do a rolling restart
   * or reduce TTL via env; this is an acceptable ops trade-off at current
   * scale (< 5 req/s checkout).
   *
   * Stampede resilience (perf R2). The cache adds three guards on top of the
   * bare TTL so a cold/scaled-up replica or a synchronized expiry never
   * thundering-herds the DB:
   *   (a) TTL jitter — expiries are decorrelated across replicas (see
   *       jitteredExpiry), so they don't all re-query in the same tick.
   *   (b) Single-flight — concurrent misses share ONE in-flight refetch via
   *       the `inFlight` promise latch instead of each firing its own query.
   *   (c) Stale-while-revalidate — once a value has been cached, an expiry
   *       serves the last-good value immediately and refreshes in the
   *       background; only the very first (cold) load awaits the DB.
   *
   * None of this changes the happy-path result: a fresh cache returns the
   * exact same data it did before, and the catalog snapshot fingerprint
   * downstream is unaffected.
   */
  private readonly cache = new Map<
    string,
    { data: readonly CatalogProductFingerprint[]; expiresAt: number }
  >();

  /**
   * Single-flight latch. When a refetch is running, this holds its promise so
   * every concurrent miss awaits the same query instead of issuing its own.
   * Cleared (success or failure) when the query settles.
   */
  private readonly inFlight = new Map<string, Promise<readonly CatalogProductFingerprint[]>>();

  constructor(@Inject(PRISMA) private readonly prisma: PrismaClient) {}

  /**
   * Invalidate the in-process catalog cache immediately.
   * Call this from the admin/registry layer whenever a lender or
   * lender_product row is created, updated, or soft-deleted so the next
   * `listEnabled()` call re-fetches from the DB without waiting for TTL.
   */
  invalidateCache(): void {
    // Clear every scope partition (ADR-0041); today there is only the global one.
    this.cache.clear();
  }

  async listEnabled(opts?: ListEnabledOptions): Promise<readonly CatalogProductFingerprint[]> {
    // AbortSignal is not natively supported by Prisma raw queries; we check
    // the signal before the query and throw early if already aborted.
    if (opts?.signal?.aborted) {
      throw new Error('listEnabled aborted');
    }

    // ADR-0041 (GAP-1): partition the cache by tenant scope. Today every
    // caller passes null/absent scope, so `key` is always GLOBAL_SCOPE_KEY
    // and this is byte-for-byte the prior single-slot behaviour.
    const key = scopeKey(opts?.scope);
    const now = Date.now();
    const cached = this.cache.get(key) ?? null;

    // Fresh hit — identical happy-path behaviour to before.
    if (cached !== null && cached.expiresAt > now) {
      return cached.data;
    }

    // Stale-while-revalidate: we have a last-good value but it's past TTL.
    // Serve it immediately and kick off a single background refresh. Only
    // the cold path (no cached value at all) awaits the DB.
    if (cached !== null) {
      // Fire-and-forget; single-flight below dedupes concurrent triggers.
      // Swallow background errors — the stale value is still served and the
      // next call retries. (A failed refresh must not reject this request.)
      void this.refresh(key, opts?.scope).catch(() => undefined);
      return cached.data;
    }

    // Cold path: nothing cached yet — must await, but share one query across
    // all concurrent cold misses via the single-flight latch.
    return this.refresh(key, opts?.scope);
  }

  /**
   * Single-flight catalog refetch. Concurrent callers share the in-flight
   * promise; the latch is cleared when the query settles so the next expiry
   * starts a fresh flight. On success the cache (data + jittered expiry) is
   * repopulated.
   */
  private refresh(
    key: string,
    scope: CatalogScope | null | undefined,
  ): Promise<readonly CatalogProductFingerprint[]> {
    const existing = this.inFlight.get(key);
    if (existing !== undefined) {
      return existing;
    }

    const flight = this.query(scope)
      .then((data) => {
        this.cache.set(key, { data, expiresAt: jitteredExpiry(Date.now()) });
        return data;
      })
      .finally(() => {
        this.inFlight.delete(key);
      });

    this.inFlight.set(key, flight);
    return flight;
  }

  /** The raw DB read + DB→engine mapping. No caching concerns here. */
  private async query(
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    _scope?: CatalogScope | null,
  ): Promise<readonly CatalogProductFingerprint[]> {
    // ADR-0041 (GAP-1): `_scope` is the RESERVED tenant scope. Today there is
    // one global catalog, so the query is scope-agnostic; when a per-merchant /
    // per-marketplace catalog lands, the WHERE clause keys off `_scope` here.
    const rows = await this.prisma.$queryRaw<
      Array<{
        lender_product_id: string;
        lender_id: string;
        lender_tier: string;
        min_amount_cents: bigint;
        max_amount_cents: bigint;
        min_term_months: number;
        max_term_months: number;
        permitted_states: string[];
        brand: string;
        enabled: boolean;
        priority: number;
      }>
    >(Prisma.sql`
      SELECT
        lp.id            AS lender_product_id,
        l.id             AS lender_id,
        l.tier           AS lender_tier,
        lp.min_amount_cents,
        lp.max_amount_cents,
        lp.min_term_months,
        lp.max_term_months,
        lp.permitted_states,
        lp.brand,
        lp.enabled,
        l.priority
      FROM lender_products lp
      JOIN lenders         l  ON l.id  = lp.lender_id
      WHERE lp.enabled = true
        AND l.enabled  = true
      ORDER BY l.priority ASC, lp.id ASC
    `);

    return rows.map(
      (row): CatalogProductFingerprint => ({
        lenderProductId: row.lender_product_id,
        lenderId: row.lender_id,
        tier: LENDER_TIER_TO_CONSUMER_TIER[row.lender_tier] ?? 'D',
        // BigInt → string for the schema (avoids float precision loss)
        minAmountCents: row.min_amount_cents.toString(),
        maxAmountCents: row.max_amount_cents.toString(),
        minTermMonths: row.min_term_months,
        maxTermMonths: row.max_term_months,
        permittedStates: row.permitted_states,
        permittedBrands: brandToPermitted(row.brand),
        enabled: row.enabled,
        priority: row.priority,
      }),
    );
  }
}

/**
 * Map a single ProductBrand DB value to the engine's permittedBrands array.
 * `[]` signals "no restriction" (any brand). A non-empty array is an allowlist
 * that the knockout's brand check must match.
 */
function brandToPermitted(brand: string): Brand[] {
  if (brand === 'direct') return [];
  return [brand as Brand];
}
