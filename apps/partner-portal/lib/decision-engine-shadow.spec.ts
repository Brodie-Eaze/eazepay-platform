import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

import {
  isShadowEnabled,
  toLegacyView,
  compareToLegacy,
  runShadowComparison,
  notConfiguredShadowEngine,
  type ShadowDecideResponse,
  type ShadowDecisionEngine,
} from './decision-engine-shadow';
import type { RankedLender } from './decision-engine';
import { safeLog } from './safe-log';

const APP_ID = '11111111-1111-4111-8111-111111111111';

const included = (lenderId: string): RankedLender => ({
  included: true,
  lenderId,
  displayName: lenderId,
  propensityScore: 80,
  rank: 1,
  estimatedAprBps: 999,
  estimatedMaxCents: 10_000_00,
});

const excluded = (lenderId: string): RankedLender => ({
  included: false,
  lenderId,
  displayName: lenderId,
  reasonCode: 'tier_mismatch:C',
  regBReasonCode: 'CREDIT_PROFILE_NEGATIVE',
  principalReasonText: 'Credit application incomplete',
});

const engineResponse = (lenders: RankedLender[]): ShadowDecideResponse => ({
  rankedLenders: lenders,
});

describe('decision-engine-shadow', () => {
  beforeEach(() => {
    delete process.env.DECISION_ENGINE_SHADOW_ENABLED;
    vi.spyOn(safeLog, 'info').mockImplementation(() => {});
    vi.spyOn(safeLog, 'warn').mockImplementation(() => {});
    vi.spyOn(safeLog, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('isShadowEnabled — default OFF', () => {
    it('is OFF when unset', () => {
      expect(isShadowEnabled()).toBe(false);
    });

    it.each(['1', 'true', 'TRUE', 'yes', 'on'])('is ON for %s', (v) => {
      process.env.DECISION_ENGINE_SHADOW_ENABLED = v;
      expect(isShadowEnabled()).toBe(true);
    });

    it.each(['0', 'false', '', 'off', 'no', 'maybe'])('is OFF for %s', (v) => {
      process.env.DECISION_ENGINE_SHADOW_ENABLED = v;
      expect(isShadowEnabled()).toBe(false);
    });
  });

  describe('toLegacyView', () => {
    it('extracts included lender ids and de-duplicated Reg B reason codes', () => {
      const view = toLegacyView([included('a'), included('b'), excluded('c'), excluded('d')]);
      expect(view.includedLenderIds).toEqual(['a', 'b']);
      expect(view.reasonCodes).toEqual(['CREDIT_PROFILE_NEGATIVE']);
    });
  });

  describe('compareToLegacy', () => {
    it('matches when included sets + reasons agree', () => {
      const cmp = compareToLegacy({
        legacy: { includedLenderIds: ['a', 'b'], reasonCodes: [] },
        engine: engineResponse([included('a'), included('b')]),
      });
      expect(cmp.matches).toBe(true);
      expect(cmp.missingFromEngine).toEqual([]);
      expect(cmp.extraInEngine).toEqual([]);
    });

    it('flags a lender the engine dropped as missingFromEngine', () => {
      const cmp = compareToLegacy({
        legacy: { includedLenderIds: ['a', 'b'], reasonCodes: [] },
        engine: engineResponse([included('a')]),
      });
      expect(cmp.matches).toBe(false);
      expect(cmp.missingFromEngine).toEqual(['b']);
    });

    it('does not flag a deliberately suppressed lender (brand / MLA)', () => {
      const cmp = compareToLegacy({
        legacy: { includedLenderIds: ['a', 'b'], reasonCodes: [] },
        engine: engineResponse([included('a')]),
        suppressedLenderIds: ['b'],
      });
      expect(cmp.matches).toBe(true);
      expect(cmp.missingFromEngine).toEqual([]);
      expect(cmp.suppressed).toEqual(['b']);
    });

    it('flags a lender only the engine offered as extraInEngine', () => {
      const cmp = compareToLegacy({
        legacy: { includedLenderIds: ['a'], reasonCodes: [] },
        engine: engineResponse([included('a'), included('z')]),
      });
      expect(cmp.matches).toBe(false);
      expect(cmp.extraInEngine).toEqual(['z']);
    });

    it('flags reason-code divergence', () => {
      const cmp = compareToLegacy({
        legacy: { includedLenderIds: [], reasonCodes: ['DTI_EXCESSIVE'] },
        engine: engineResponse([excluded('c')]),
      });
      expect(cmp.matches).toBe(false);
      expect(cmp.reasonCodeDivergence).toEqual(['CREDIT_PROFILE_NEGATIVE', 'DTI_EXCESSIVE']);
    });
  });

  describe('runShadowComparison', () => {
    const prequal = {
      tier: 'A' as const,
      ficoBand: 760,
      dti: 0.25,
      openTradelines: 6,
      amountCents: 10_000_00,
      annualIncomeCents: 120_000_00,
      state: 'CA',
      brand: 'medpay' as const,
    };

    it('records a match and returns the comparison', async () => {
      const engine: ShadowDecisionEngine = {
        decide: vi.fn(async () => ({
          configured: true as const,
          response: engineResponse([included('a')]),
        })),
      };
      const cmp = await runShadowComparison({
        applicationId: APP_ID,
        prequal,
        legacy: { includedLenderIds: ['a'], reasonCodes: [] },
        engine,
      });
      expect(engine.decide).toHaveBeenCalledOnce();
      expect(cmp?.matches).toBe(true);
      expect(safeLog.info).toHaveBeenCalledWith(
        expect.objectContaining({ event: 'decision_engine.shadow.compared', matches: true }),
      );
    });

    it('records a mismatch loudly (warn + alert) on divergence', async () => {
      const engine: ShadowDecisionEngine = {
        decide: vi.fn(async () => ({
          configured: true as const,
          response: engineResponse([]),
        })),
      };
      const cmp = await runShadowComparison({
        applicationId: APP_ID,
        prequal,
        legacy: { includedLenderIds: ['a'], reasonCodes: [] },
        engine,
      });
      expect(cmp?.matches).toBe(false);
      expect(safeLog.warn).toHaveBeenCalledWith(
        expect.objectContaining({ event: 'decision_engine.shadow.compared', alert: true }),
      );
    });

    it('records a skip and returns null when the engine is not configured', async () => {
      const cmp = await runShadowComparison({
        applicationId: APP_ID,
        prequal,
        legacy: { includedLenderIds: ['a'], reasonCodes: [] },
        engine: notConfiguredShadowEngine,
      });
      expect(cmp).toBeNull();
      expect(safeLog.info).toHaveBeenCalledWith(
        expect.objectContaining({ event: 'decision_engine.shadow.skipped' }),
      );
    });

    it('fails open: an engine throw is swallowed and returns null', async () => {
      const engine: ShadowDecisionEngine = {
        decide: vi.fn(async () => {
          throw new Error('boom');
        }),
      };
      const cmp = await runShadowComparison({
        applicationId: APP_ID,
        prequal,
        legacy: { includedLenderIds: ['a'], reasonCodes: [] },
        engine,
      });
      expect(cmp).toBeNull();
      expect(safeLog.error).toHaveBeenCalledWith(
        expect.objectContaining({ event: 'decision_engine.shadow.error' }),
      );
    });
  });
});
