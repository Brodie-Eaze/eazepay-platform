import { describe, expect, it, afterEach } from 'vitest';
import {
  isAuditedDecisionRouteEnabled,
  notConfiguredAuditedEngine,
  resolveAuditedDecisionEngine,
  runAuditedDecision,
  type AuditedDecisionEngine,
} from './audited-decision-engine';
import type { DecisionResult, PrequalInputs } from './decision-engine';

/**
 * ADR-0048 unit coverage for the audited-engine port: flag semantics
 * (env-derived default + explicit override), the not-configured production
 * default, and `runAuditedDecision`'s configured/not-configured contract.
 */

const PREQUAL: PrequalInputs = {
  tier: 'A',
  ficoBand: 760,
  dti: 0.25,
  openTradelines: 6,
  amountCents: 1_200_000,
  annualIncomeCents: 9_000_000,
  state: 'TX',
  brand: 'medpay',
};

function auditedResult(): DecisionResult {
  return {
    decisionId: 'dec_audited_unit',
    engine: 'internal',
    engineVersion: 'audited_v1',
    engineFallback: false,
    latencyMs: 1,
    decisionMode: 'normal',
    status: 'ok',
    detail: null,
    rankedLenders: [],
    eligibleCount: 0,
    excludedCount: 0,
    topPropensityScore: null,
  };
}

describe('isAuditedDecisionRouteEnabled (ADR-0048 flag)', () => {
  const originalNodeEnv = process.env.NODE_ENV;
  // NODE_ENV is typed read-only; the repo idiom casts to a mutable record
  // (see env.spec.ts / embed/prequal/route.spec.ts).
  const setNodeEnv = (v: string): void => {
    (process.env as Record<string, string>).NODE_ENV = v;
  };

  afterEach(() => {
    delete process.env.DECISION_ROUTE_USE_AUDITED_ENGINE;
    if (originalNodeEnv === undefined) {
      delete (process.env as Record<string, string>).NODE_ENV;
    } else {
      setNodeEnv(originalNodeEnv);
    }
  });

  it('explicit truthy values win regardless of env', () => {
    setNodeEnv('production');
    for (const v of ['1', 'true', 'YES', 'On']) {
      process.env.DECISION_ROUTE_USE_AUDITED_ENGINE = v;
      expect(isAuditedDecisionRouteEnabled()).toBe(true);
    }
  });

  it('explicit falsy values win regardless of env', () => {
    setNodeEnv('development');
    for (const v of ['0', 'false', 'NO', 'Off']) {
      process.env.DECISION_ROUTE_USE_AUDITED_ENGINE = v;
      expect(isAuditedDecisionRouteEnabled()).toBe(false);
    }
  });

  it('unset → ON in non-prod, OFF in prod', () => {
    delete process.env.DECISION_ROUTE_USE_AUDITED_ENGINE;
    setNodeEnv('development');
    expect(isAuditedDecisionRouteEnabled()).toBe(true);
    setNodeEnv('production');
    expect(isAuditedDecisionRouteEnabled()).toBe(false);
  });

  it('unrecognised value falls back to the env-derived default', () => {
    process.env.DECISION_ROUTE_USE_AUDITED_ENGINE = 'maybe';
    setNodeEnv('production');
    expect(isAuditedDecisionRouteEnabled()).toBe(false);
    setNodeEnv('development');
    expect(isAuditedDecisionRouteEnabled()).toBe(true);
  });
});

describe('notConfiguredAuditedEngine / resolveAuditedDecisionEngine', () => {
  it('the production default binding reports not-configured (never throws)', async () => {
    const outcome = await notConfiguredAuditedEngine.decide({
      applicationId: 'app-1',
      prequal: PREQUAL,
    });
    expect(outcome).toEqual({ configured: false, reason: 'audited_engine_not_configured' });
  });

  it('resolve returns the not-configured default until the HTTP binding is wired', async () => {
    const engine = resolveAuditedDecisionEngine();
    const outcome = await engine.decide({ applicationId: 'app-1', prequal: PREQUAL });
    expect(outcome.configured).toBe(false);
  });
});

describe('runAuditedDecision', () => {
  it('configured binding → returns the audited result', async () => {
    const engine: AuditedDecisionEngine = {
      async decide() {
        return { configured: true, result: auditedResult() };
      },
    };
    const result = await runAuditedDecision({
      applicationId: 'app-1',
      prequal: PREQUAL,
      engine,
    });
    expect(result?.decisionId).toBe('dec_audited_unit');
    expect(result?.engineVersion).toBe('audited_v1');
  });

  it('not-configured binding → returns null so the route falls back to legacy', async () => {
    const result = await runAuditedDecision({
      applicationId: 'app-1',
      prequal: PREQUAL,
      engine: notConfiguredAuditedEngine,
    });
    expect(result).toBeNull();
  });
});
