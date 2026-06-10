/**
 * Partner-id minting for POST /api/onboarding/submit.
 *
 * Extracted from the route handler so the id contract — and in
 * particular the retry-dedupe property below — is pinned by a spec
 * (`lib/partner-id.spec.ts`; the vitest config deliberately excludes
 * `app/**` route files).
 *
 * The id is human-readable (`p_brodie-dental_<suffix>`) and the suffix
 * comes from one of two places:
 *
 *   • With a well-formed `X-Idempotency-Key` (the wizards send one per
 *     mount — see `lib/wizard-submit.ts`): suffix = first 16 hex chars
 *     of SHA-256(key). DETERMINISTIC, so a client retry of a submit
 *     whose response was lost mints the SAME id, and the route's
 *     existing `.onConflictDoNothing({ target: partners.id })` turns
 *     the duplicate insert into a no-op instead of a second partner.
 *     Hashing (rather than embedding the key) means the full key's
 *     entropy guards the id — a 64-bit suffix isn't enumerable by an
 *     attacker trying to collide with someone else's partner row.
 *
 *   • Without a key (or with a malformed one — we require 16–128 chars
 *     of [A-Za-z0-9_-] so a hostile `X-Idempotency-Key: a` can't mint
 *     predictable ids): suffix = 6 random base36 chars, the original
 *     behaviour.
 *
 * This is best-effort dedupe, not full idempotency: it's keyed on
 * (legal-name slug, key), so editing the legal name between attempts
 * defeats it, and the dedup response is re-derived rather than
 * replayed. TODO(ADR-0015): real idempotency — dedicated key column +
 * unique index on the partners table, stored first-response replay,
 * dedupe independent of payload edits.
 *
 * Length-capped at 64 chars to fit the partner_id column comfortably
 * and survive any future TEXT → VARCHAR migration. (Max actual length
 * today: 2 + 40 + 1 + 16 = 59.)
 */

import { createHash } from 'node:crypto';

/** Sane idempotency-key shape — UUIDs (36 chars, hex + dashes) and the
 *  client fallback format both pass; junk and too-short keys do not. */
const IDEMPOTENCY_KEY_SHAPE = /^[A-Za-z0-9_-]{16,128}$/;

export function mintPartnerId(legalName: string, idempotencyKey?: string | null): string {
  const slug = legalName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  const suffix =
    idempotencyKey && IDEMPOTENCY_KEY_SHAPE.test(idempotencyKey)
      ? createHash('sha256').update(idempotencyKey).digest('hex').slice(0, 16)
      : Math.random().toString(36).slice(2, 8);
  return `p_${slug}_${suffix}`.slice(0, 64);
}
