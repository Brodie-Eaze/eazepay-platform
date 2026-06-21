import type { CatalogProductFingerprint, CatalogScope } from './snapshot.js';

/**
 * The seam between the decision engine and wherever the lender catalog
 * lives (ADR-0031). The engine reasons over CatalogProductFingerprint
 * rows ONLY — it never calls a live LenderAdapter at prequal time.
 *
 *   • Production binds this to the lender registry's listEnabled(),
 *     mapped to CatalogProductFingerprint.
 *   • Shadow binds it to the legacy static catalogue, so the shadow
 *     comparator (P7) reasons over the same catalog as the legacy path.
 *
 * The port is intentionally the only catalog dependency, so a future
 * live-quote projection can be added behind it without changing the wire
 * contract (ADR-0031 "revisit when").
 */
export const CATALOG_SOURCE_PORT = Symbol.for('eazepay.decision.catalogSource');

/**
 * Options for a catalog read.
 *
 * `scope` (ADR-0041, GAP-1) is the RESERVED multi-tenant catalog scope. Today
 * there is one global catalog, so every caller passes `null`/absent and the
 * source returns the same global rows it always has. The seam exists so a
 * future per-merchant / per-marketplace catalog can be selected here without
 * re-meaning any historical `effectiveCatalogSnapshotId`. Implementations are
 * NOT required to vary their result by scope yet — they only accept it.
 */
export interface ListEnabledOptions {
  /** Guards the only IO in a catalog-only decision; scoring is pure CPU. */
  signal?: AbortSignal;
  /** Reserved tenant scope (ADR-0041). `null`/absent = the global catalog. */
  scope?: CatalogScope | null;
}

export interface CatalogSourcePort {
  /**
   * The enabled catalog products to evaluate. The AbortSignal guards this
   * fetch (the only IO in a catalog-only decision); the engine's scoring
   * is pure CPU and has nothing to time out.
   *
   * `opts.scope` (ADR-0041) is reserved tenant scope — accepted but, today,
   * not used to vary the result (single global catalog).
   */
  listEnabled(opts?: ListEnabledOptions): Promise<readonly CatalogProductFingerprint[]>;
}

/**
 * A dumb in-memory source for tests and shadow runs. It may be constructed
 * with a mixed list; listEnabled() returns only the enabled rows, honouring
 * its name. (runDecision also filters defensively, so the pure path is
 * robust regardless of source.)
 *
 * It accepts (and ignores) `opts.scope` — the reserved seam (ADR-0041) — so
 * test/shadow callers can pass a scope without the source needing multi-catalog
 * behaviour it does not yet have.
 */
export class InMemoryCatalogSource implements CatalogSourcePort {
  private readonly products: readonly CatalogProductFingerprint[];

  constructor(products: readonly CatalogProductFingerprint[]) {
    this.products = Object.freeze([...products]);
  }

  listEnabled(_opts?: ListEnabledOptions): Promise<readonly CatalogProductFingerprint[]> {
    return Promise.resolve(this.products.filter((p) => p.enabled));
  }
}
