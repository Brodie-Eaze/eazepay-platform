/**
 * ─────────────────────────────────────────────────────────────────────
 * BasisCipherPiiVaultAdapter — real round-trip spec
 * ─────────────────────────────────────────────────────────────────────
 *
 * Guards the P0 merge-blocker: the decision engine's BasisCipherPort was
 * bound to the RAW PiiVaultService, whose `seal(userId, pii)` is a
 * DIFFERENT method than the port's `seal(plaintext, aad)`. At runtime the
 * engine's call landed on the wrong method and every persisted
 * DecisionBasis / DecisionDlq ciphertext was unreadable on replay. The
 * existing engine-persistence spec missed it because it uses the
 * IdentityBasisCipher fixture.
 *
 * This spec exercises the SHIPPED adapter against a REAL PiiVaultService
 * (real AES-256-GCM via sealOpaque/openOpaque) driving the REAL
 * persistDecision write path, then opens the persisted ciphertext and
 * asserts it round-trips to the ORIGINAL basis plaintext — proving the
 * Buffer→string decode and the string→aadContext mapping are correct.
 *
 * KMS double: a faithful in-test KeyManager that genuinely wraps and
 * unwraps real 32-byte DEKs (no AWS dependency). The cipher under test is
 * the real PiiVaultService; only the KEK custody is local.
 */

import { randomBytes, createCipheriv, createDecipheriv } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { PiiVaultService } from '@eazepay/service-user';
import type { DataKeyMaterial, KeyManager } from '@eazepay/service-user';
import {
  aggregateDecision,
  buildDurableBasis,
  deriveIdempotencyKey,
  persistDecision,
  projectAggregated,
  runDecision,
  InMemoryDecisionRepository,
  type CanonicalPrequal,
  type CatalogProductFingerprint,
  type DecideRequest,
  type PersistDecisionDeps,
  type PersistDecisionInput,
} from '@eazepay/service-orchestration';
import { BasisCipherPiiVaultAdapter } from '../src/app/basis-cipher-pii-vault.adapter.js';

/**
 * Faithful KMS double: AES-256-GCM-wraps real DEKs under a process-local
 * KEK, structurally identical to LocalKeyManager. Round-trips real bytes
 * so the PiiVaultService envelope is genuinely encrypted, not encoded.
 */
class RoundTripKeyManager implements KeyManager {
  private readonly kek = randomBytes(32);
  readonly kekId = 'test-kek';

  generateDataKey(): Promise<DataKeyMaterial> {
    const plaintext = randomBytes(32);
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.kek, nonce);
    const enc = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    // [nonce || ciphertext || tag] — single opaque blob.
    return Promise.resolve({
      plaintext,
      ciphertext: Buffer.concat([nonce, enc, tag]),
      kekId: this.kekId,
    });
  }

  decryptDataKey(input: { ciphertext: Buffer; kekId: string }): Promise<Buffer> {
    if (input.kekId !== this.kekId) {
      throw new Error(`KEK mismatch: ${input.kekId}`);
    }
    const nonce = input.ciphertext.subarray(0, 12);
    const tag = input.ciphertext.subarray(input.ciphertext.length - 16);
    const enc = input.ciphertext.subarray(12, input.ciphertext.length - 16);
    const decipher = createDecipheriv('aes-256-gcm', this.kek, nonce);
    decipher.setAuthTag(tag);
    return Promise.resolve(Buffer.concat([decipher.update(enc), decipher.final()]));
  }
}

// ---- Fixtures --------------------------------------------------------------

const prequal: CanonicalPrequal = {
  tier: 'B',
  ficoBand: 720,
  dti: 0.32,
  openTradelines: 6,
  amountCents: 1_000_000,
  annualIncomeCents: 9_600_000,
  state: 'TX',
  brand: 'direct',
};
const request: DecideRequest = { applicationId: 'app_123', ...prequal };

const baseProduct: CatalogProductFingerprint = {
  lenderProductId: 'lp_base',
  lenderId: 'l_base',
  tier: 'B',
  minAmountCents: '50000',
  maxAmountCents: '2000000',
  minTermMonths: 3,
  maxTermMonths: 60,
  permittedStates: ['TX', 'CA'],
  permittedBrands: [],
  enabled: true,
  priority: 10,
};

const offersRun = runDecision(prequal, [
  { ...baseProduct, lenderProductId: 'lp_b1', lenderId: 'l_b1' },
]);
const offersAggregated = aggregateDecision(prequal, offersRun);

const FIXED_NOW = '2026-06-01T00:00:00.000Z';

const offersInput: PersistDecisionInput = {
  request,
  runResult: offersRun,
  aggregated: offersAggregated,
};

/** Reconstruct the exact plaintext the engine sealed, for comparison. */
function expectedBasisPlaintext(): string {
  const projected = projectAggregated(offersAggregated);
  const { plaintext } = buildDurableBasis({
    request,
    runResult: offersRun,
    projected,
    mlaCovered: false,
    decidedAtIso: FIXED_NOW,
  });
  return plaintext;
}

/** The AAD the engine binds the basis under — mirrors persistence.ts `basisAad`. */
function basisAad(): Record<string, string> {
  const { idempotencyKey } = deriveIdempotencyKey(request);
  return { entity: 'decision_basis', applicationId: request.applicationId, idempotencyKey };
}

function harness(): {
  repo: InMemoryDecisionRepository;
  adapter: BasisCipherPiiVaultAdapter;
  deps: PersistDecisionDeps;
} {
  const vault = new PiiVaultService(new RoundTripKeyManager());
  const adapter = new BasisCipherPiiVaultAdapter(vault);
  const repo = new InMemoryDecisionRepository();
  let n = 0;
  const deps: PersistDecisionDeps = {
    repository: repo,
    cipher: adapter,
    now: () => new Date(FIXED_NOW),
    newId: () => `dec_${++n}`,
  };
  return { repo, adapter, deps };
}

describe('BasisCipherPiiVaultAdapter — real DecisionBasis round-trip', () => {
  it('seal → persist → open returns the ORIGINAL basis plaintext', async () => {
    const { repo, adapter, deps } = harness();

    const result = await persistDecision(offersInput, deps);
    expect(result.replayed).toBe(false);

    const basisRow = repo.getBasis(result.decisionId);
    expect(basisRow).toBeDefined();
    const ciphertext = basisRow!.ciphertext;

    // The persisted ciphertext is real envelope encryption, not the plaintext.
    const expected = expectedBasisPlaintext();
    expect(ciphertext).not.toContain('app_123');
    expect(ciphertext).not.toBe(expected);

    // The adapter opens the persisted ciphertext back to the exact plaintext —
    // this is the Buffer→string decode + aad mapping the raw binding broke.
    const opened = await adapter.open(ciphertext, basisAad());
    expect(opened).toBe(expected);
  });

  it('open under the WRONG aad fails closed (GCM auth-tag rejection)', async () => {
    const { repo, adapter, deps } = harness();
    const result = await persistDecision(offersInput, deps);
    const ciphertext = repo.getBasis(result.decisionId)!.ciphertext;

    await expect(
      adapter.open(ciphertext, { ...basisAad(), applicationId: 'app_999' }),
    ).rejects.toThrow();
  });

  it('round-trips a standalone DLQ-style bundle (entity=decision_dlq aad)', async () => {
    const { adapter } = harness();
    // Mirrors safeDeadLetter: a canonical bundle sealed under the dlq aad.
    const bundle = JSON.stringify({ idempotencyKey: 'app_123:abc', failureReason: 'x' });
    const dlqAad = {
      entity: 'decision_dlq',
      applicationId: request.applicationId,
      idempotencyKey: 'app_123:abc',
    };

    const ciphertext = await adapter.seal(bundle, dlqAad);
    expect(ciphertext).not.toBe(bundle);
    expect(await adapter.open(ciphertext, dlqAad)).toBe(bundle);
  });

  it('seal output is key-order independent in the aad (sorted-key envelope)', async () => {
    const { adapter } = harness();
    const aadA = { entity: 'decision_basis', applicationId: 'app_1', idempotencyKey: 'k' };
    const aadB = { idempotencyKey: 'k', applicationId: 'app_1', entity: 'decision_basis' };

    const ct = await adapter.seal('payload', aadA);
    // Opening with the same fields in a different key order still verifies.
    expect(await adapter.open(ct, aadB)).toBe('payload');
  });
});
