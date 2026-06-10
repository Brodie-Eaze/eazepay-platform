import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  NETWORK_ERROR_MESSAGE,
  newIdempotencyKey,
  postWizardSubmission,
} from './wizard-submit';

/**
 * Spec coverage for `lib/wizard-submit.ts`.
 *
 * The helper is the fix for the ghost-partner bug: three wizards used
 * to `catch {}` a thrown fetch and route to their "submitted"
 * confirmation page, telling the user an application was received when
 * the request never reached the server. The load-bearing assertion
 * here is therefore the regression pin: A THROWN FETCH MUST NEVER
 * RESOLVE TO `ok: true`. Everything else (detail extraction, header
 * wiring) is contract coverage so the three call-sites can stay thin.
 *
 * `fetch` is stubbed globally per-test; no network, no DOM.
 */

afterEach(() => {
  vi.unstubAllGlobals();
});

/** Minimal Response stand-in — the helper only reads `ok` + `json()`. */
function fakeResponse(ok: boolean, body?: unknown): Pick<Response, 'ok' | 'json'> {
  return {
    ok,
    json: body === undefined ? () => Promise.reject(new Error('no body')) : async () => body,
  };
}

const OPTS = { fallbackErrorMessage: 'Submission failed. Please try again.' };

describe('postWizardSubmission', () => {
  it('returns ok on a 2xx response', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(fakeResponse(true, { partnerId: 'p_x' })));
    const result = await postWizardSubmission('/api/onboarding/submit', { a: 1 }, OPTS);
    expect(result).toEqual({ ok: true });
  });

  it('REGRESSION (ghost partner): a thrown fetch is a failure, never a success', async () => {
    // This is what offline / DNS failure / unreachable server looks
    // like to the browser. The old per-wizard catch blocks routed to
    // the confirmation page here.
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')));
    const result = await postWizardSubmission('/api/onboarding/submit', { a: 1 }, OPTS);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toBe(NETWORK_ERROR_MESSAGE);
  });

  it('does not throw even when fetch throws', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')));
    await expect(postWizardSubmission('/x', {}, OPTS)).resolves.toBeDefined();
  });

  it('surfaces the RFC-7807 `detail` from a non-2xx body', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(fakeResponse(false, { detail: 'EIN failed validation.' })),
    );
    const result = await postWizardSubmission('/x', {}, OPTS);
    expect(result).toEqual({ ok: false, message: 'EIN failed validation.' });
  });

  it('falls back to the wizard copy when the error body is not JSON', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(fakeResponse(false /* json() rejects */)));
    const result = await postWizardSubmission('/x', {}, OPTS);
    expect(result).toEqual({ ok: false, message: OPTS.fallbackErrorMessage });
  });

  it('falls back when `detail` is present but not a string', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(fakeResponse(false, { detail: { nested: true } })),
    );
    const result = await postWizardSubmission('/x', {}, OPTS);
    expect(result).toEqual({ ok: false, message: OPTS.fallbackErrorMessage });
  });

  it('POSTs JSON with credentials and the X-Idempotency-Key header when a key is given', async () => {
    const fetchMock = vi.fn().mockResolvedValue(fakeResponse(true, {}));
    vi.stubGlobal('fetch', fetchMock);
    await postWizardSubmission(
      '/api/onboarding/submit',
      { legalName: 'Brodie Dental' },
      { ...OPTS, idempotencyKey: 'ik_test_0123456789abcdef' },
    );
    expect(fetchMock).toHaveBeenCalledWith('/api/onboarding/submit', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Idempotency-Key': 'ik_test_0123456789abcdef',
      },
      credentials: 'include',
      body: JSON.stringify({ legalName: 'Brodie Dental' }),
    });
  });

  it('omits the X-Idempotency-Key header when no key is given', async () => {
    const fetchMock = vi.fn().mockResolvedValue(fakeResponse(true, {}));
    vi.stubGlobal('fetch', fetchMock);
    await postWizardSubmission('/x', {}, OPTS);
    const init = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect(Object.keys(init.headers as Record<string, string>)).toEqual(['Content-Type']);
  });
});

describe('newIdempotencyKey', () => {
  it('mints distinct keys per call', () => {
    expect(newIdempotencyKey()).not.toBe(newIdempotencyKey());
  });

  it('mints keys the server accepts as well-formed (16–128 chars of [A-Za-z0-9_-])', () => {
    // Mirrors IDEMPOTENCY_KEY_SHAPE in `lib/partner-id.ts` — a key the
    // server rejects would silently disable the retry-dedupe.
    expect(newIdempotencyKey()).toMatch(/^[A-Za-z0-9_-]{16,128}$/);
  });

  it('mints well-formed keys via the fallback path (no crypto.randomUUID)', () => {
    // Older WebViews: `crypto` exists but `randomUUID` doesn't.
    vi.stubGlobal('crypto', {});
    const key = newIdempotencyKey();
    expect(key).toMatch(/^[A-Za-z0-9_-]{16,128}$/);
    expect(key).not.toBe(newIdempotencyKey());
  });
});
