/**
 * Shared submit transport for the onboarding wizards.
 *
 * Why this exists
 * ---------------
 * Three wizards (the /welcome 5-step form, <BrandOnboardingWizard>,
 * and the EZ Check setup flow) each had a hand-rolled submit() whose
 * `catch` block routed to the "submitted" confirmation page. That is
 * the ghost-partner bug: a THROWN fetch (offline, DNS failure, server
 * unreachable) means the request most likely never reached the route
 * handler — there is no partner row, no session cookie, no welcome
 * email — yet the user was told their application was received.
 *
 * This helper centralises the decision so it can't regress per-wizard:
 *
 *   • 2xx            → { ok: true } — caller navigates to the
 *                      confirmation page.
 *   • non-2xx        → { ok: false } with the RFC-7807 `detail` from
 *                      the body (ADR-0014), or the caller's fallback
 *                      copy when the body isn't parseable.
 *   • thrown fetch   → { ok: false } with NETWORK_ERROR_MESSAGE.
 *                      NEVER success — the caller keeps the user on
 *                      the review step with their state intact so
 *                      they can retry.
 *
 * Idempotency
 * -----------
 * "Likely never reached the server" is not "certainly never reached
 * the server" — a request can land and the response can still be lost
 * (timeout, dropped connection). To make the retry safe, callers mint
 * ONE key per wizard mount (`newIdempotencyKey()` + `useMemo`) and we
 * send it as `X-Idempotency-Key` on every attempt. A server that
 * honours the header (POST /api/onboarding/submit does — see
 * `lib/partner-id.ts`) dedupes the retry instead of creating a second
 * record. Servers that don't honour it yet simply ignore the header.
 */

export type WizardSubmitResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly message: string };

/** Shown when the fetch itself throws. Explicit that nothing was
 *  submitted — the old behaviour claimed the opposite. */
export const NETWORK_ERROR_MESSAGE =
  'We couldn’t reach our servers — your application was NOT submitted. ' +
  'Check your connection and try again.';

/**
 * Mint a key for the wizard session. `crypto.randomUUID` everywhere we
 * ship to (all evergreen browsers + Node ≥ 19); the fallback covers
 * older WebViews and never collides in practice (timestamp + 2×48 bits
 * of Math.random) — and the server treats a malformed key as absent,
 * so the worst case is today's behaviour, never a wrong dedupe.
 */
export function newIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `ik_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}${Math.random()
    .toString(36)
    .slice(2, 10)}`;
}

/**
 * POST a wizard payload and classify the outcome. Never throws.
 *
 * `fallbackErrorMessage` is the wizard-specific copy used when a non-2xx
 * response has no readable `detail` — each wizard keeps its existing
 * voice ("Onboarding submission failed…", "Application failed…", …).
 */
export async function postWizardSubmission(
  endpoint: string,
  payload: unknown,
  opts: { idempotencyKey?: string; fallbackErrorMessage: string },
): Promise<WizardSubmitResult> {
  let res: Response;
  try {
    res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(opts.idempotencyKey ? { 'X-Idempotency-Key': opts.idempotencyKey } : {}),
      },
      credentials: 'include',
      body: JSON.stringify(payload),
    });
  } catch {
    // The request (probably) never left the building. Surfacing this as
    // failure — not success — is the entire point of this module.
    return { ok: false, message: NETWORK_ERROR_MESSAGE };
  }

  if (!res.ok) {
    const body: unknown = await res.json().catch(() => ({}));
    const detail =
      typeof body === 'object' && body !== null && 'detail' in body
        ? (body as { detail?: unknown }).detail
        : undefined;
    return {
      ok: false,
      message: typeof detail === 'string' ? detail : opts.fallbackErrorMessage,
    };
  }

  return { ok: true };
}
