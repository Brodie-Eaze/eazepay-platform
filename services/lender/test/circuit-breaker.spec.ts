import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AdapterCircuitBreaker } from '../src/adapters/_shared/circuit-breaker.js';

/**
 * Unit specs for the shared AdapterCircuitBreaker (ADR-0040). Policy must match
 * the two private breakers it replaced byte-for-byte: open after 5 consecutive
 * failures, half-open after 30s, success resets the counter.
 */
describe('AdapterCircuitBreaker', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('defaults CLOSED — a fresh breaker is not open', () => {
    expect(new AdapterCircuitBreaker().isOpen()).toBe(false);
  });

  it('stays closed below threshold — a single failure does NOT open it', () => {
    const cb = new AdapterCircuitBreaker();
    cb.onFailure();
    expect(cb.isOpen()).toBe(false);
  });

  it('stays closed at exactly threshold-1 failures', () => {
    const cb = new AdapterCircuitBreaker(); // default threshold 5
    for (let i = 0; i < 4; i++) cb.onFailure();
    expect(cb.isOpen()).toBe(false);
  });

  it('opens after exactly `threshold` consecutive failures', () => {
    const cb = new AdapterCircuitBreaker();
    for (let i = 0; i < 5; i++) cb.onFailure();
    expect(cb.isOpen()).toBe(true);
  });

  it('onSuccess resets the counter — failures must be CONSECUTIVE to open', () => {
    const cb = new AdapterCircuitBreaker();
    for (let i = 0; i < 4; i++) cb.onFailure();
    cb.onSuccess(); // interleaved success clears the streak
    for (let i = 0; i < 4; i++) cb.onFailure();
    expect(cb.isOpen()).toBe(false); // only 4 since the reset
  });

  it('half-opens after resetAfterMs — one probe is allowed through', () => {
    const cb = new AdapterCircuitBreaker({ threshold: 5, resetAfterMs: 30_000 });
    for (let i = 0; i < 5; i++) cb.onFailure();
    expect(cb.isOpen()).toBe(true);

    vi.advanceTimersByTime(30_001); // past the reset window
    // First read after the window half-opens (resets counter) → lets a probe in.
    expect(cb.isOpen()).toBe(false);
  });

  it('stays open while still within resetAfterMs', () => {
    const cb = new AdapterCircuitBreaker({ threshold: 5, resetAfterMs: 30_000 });
    for (let i = 0; i < 5; i++) cb.onFailure();
    vi.advanceTimersByTime(10_000); // not yet past the window
    expect(cb.isOpen()).toBe(true);
  });

  it('re-opens quickly if the half-open probe fails again', () => {
    const cb = new AdapterCircuitBreaker({ threshold: 5, resetAfterMs: 30_000 });
    for (let i = 0; i < 5; i++) cb.onFailure();
    vi.advanceTimersByTime(30_001);
    expect(cb.isOpen()).toBe(false); // half-open, counter reset to 0
    // The probe fails → need a fresh streak of 5 to re-open.
    for (let i = 0; i < 5; i++) cb.onFailure();
    expect(cb.isOpen()).toBe(true);
  });

  it('honours a custom threshold', () => {
    const cb = new AdapterCircuitBreaker({ threshold: 2 });
    cb.onFailure();
    expect(cb.isOpen()).toBe(false);
    cb.onFailure();
    expect(cb.isOpen()).toBe(true);
  });
});
