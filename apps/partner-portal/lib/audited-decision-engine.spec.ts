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

  it('explicit truthy values enable regardless of env', () => {
    setNodeEnv('production');
    for (const v of ['1', 'true', 'YES', 'On']) {
      process.env.DECISION_ROUTE_USE_AUDITED_ENGINE = v;
      expect(isAuditedDecisionRouteEnabled()).toBe(true);
    }
    setNodeEnv('development');
    for (const v of ['1', 'true', 'YES', 'On']) {
      process.env.DECISION_ROUTE_USE_AUDITED_ENGINE = v;
      expect(isAuditedDecisionRouteEnabled()).toBe(true);
    }
  });

  it('explicit falsy values disable regardless of env', () => {
    setNodeEnv('development');
    for (const v of ['0', 'false', 'NO', 'Off']) {
      process.env.DECISION_ROUTE_USE_AUDITED_ENGINE = v;
      expect(isAuditedDecisionRouteEnabled()).toBe(false);
    }
  });

  it('P0-3: unset → OFF in EVERY env (no per-request not_configured warn)', () => {
    delete process.env.DECISION_ROUTE_USE_AUDITED_ENGINE;
    setNodeEnv('development');
    expect(isAuditedDecisionRouteEnabled()).toBe(false);
    setNodeEnv('production');
    expect(isAuditedDecisionRouteEnabled()).toBe(false);
    setNodeEnv('test');
    expect(isAuditedDecisionRouteEnabled()).toBe(false);
  });

  it('P0-3: unrecognised value → OFF (explicit opt-in only)', () => {
    process.env.DECISION_ROUTE_USE_AUDITED_ENGINE = 'maybe';
    setNodeEnv('production');
    expect(isAuditedDecisionRouteEnabled()).toBe(false);
    setNodeEnv('development');
    expect(isAuditedDecisionRouteEnabled()).toBe(false);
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

  // -------------------------------------------------------------------------
  // P1-2 (fail-loud seam): the binding's result is parsed against the
  // DecisionResult contract; a misconfigured binding fails LOUDLY (throw →
  // route 5xx) instead of serving malformed JSON to the consumer.
  // -------------------------------------------------------------------------

  it('P1-2: malformed result (missing required fields) THROWS, never served', async () => {
    const engine: AuditedDecisionEngine = {
      async decide() {
        // A misconfigured HTTP binding returns a partial/garbage shape.
        return {
          configured: true,
          result: { decisionId: 'x', engine: 'internal' } as unknown as DecisionResult,
        };
      },
    };
    await expect(
      runAuditedDecision({ applicationId: 'app-1', prequal: PREQUAL, engine }),
    ).rejects.toThrow('audited_engine_malformed_result');
  });

  it('P1-2: arm-mismatch (status/decisionMode disagree) THROWS', async () => {
    const engine: AuditedDecisionEngine = {
      async decide() {
        const bad = { ...auditedResult(), decisionMode: 'normal', status: 'failed' };
        return { configured: true, result: bad as unknown as DecisionResult };
      },
    };
    await expect(
      runAuditedDecision({ applicationId: 'app-1', prequal: PREQUAL, engine }),
    ).rejects.toThrow('audited_engine_malformed_result');
  });

  it('P1-2: a well-formed result passes the parse and is served', async () => {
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
    expect(result?.decisionMode).toBe('normal');
  });
});
