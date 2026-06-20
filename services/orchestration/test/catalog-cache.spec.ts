import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LenderCatalogService } from '../src/decision/catalog.service.js';

/**
 * Perf R2 — catalog cache stampede resilience.
 *
 * DB-free: a fake PrismaClient counts $queryRaw calls and returns one row, so
 * every assertion is about caching behaviour (TTL jitter, single-flight,
 * stale-while-revalidate) and nothing touches a real DB. The DB→engine mapping
 * is exercised incidentally (the row shape mirrors the production query).
 */

/** Minimal lender_products⋈lenders row the service maps to a fingerprint. */
function row(id: string) {
  return {
    lender_product_id: id,
    lender_id: `l_${id}`,
    lender_tier: 'prime',
    min_amount_cents: 50_000n,
    max_amount_cents: 2_000_000n,
    min_term_months: 3,
    max_term_months: 60,
    permitted_states: ['TX'],
    brand: 'direct',
    enabled: true,
    priority: 10,
  };
}

/** A fake PrismaClient whose $queryRaw returns a fixed catalog and counts calls. */
function makePrisma(rows = [row('lp_1')]) {
  const queryRaw = vi.fn(async () => rows);
  return { prisma: { $queryRaw: queryRaw } as never, queryRaw };
}

describe('LenderCatalogService cache (perf R2)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('serves the same mapped data on a fresh hit without re-querying', async () => {
    const { prisma, queryRaw } = makePrisma();
    const svc = new LenderCatalogService(prisma);

    const a = await svc.listEnabled();
    const b = await svc.listEnabled();

    expect(queryRaw).toHaveBeenCalledTimes(1); // second call is a fresh hit
    expect(a).toBe(b); // identical reference — no remap
    expect(a[0]).toMatchObject({
      lenderProductId: 'lp_1',
      tier: 'A', // prime → A
      permittedBrands: [], // direct → no restriction
      minAmountCents: '50000', // BigInt → string
    });
  });

  it('single-flights concurrent cold misses into one DB query', async () => {
    const { prisma, queryRaw } = makePrisma();
    const svc = new LenderCatalogService(prisma);

    const [a, b, c] = await Promise.all([svc.listEnabled(), svc.listEnabled(), svc.listEnabled()]);

    expect(queryRaw).toHaveBeenCalledTimes(1); // three misses, one query
    expect(a).toBe(b);
    expect(b).toBe(c);
  });

  it('stale-while-revalidate: serves last-good immediately on expiry, refreshes in background', async () => {
    const first = [row('lp_1')];
    const second = [row('lp_2')];
    const queryRaw = vi.fn(async () => first);
    const prisma = { $queryRaw: queryRaw } as never;
    const svc = new LenderCatalogService(prisma);

    const initial = await svc.listEnabled();
    expect(initial[0].lenderProductId).toBe('lp_1');
    expect(queryRaw).toHaveBeenCalledTimes(1);

    // Past the max possible jittered TTL (60s + 15% = 69s).
    queryRaw.mockImplementation(async () => second);
    vi.setSystemTime(Date.now() + 70_000);

    // First call after expiry returns the STALE value immediately...
    const stale = await svc.listEnabled();
    expect(stale[0].lenderProductId).toBe('lp_1');

    // ...and triggers exactly one background refresh.
    await vi.waitFor(() => expect(queryRaw).toHaveBeenCalledTimes(2));

    // Subsequent calls now see the refreshed value.
    const fresh = await svc.listEnabled();
    expect(fresh[0].lenderProductId).toBe('lp_2');
  });

  it('does not stack background refreshes while one is in flight', async () => {
    let resolveQuery: ((rows: unknown[]) => void) | null = null;
    const queryRaw = vi.fn(
      () =>
        new Promise((res) => {
          resolveQuery = res as (rows: unknown[]) => void;
        }),
    );
    const prisma = { $queryRaw: queryRaw } as never;
    const svc = new LenderCatalogService(prisma);

    // Seed the cache via a resolvable cold load.
    const cold = svc.listEnabled();
    resolveQuery!([row('lp_1')]);
    await cold;
    expect(queryRaw).toHaveBeenCalledTimes(1);

    // Expire, then fire several concurrent stale reads while the refresh hangs.
    vi.setSystemTime(Date.now() + 70_000);
    const reads = await Promise.all([svc.listEnabled(), svc.listEnabled(), svc.listEnabled()]);

    // All three got the stale value, and only ONE background refresh started.
    for (const r of reads) expect(r[0].lenderProductId).toBe('lp_1');
    expect(queryRaw).toHaveBeenCalledTimes(2);

    resolveQuery!([row('lp_2')]);
  });

  it('jitters the TTL so coordinated replicas do not expire in lockstep', async () => {
    const randomSpy = vi.spyOn(Math, 'random');

    // Two replicas warmed at the same instant draw different jitter factors.
    const repA = makePrisma();
    const repB = makePrisma();

    randomSpy.mockReturnValueOnce(0); // factor 1 - 0.15 → 51s TTL
    const a = new LenderCatalogService(repA.prisma);
    await a.listEnabled();

    randomSpy.mockReturnValueOnce(1); // factor 1 + 0.15 → 69s TTL
    const b = new LenderCatalogService(repB.prisma);
    await b.listEnabled();

    // At +60s, replica A is expired (would serve stale + refresh) but B is
    // still fresh — they no longer thunder the DB in the same tick.
    vi.setSystemTime(Date.now() + 60_000);

    await a.listEnabled(); // stale → triggers background refresh
    await b.listEnabled(); // still fresh → no query

    await vi.waitFor(() => expect(repA.queryRaw).toHaveBeenCalledTimes(2));
    expect(repB.queryRaw).toHaveBeenCalledTimes(1);
  });

  it('invalidateCache forces the next call to re-query', async () => {
    const { prisma, queryRaw } = makePrisma();
    const svc = new LenderCatalogService(prisma);

    await svc.listEnabled();
    svc.invalidateCache();
    await svc.listEnabled();

    expect(queryRaw).toHaveBeenCalledTimes(2);
  });

  it('throws early if the abort signal is already aborted', async () => {
    const { prisma, queryRaw } = makePrisma();
    const svc = new LenderCatalogService(prisma);
    const controller = new AbortController();
    controller.abort();

    await expect(svc.listEnabled({ signal: controller.signal })).rejects.toThrow(/aborted/);
    expect(queryRaw).not.toHaveBeenCalled();
  });
});
