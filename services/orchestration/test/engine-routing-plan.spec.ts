import { describe, it, expect } from 'vitest';
import { buildRoutingPlan, type RoutingCandidate } from '../src/decision/engine/index.js';

const c = (
  id: string,
  propensity: number,
  priority: number,
  estAprBps: number,
): RoutingCandidate => ({
  lenderId: id,
  lenderProductId: `lp_${id}`,
  propensity,
  priority,
  estAprBps,
});

describe('routing plan — propensity-ordered descent (efficiency, not display)', () => {
  it('orders the PULL sequence by approval likelihood, highest first', () => {
    const plan = buildRoutingPlan([
      c('low', 30, 0, 500),
      c('high', 90, 0, 2500),
      c('mid', 60, 0, 1500),
    ]);
    expect(plan.steps.map((s) => s.lenderId)).toEqual(['high', 'mid', 'low']);
    expect(plan.steps.map((s) => s.order)).toEqual([1, 2, 3]);
  });

  it('PULL order is DECOUPLED from consumer cost — the cheapest lender is not pulled first when its approval odds are lowest', () => {
    // 'cheap' has the best APR (best for the consumer) but the lowest propensity.
    const plan = buildRoutingPlan([c('cheap', 20, 0, 300), c('likely', 85, 0, 2900)]);
    // The efficiency descent attempts the high-propensity lender first...
    expect(plan.steps[0].lenderId).toBe('likely');
    // ...which is NOT the cheapest. Consumer display order (cost) is produced
    // elsewhere and is unaffected by this plan — that separation is the point.
  });

  it('breaks propensity ties by catalog priority, then cost, deterministically', () => {
    const plan = buildRoutingPlan([c('b', 50, 5, 1000), c('a', 50, 9, 1200)]);
    expect(plan.steps.map((s) => s.lenderId)).toEqual(['a', 'b']); // a: higher priority
  });

  it('carries a stop-after-N rule (default 3, overridable)', () => {
    expect(buildRoutingPlan([]).stopAfterApprovals).toBe(3);
    expect(buildRoutingPlan([], { stopAfterApprovals: 1 }).stopAfterApprovals).toBe(1);
  });

  it('is deterministic — equal inputs produce a deeply-equal plan', () => {
    const input = [c('x', 70, 1, 900), c('y', 70, 1, 900)];
    expect(buildRoutingPlan(input)).toEqual(buildRoutingPlan(input));
  });
});
