import { describe, expect, it } from 'vitest';
import { AdapterBulkhead, BULKHEAD_FULL } from '../src/adapters/_shared/bulkhead.js';

/**
 * Unit specs for the per-lender bulkhead (ADR-0040). It caps concurrent
 * in-flight calls and SHEDS (immediately, no queueing) when full; it always
 * releases the slot.
 */
describe('AdapterBulkhead', () => {
  it('starts with zero in-flight', () => {
    expect(new AdapterBulkhead().active).toBe(0);
  });

  it('tryAcquire grants up to maxConcurrent slots, then refuses', () => {
    const b = new AdapterBulkhead({ maxConcurrent: 2 });
    expect(b.tryAcquire()).toBe(true);
    expect(b.tryAcquire()).toBe(true);
    expect(b.active).toBe(2);
    expect(b.tryAcquire()).toBe(false); // full
    expect(b.active).toBe(2); // a refused acquire reserves nothing
  });

  it('release frees a slot and never drops below zero', () => {
    const b = new AdapterBulkhead({ maxConcurrent: 1 });
    expect(b.tryAcquire()).toBe(true);
    b.release();
    expect(b.active).toBe(0);
    b.release(); // extra release is a no-op, not negative
    expect(b.active).toBe(0);
    expect(b.tryAcquire()).toBe(true); // slot is reusable
  });

  it('run() executes the body inside a slot and releases it on success', async () => {
    const b = new AdapterBulkhead({ maxConcurrent: 1 });
    const out = await b.run(async () => 'ok');
    expect(out).toBe('ok');
    expect(b.active).toBe(0); // released
  });

  it('run() releases the slot even when the body throws', async () => {
    const b = new AdapterBulkhead({ maxConcurrent: 1 });
    await expect(
      b.run(async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(b.active).toBe(0); // released despite the throw
  });

  it('run() sheds (returns BULKHEAD_FULL) without calling the body when full', async () => {
    const b = new AdapterBulkhead({ maxConcurrent: 1 });
    let bodyRan = false;

    // Hold the only slot with a body that never resolves until we let it.
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const inFlight = b.run(async () => {
      await held;
      return 'held';
    });

    // A second concurrent run finds no slot → sheds immediately.
    const shed = await b.run(async () => {
      bodyRan = true;
      return 'should-not-run';
    });
    expect(shed).toBe(BULKHEAD_FULL);
    expect(bodyRan).toBe(false);

    release();
    await inFlight; // drain the held call
    expect(b.active).toBe(0);
  });

  it('one lender hitting its cap does not starve a SEPARATE bulkhead (isolation)', async () => {
    const lenderA = new AdapterBulkhead({ maxConcurrent: 1 });
    const lenderB = new AdapterBulkhead({ maxConcurrent: 1 });

    expect(lenderA.tryAcquire()).toBe(true); // A saturated
    expect(lenderA.tryAcquire()).toBe(false);
    // B is unaffected — its own slot is free.
    expect(lenderB.tryAcquire()).toBe(true);
  });
});
