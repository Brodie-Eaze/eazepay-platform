import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CrsCreditPullAdapter,
  type CreditPullInput,
  type CreditPullSubject,
  type CreditPullSubjectProvider,
} from '../src/decision/engine/index.js';

/**
 * CRS soft-pull adapter (ADR-0030). These tests pin the four load-bearing
 * guarantees:
 *   1. Env-absent → 'not_configured', NO fetch attempted (graceful fallback).
 *   2. A 2xx CRS response maps to {fico, vantage, dti, openTradelines, mlaCovered}.
 *   3. Network error / non-2xx / invalid JSON → clean 'error' (NOT a throw).
 *   4. PII (SSN/DOB/name) never reaches a log line — only de-identified fields.
 */

const APPLICATION_ID = '11111111-1111-1111-1111-111111111111';
const USER_ID = '22222222-2222-2222-2222-222222222222';

const INPUT: CreditPullInput = {
  applicationId: APPLICATION_ID,
  userId: USER_ID,
  permissiblePurpose: 'consumer_initiated_credit_transaction',
  subjectRef: USER_ID,
};

const SUBJECT: CreditPullSubject = {
  firstName: 'Jane',
  lastName: 'Borrower',
  dateOfBirth: '1990-04-01',
  ssn: '123-45-6789',
  addressLine1: '1 Market St',
  city: 'San Francisco',
  state: 'CA',
  zip: '94105',
};

function subjectProvider(subject: CreditPullSubject | null): CreditPullSubjectProvider {
  return { resolveSubject: () => Promise.resolve(subject) };
}

const ORIGINAL_BASE = process.env.CRS_BASE_URL;
const ORIGINAL_KEY = process.env.CRS_API_KEY;

afterEach(() => {
  if (ORIGINAL_BASE === undefined) delete process.env.CRS_BASE_URL;
  else process.env.CRS_BASE_URL = ORIGINAL_BASE;
  if (ORIGINAL_KEY === undefined) delete process.env.CRS_API_KEY;
  else process.env.CRS_API_KEY = ORIGINAL_KEY;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('CrsCreditPullAdapter — not configured (graceful fallback)', () => {
  it('returns not_configured and attempts NO fetch when env is absent', async () => {
    delete process.env.CRS_BASE_URL;
    delete process.env.CRS_API_KEY;
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    const adapter = new CrsCreditPullAdapter(subjectProvider(SUBJECT));
    const out = await adapter.attemptPull(INPUT, { signal: AbortSignal.timeout(5_000) });

    expect(out.status).toBe('not_configured');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('returns not_configured when the vault subject provider is not wired', async () => {
    process.env.CRS_BASE_URL = 'https://api.crscredit.test';
    process.env.CRS_API_KEY = 'k_test';
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    // No subject provider injected → cannot decrypt PII → fall back, no fetch.
    const adapter = new CrsCreditPullAdapter(undefined);
    const out = await adapter.attemptPull(INPUT, { signal: AbortSignal.timeout(5_000) });

    expect(out.status).toBe('not_configured');
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('CrsCreditPullAdapter — successful pull mapping', () => {
  beforeEach(() => {
    process.env.CRS_BASE_URL = 'https://api.crscredit.test';
    process.env.CRS_API_KEY = 'k_test';
  });

  it('maps a 2xx CRS response to the normalised bureau signals', async () => {
    const fetchSpy = vi.fn(async () =>
      jsonResponse(200, {
        fico: 742,
        vantage: 760,
        dti: 0.28,
        openTradelines: 6,
        mlaCovered: true,
        requestId: 'crs-req-abc',
        keyFactors: ['a', 'b', 'c', 'd', 'e'],
      }),
    );
    vi.stubGlobal('fetch', fetchSpy);

    const adapter = new CrsCreditPullAdapter(subjectProvider(SUBJECT));
    const out = await adapter.attemptPull(INPUT, { signal: AbortSignal.timeout(5_000) });

    expect(out.status).toBe('ok');
    if (out.status !== 'ok') throw new Error('unreachable');
    expect(out.pull.fico).toBe(742);
    expect(out.pull.vantage).toBe(760);
    expect(out.pull.dti).toBe(0.28);
    expect(out.pull.openTradelines).toBe(6);
    expect(out.pull.mlaCovered).toBe(true);
    expect(out.pull.permissiblePurpose).toBe('consumer_initiated_credit_transaction');
    expect(out.pull.snapshotId).toBe('crs-req-abc');

    // ADR-0045: the §615(a)(1) disclosure inputs now survive the attemptPull()
    // narrowing — score, model range, bureau identity, and the ≤4-capped key
    // factors all reach the projection the orchestrator threads into the AAN.
    expect(out.pull.bureauName).toBe('crs');
    expect(out.pull.score).toBe(742);
    expect(out.pull.scoreModel).toBe('fico');
    expect(out.pull.scoreRangeLow).toBe(300);
    expect(out.pull.scoreRangeHigh).toBe(850);
    expect(out.pull.keyFactors).toEqual(['a', 'b', 'c', 'd']); // capped at 4 (§609(f))

    // Exactly one POST to /v2/softpull with the API-key auth header.
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.crscredit.test/v2/softpull');
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer k_test');
  });

  it('treats absent mlaCovered as false and missing scores as null (thin file)', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(200, { dti: null }));
    vi.stubGlobal('fetch', fetchSpy);

    const adapter = new CrsCreditPullAdapter(subjectProvider(SUBJECT));
    const out = await adapter.attemptPull(INPUT, { signal: AbortSignal.timeout(5_000) });

    expect(out.status).toBe('ok');
    if (out.status !== 'ok') throw new Error('unreachable');
    expect(out.pull.fico).toBeNull();
    expect(out.pull.vantage).toBeNull();
    expect(out.pull.dti).toBeNull();
    expect(out.pull.openTradelines).toBeNull();
    expect(out.pull.mlaCovered).toBe(false);
    // ADR-0045: a thin file discloses no score — the disclosure inputs are
    // null/empty so the AAN call site marks scoreWasUsed=false (no fabrication).
    expect(out.pull.score).toBeNull();
    expect(out.pull.scoreModel).toBeNull();
    expect(out.pull.scoreRangeLow).toBeNull();
    expect(out.pull.scoreRangeHigh).toBeNull();
    expect(out.pull.keyFactors).toEqual([]);
  });
});

describe('CrsCreditPullAdapter — §615(a)(1) score-disclosure fidelity', () => {
  beforeEach(() => {
    process.env.CRS_BASE_URL = 'https://api.crscredit.test';
    process.env.CRS_API_KEY = 'k_test';
  });

  it('discloses the model CRS actually returned, not a hardcoded fico (VantageScore)', async () => {
    // CRS scored against VantageScore 4.0 (300–850). The disclosure MUST say so;
    // claiming "fico" would be a §615(a)(1) accuracy defect even though the
    // range happens to coincide.
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse(200, {
          fico: 690,
          scoreModel: 'vantage4',
          bureauName: 'experian',
          dti: 0.3,
        }),
      ),
    );
    const adapter = new CrsCreditPullAdapter(subjectProvider(SUBJECT));
    const out = await adapter.attemptPull(INPUT, { signal: AbortSignal.timeout(5_000) });

    expect(out.status).toBe('ok');
    if (out.status !== 'ok') throw new Error('unreachable');
    expect(out.pull.scoreModel).toBe('vantage4');
    expect(out.pull.bureauName).toBe('experian');
    expect(out.pull.scoreRangeLow).toBe(300);
    expect(out.pull.scoreRangeHigh).toBe(850);
    expect(out.pull.score).toBe(690);
  });

  it('uses the documented FICO 300/850 default only when CRS omits model + range', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse(200, { fico: 742, dti: 0.28 })),
    );
    const adapter = new CrsCreditPullAdapter(subjectProvider(SUBJECT));
    const out = await adapter.attemptPull(INPUT, { signal: AbortSignal.timeout(5_000) });

    expect(out.status).toBe('ok');
    if (out.status !== 'ok') throw new Error('unreachable');
    expect(out.pull.scoreModel).toBe('fico');
    expect(out.pull.bureauName).toBe('crs');
    expect(out.pull.scoreRangeLow).toBe(300);
    expect(out.pull.scoreRangeHigh).toBe(850);
  });

  it('honours a model whose range differs from FICO (VantageScore 2.0 = 501/990)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse(200, { fico: 720, scoreModel: 'vantage2', dti: 0.25 })),
    );
    const adapter = new CrsCreditPullAdapter(subjectProvider(SUBJECT));
    const out = await adapter.attemptPull(INPUT, { signal: AbortSignal.timeout(5_000) });

    expect(out.status).toBe('ok');
    if (out.status !== 'ok') throw new Error('unreachable');
    expect(out.pull.scoreModel).toBe('vantage2');
    expect(out.pull.scoreRangeLow).toBe(501);
    expect(out.pull.scoreRangeHigh).toBe(990);
  });

  it('honours an explicit CRS range for an unknown model name', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse(200, {
          fico: 55,
          scoreModel: 'custom-internal-v1',
          scoreRange: { low: 0, high: 100 },
        }),
      ),
    );
    const adapter = new CrsCreditPullAdapter(subjectProvider(SUBJECT));
    const out = await adapter.attemptPull(INPUT, { signal: AbortSignal.timeout(5_000) });

    expect(out.status).toBe('ok');
    if (out.status !== 'ok') throw new Error('unreachable');
    expect(out.pull.scoreModel).toBe('custom-internal-v1');
    expect(out.pull.scoreRangeLow).toBe(0);
    expect(out.pull.scoreRangeHigh).toBe(100);
  });

  it('fails closed when CRS returns a model + range that contradict each other', async () => {
    // CRS says "fico" (canonically 300–850) but hands us a 501–990 range. We
    // must NOT disclose a self-contradictory pair — fail-closed instead.
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse(200, {
          fico: 720,
          scoreModel: 'fico',
          scoreRange: { low: 501, high: 990 },
        }),
      ),
    );
    const adapter = new CrsCreditPullAdapter(subjectProvider(SUBJECT));
    const out = await adapter.attemptPull(INPUT, { signal: AbortSignal.timeout(5_000) });

    expect(out.status).toBe('error');
    if (out.status === 'error') expect(out.code).toBe('crs_score_model_range_mismatch');
  });

  it('fails closed on a backwards/degenerate range', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse(200, {
          fico: 700,
          scoreModel: 'custom',
          scoreRange: { low: 850, high: 300 },
        }),
      ),
    );
    const adapter = new CrsCreditPullAdapter(subjectProvider(SUBJECT));
    const out = await adapter.attemptPull(INPUT, { signal: AbortSignal.timeout(5_000) });

    expect(out.status).toBe('error');
    if (out.status === 'error') expect(out.code).toBe('crs_score_range_invalid');
  });

  it('records the bureau identity but no model/range on a thin file', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse(200, { bureauName: 'transunion', dti: 0.4 })),
    );
    const adapter = new CrsCreditPullAdapter(subjectProvider(SUBJECT));
    const out = await adapter.attemptPull(INPUT, { signal: AbortSignal.timeout(5_000) });

    expect(out.status).toBe('ok');
    if (out.status !== 'ok') throw new Error('unreachable');
    expect(out.pull.score).toBeNull();
    expect(out.pull.scoreModel).toBeNull();
    expect(out.pull.scoreRangeLow).toBeNull();
    expect(out.pull.scoreRangeHigh).toBeNull();
    // Bureau of record is still captured even on a thin file.
    expect(out.pull.bureauName).toBe('transunion');
  });
});

describe('CrsCreditPullAdapter — clean fallback on failure (never throws)', () => {
  beforeEach(() => {
    process.env.CRS_BASE_URL = 'https://api.crscredit.test';
    process.env.CRS_API_KEY = 'k_test';
  });

  it('returns error (not a throw) on a network error', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('ECONNREFUSED');
      }),
    );
    const adapter = new CrsCreditPullAdapter(subjectProvider(SUBJECT));
    const out = await adapter.attemptPull(INPUT, { signal: AbortSignal.timeout(5_000) });
    expect(out.status).toBe('error');
    if (out.status === 'error') expect(out.code).toBe('crs_network_error');
  });

  it('returns error on a non-2xx response', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse(503, { message: 'unavailable' })),
    );
    const adapter = new CrsCreditPullAdapter(subjectProvider(SUBJECT));
    const out = await adapter.attemptPull(INPUT, { signal: AbortSignal.timeout(5_000) });
    expect(out.status).toBe('error');
    if (out.status === 'error') expect(out.code).toBe('crs_http_error');
  });

  it('returns error when the response is not valid JSON', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('not json', { status: 200 })),
    );
    const adapter = new CrsCreditPullAdapter(subjectProvider(SUBJECT));
    const out = await adapter.attemptPull(INPUT, { signal: AbortSignal.timeout(5_000) });
    expect(out.status).toBe('error');
    if (out.status === 'error') expect(out.code).toBe('crs_invalid_json');
  });

  it('returns error when the vault subject is unavailable for this application', async () => {
    vi.stubGlobal('fetch', vi.fn());
    // Provider wired but resolves null → no PII to identify the pull.
    const adapter = new CrsCreditPullAdapter(subjectProvider(null));
    const out = await adapter.attemptPull(INPUT, { signal: AbortSignal.timeout(5_000) });
    expect(out.status).toBe('error');
    if (out.status === 'error') expect(out.code).toBe('crs_subject_unavailable');
  });
});

describe('CrsCreditPullAdapter — no PII in logs (FCRA / PII boundary)', () => {
  beforeEach(() => {
    process.env.CRS_BASE_URL = 'https://api.crscredit.test';
    process.env.CRS_API_KEY = 'k_test';
  });

  it('never writes the SSN/DOB/name/score to any log line', async () => {
    const seen: string[] = [];
    const adapter = new CrsCreditPullAdapter(subjectProvider(SUBJECT));
    // Capture every sink on the adapter's instance logger.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const logger = (adapter as any).logger as Record<string, unknown>;
    for (const level of ['log', 'error', 'warn', 'debug', 'verbose'] as const) {
      if (typeof logger[level] !== 'function') continue;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      vi.spyOn(logger as any, level).mockImplementation((...args: unknown[]) => {
        seen.push(JSON.stringify(args));
      });
    }

    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse(200, {
          fico: 742,
          vantage: 760,
          dti: 0.28,
          openTradelines: 6,
          mlaCovered: false,
          requestId: 'crs-req-xyz',
        }),
      ),
    );

    const out = await adapter.attemptPull(INPUT, { signal: AbortSignal.timeout(5_000) });
    expect(out.status).toBe('ok');

    const blob = seen.join('\n');
    // PII identifiers must never appear in any captured log argument.
    expect(blob).not.toContain('123-45-6789'); // SSN
    expect(blob).not.toContain('1990-04-01'); // DOB
    expect(blob).not.toContain('Borrower'); // last name
    expect(blob).not.toContain('1 Market St'); // address
    // The raw FICO/Vantage scores must not be logged either.
    expect(blob).not.toContain('742');
    expect(blob).not.toContain('760');
    // De-identified correlation IS allowed (proves logging happened at all).
    expect(blob).toContain(APPLICATION_ID);
  });
});

/** Build a JSON Response with the given status + body. */
function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}
