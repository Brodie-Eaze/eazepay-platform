import { describe, expect, it } from 'vitest';
import { mintPartnerId } from './partner-id';

/**
 * Spec coverage for `lib/partner-id.ts`.
 *
 * The load-bearing property is RETRY DEDUPE: the same legal name + the
 * same idempotency key must mint the SAME id, because the submit
 * route's `.onConflictDoNothing({ target: partners.id })` is what
 * turns a wizard retry (after a lost response) into a no-op instead of
 * a second partner row. The guards around it — malformed keys fall
 * back to random, distinct keys stay distinct — keep the deterministic
 * path from becoming either predictable or over-eager.
 */

const KEY = 'c4a760a8-dbcf-4d05-a7e4-cf0fcdcd1234'; // shape of crypto.randomUUID()
const OTHER_KEY = 'ik_lxyzabc_9q8w7e6r5t4y3u2i';   // shape of the client fallback

describe('mintPartnerId', () => {
  it('RETRY DEDUPE: same legal name + same key mints the same id', () => {
    expect(mintPartnerId('Brodie Dental', KEY)).toBe(mintPartnerId('Brodie Dental', KEY));
  });

  it('different keys mint different ids even for the same legal name', () => {
    expect(mintPartnerId('Brodie Dental', KEY)).not.toBe(mintPartnerId('Brodie Dental', OTHER_KEY));
  });

  it('does not embed the key itself — the suffix is a hash, not the key', () => {
    // The key is client-secret-ish: embedding a truncated copy would
    // let an attacker enumerate suffixes. The id must not contain any
    // recognisable slice of it.
    const id = mintPartnerId('Brodie Dental', KEY);
    expect(id).not.toContain(KEY.slice(0, 8));
  });

  it('without a key, successive mints differ (random suffix)', () => {
    expect(mintPartnerId('Brodie Dental')).not.toBe(mintPartnerId('Brodie Dental'));
  });

  it('treats a malformed key as absent — too short, or bad characters', () => {
    // A hostile `X-Idempotency-Key: a` must not mint predictable ids
    // like `p_brodie-dental_<hash of "a">`... twice in a row.
    for (const bad of ['a', 'short', 'has spaces in it!!', 'detail;drop table--']) {
      expect(mintPartnerId('Brodie Dental', bad)).not.toBe(mintPartnerId('Brodie Dental', bad));
    }
  });

  it('treats null/undefined as absent', () => {
    expect(mintPartnerId('Brodie Dental', null)).not.toBe(mintPartnerId('Brodie Dental', null));
    expect(mintPartnerId('Brodie Dental', undefined)).not.toBe(
      mintPartnerId('Brodie Dental', undefined),
    );
  });

  it('slugs the legal name: lowercase, non-alphanumerics collapsed to dashes', () => {
    expect(mintPartnerId("Brodie's  Dental, LLC", KEY)).toMatch(/^p_brodie-s-dental-llc_[0-9a-f]{16}$/);
  });

  it('stays within the 64-char id budget even for absurd legal names', () => {
    const id = mintPartnerId('A'.repeat(500) + ' & Sons Medical Group of Greater Los Angeles', KEY);
    expect(id.length).toBeLessThanOrEqual(64);
    expect(id.startsWith('p_')).toBe(true);
  });
});
