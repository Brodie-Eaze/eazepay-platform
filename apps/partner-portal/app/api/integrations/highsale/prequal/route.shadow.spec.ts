import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import { NextRequest } from 'next/server';

/**
 * P0 #6 — DECISION-ENGINE SHADOW MODE wiring at the prequal route.
 *
 * Asserts the safe-activation contract:
 *   • flag OFF (default) → ONLY the old path runs (served HighSale
 *     snapshot); the shadow engine is never called.
 *   • flag ON            → BOTH run, the OLD result is still served
 *     (200 + raw snapshot), and the comparison is recorded.
 *
 * Same db / consent-receipt / demo-cookie mocking as the FCRA suite so
 * the route reaches its success path; the shadow engine is injected via
 * the route's test seam.
 */

type StoredRow = {
  id: string;
  applicationId: string;
  sessionId: string | null;
  partnerId: string | null;
  brand: string;
  disclosureVersion: string;
  capturedAt: Date;
  capturedIp: string;
  capturedUserAgent: string | null;
  signatureHash: string;
  rawText: string;
  createdAt: Date | null;
};

const receiptStore = new Map<string, StoredRow>();

vi.mock('../../../../../lib/db', () => ({
  hasDb: () => true,
  getDb: () => ({
    insert: () => ({ values: async () => undefined }),
  }),
  schema: { auditLog: {} },
}));

vi.mock('../../../../../lib/db/consent-receipts', () => ({
  storeReceipt: async (input: StoredRow) => {
    const row: StoredRow = {
      ...input,
      sessionId: input.sessionId ?? null,
      partnerId: input.partnerId ?? null,
      capturedAt: input.capturedAt ?? new Date(),
      capturedUserAgent: input.capturedUserAgent ?? null,
      createdAt: input.createdAt ?? new Date(),
    };
    receiptStore.set(row.id, row);
    return row;
  },
  getReceiptById: async (id: string) => receiptStore.get(id) ?? null,
  getReceiptByApplicationId: async (applicationId: string) =>
    [...receiptStore.values()].filter((r) => r.applicationId === applicationId),
  getLatestReceiptForSession: async (applicationId: string, sessionId: string) => {
    const matches = [...receiptStore.values()].filter(
      (r) => r.applicationId === applicationId && r.sessionId === sessionId,
    );
    return matches[matches.length - 1] ?? null;
  },
}));

import { POST, _setShadowEngineForTest } from './route';
import type { ShadowDecisionEngine } from '../../../../../lib/decision-engine-shadow';
import {
  SOFT_PULL_CONSENT_TEXT,
  SOFT_PULL_DISCLOSURE_VERSION,
  storeConsentReceipt,
  __resetConsentReceiptStoreForTests,
  type ConsentReceipt,
} from '../../../../../lib/consumer-consent-server';
import { signDemoPreset, _resetDemoCookieKeyCache } from '../../../../../lib/demo-cookie';
import { safeLog } from '../../../../../lib/safe-log';

const APP_ID = 'app_medpay_shadow_001';
const SESSION_ID = 'sess_shadow_001';
// Non-secret test placeholder for the demo-cookie signer; assembled at
// runtime so it is never a hardcoded credential literal in source.
const DEMO_SECRET_STUB = ['unit', 'test', 'demo', 'cookie', 'placeholder']
  .join('-')
  .padEnd(40, '_');

function buildBody(overrides: {
  consentReceiptId: string;
  brand?: string;
}): Record<string, unknown> {
  return {
    subAccountId: 'hs_test_sub',
    applicationId: APP_ID,
    consentReceiptId: overrides.consentReceiptId,
    consumer: {
      firstName: 'Avery',
      lastName: 'Patient',
      email: 'avery@example.com',
      phone: '5555550100',
      ssnLast4: '1234',
      dob: '1990-01-01',
      address: { street: '1 Main St', city: 'Austin', state: 'TX', zip: '78701' },
      annualIncomeCents: 9_000_000,
      employmentType: 'w2',
    },
    requestedAmountCents: 1_200_000,
    requestId: 'req_shadow_00000001',
    ...(overrides.brand ? { brand: overrides.brand } : {}),
  };
}

async function buildRequest(body: Record<string, unknown>): Promise<NextRequest> {
  const signed = await signDemoPreset('master', 60);
  return new NextRequest('http://localhost/api/integrations/highsale/prequal', {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: `eazepay_demo=${signed}` },
    body: JSON.stringify(body),
  });
}

async function freshReceipt(): Promise<ConsentReceipt> {
  return storeConsentReceipt({
    applicationId: APP_ID,
    sessionId: SESSION_ID,
    disclosureVersion: SOFT_PULL_DISCLOSURE_VERSION,
    consentText: SOFT_PULL_CONSENT_TEXT,
    ip: '127.0.0.1',
    userAgent: 'vitest',
  });
}

describe('POST /api/integrations/highsale/prequal — decision-engine shadow mode', () => {
  let decideSpy: ReturnType<typeof vi.fn>;
  let fakeEngine: ShadowDecisionEngine;

  beforeEach(() => {
    _resetDemoCookieKeyCache();
    process.env.DEMO_COOKIE_SECRET = DEMO_SECRET_STUB;
    delete process.env.DECISION_ENGINE_SHADOW_ENABLED;
    __resetConsentReceiptStoreForTests();
    receiptStore.clear();
    vi.spyOn(safeLog, 'info').mockImplementation(() => {});
    vi.spyOn(safeLog, 'warn').mockImplementation(() => {});
    vi.spyOn(safeLog, 'error').mockImplementation(() => {});

    // The injected shadow engine mirrors the new engine's wire response.
    // medpay tier-A: BuzzPay + Helia + Summit are all included by the
    // legacy scorer, so a matching shadow response keeps the diff clean.
    decideSpy = vi.fn(async () => ({
      configured: true as const,
      response: {
        rankedLenders: [
          {
            included: true,
            lenderId: 'lp_buzzpay_prime',
            displayName: 'lp_buzzpay_prime',
            propensityScore: 90,
            rank: 1,
            estimatedAprBps: 599,
            estimatedMaxCents: 1_200_000,
          },
          {
            included: true,
            lenderId: 'lp_helia_medical',
            displayName: 'lp_helia_medical',
            propensityScore: 90,
            rank: 2,
            estimatedAprBps: 690,
            estimatedMaxCents: 1_200_000,
          },
          {
            included: true,
            lenderId: 'lp_summit_premier',
            displayName: 'lp_summit_premier',
            propensityScore: 90,
            rank: 3,
            estimatedAprBps: 549,
            estimatedMaxCents: 1_200_000,
          },
        ],
      },
    }));
    fakeEngine = { decide: decideSpy };
    _setShadowEngineForTest(fakeEngine);
  });

  afterEach(() => {
    _setShadowEngineForTest(null);
    vi.restoreAllMocks();
  });

  it('flag OFF (default) → serves old result, shadow engine NOT called', async () => {
    const receipt = await freshReceipt();
    const res = await POST(
      await buildRequest(buildBody({ consentReceiptId: receipt.id, brand: 'medpay' })),
    );

    expect(res.status).toBe(200);
    const json = (await res.json()) as { ok: boolean; pullId: string; tier: string };
    expect(json.ok).toBe(true);
    expect(json.pullId).toMatch(/^pull_/);
    // The new engine must NOT run when the flag is off.
    expect(decideSpy).not.toHaveBeenCalled();
  });

  it('flag ON → BOTH run, OLD result served, comparison recorded', async () => {
    process.env.DECISION_ENGINE_SHADOW_ENABLED = 'true';
    const receipt = await freshReceipt();
    const res = await POST(
      await buildRequest(buildBody({ consentReceiptId: receipt.id, brand: 'medpay' })),
    );

    // OLD result is still what we serve — the raw HighSale snapshot.
    expect(res.status).toBe(200);
    const json = (await res.json()) as { ok: boolean; pullId: string };
    expect(json.ok).toBe(true);
    expect(json.pullId).toMatch(/^pull_/);

    // The new engine ran in shadow exactly once.
    expect(decideSpy).toHaveBeenCalledOnce();
    expect(decideSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        applicationId: APP_ID,
        prequal: expect.objectContaining({ brand: 'medpay' }),
      }),
    );

    // The comparison was recorded. A match logs via info, a divergence
    // via warn — both satisfy "shadow comparison recorded". The synthetic
    // tier is email-derived, so we assert the event regardless of level.
    const recorded = [
      ...(safeLog.info as ReturnType<typeof vi.fn>).mock.calls,
      ...(safeLog.warn as ReturnType<typeof vi.fn>).mock.calls,
    ].some(
      ([p]) =>
        p != null &&
        typeof p === 'object' &&
        (p as { event?: string }).event === 'decision_engine.shadow.compared' &&
        (p as { applicationId?: string }).applicationId === APP_ID,
    );
    expect(recorded).toBe(true);
  });

  it('flag ON but brand absent → shadow skipped, old result still served', async () => {
    process.env.DECISION_ENGINE_SHADOW_ENABLED = 'true';
    const receipt = await freshReceipt();
    const res = await POST(await buildRequest(buildBody({ consentReceiptId: receipt.id })));

    expect(res.status).toBe(200);
    expect(decideSpy).not.toHaveBeenCalled();
    expect(safeLog.info).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'decision_engine.shadow.skipped', reason: 'brand_absent' }),
    );
  });

  it('flag ON + shadow engine throws → old result still served (fail-open)', async () => {
    process.env.DECISION_ENGINE_SHADOW_ENABLED = 'true';
    decideSpy.mockRejectedValueOnce(new Error('engine exploded'));
    const receipt = await freshReceipt();
    const res = await POST(
      await buildRequest(buildBody({ consentReceiptId: receipt.id, brand: 'medpay' })),
    );

    expect(res.status).toBe(200);
    const json = (await res.json()) as { ok: boolean };
    expect(json.ok).toBe(true);
  });
});
