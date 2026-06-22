import { Injectable, Logger } from '@nestjs/common';
// Value import (NOT `import type`): NestJS reads the constructor param's runtime
// type to resolve the dependency under emitDecoratorMetadata. `import type` would
// erase it and inject undefined. Mirrors BasisCipherPiiVaultAdapter.
// eslint-disable-next-line @typescript-eslint/consistent-type-imports
import { PiiVaultService } from '@eazepay/service-user';
import type { FairLendingDecisionRow, ProxyInputResolver } from '@eazepay/service-orchestration';
// Value import (NOT `import type`): constructor-injected, so Nest needs the
// runtime class for DI metadata — same reason as PiiVaultService above.
// eslint-disable-next-line @typescript-eslint/consistent-type-imports
import { PrismaService } from '../prisma/prisma.service.js';

/**
 * SealedProxyInputResolver (ADR-0043) — the PRODUCTION sealed-path resolver that
 * flips the fair-lending monitor from `state_only` degraded mode to `bisg_full`.
 *
 * ADR-0039 defined the `ProxyInputResolver` seam but left it unbound; this is its
 * apps/api implementation. It is the ONLY component that touches consumer PII for
 * fair-lending, and it honours every PII-first rail:
 *
 * ── Encrypted at rest, decrypted under the same KMS envelope ─────────────────
 * Surname + geocode live ENCRYPTED in `ConsumerProfile` (AES-256-GCM blob), off
 * the PII-free decision spine. This resolver dereferences the PII-FREE join key
 * the monitor hands it (`highsaleSnapshotId`, a FK reference — NOT PII), walks
 * snapshot → application(userId) → ConsumerProfile, and decrypts via the same
 * `PiiVaultService` envelope the decision basis uses. No new plaintext PII column
 * is added; surname comes from `legalName.last` and the geocode from
 * `address.zip` (a ZCTA-compatible fine geocode — far better than state-only).
 *
 * ── Access audited + tenant-scoped ──────────────────────────────────────────
 * The monitor runs as the leader-gated SYSTEM actor (population-wide fair-lending
 * scope is correct — a per-tenant view would HIDE cross-tenant disparate impact,
 * ADR-0039). Each pass emits a PII-FREE audit line counting how many profiles
 * were accessed + decrypted — counts only, never a name, a ZIP, or an id.
 *
 * ── Monitoring-only + discarded ─────────────────────────────────────────────
 * The resolver returns `{ surname, geoKey }` IN MEMORY to the monitor, which
 * imputes a class, buckets the AIR, and DISCARDS it. Nothing is persisted back —
 * the imputed class never reaches the spine, never becomes a feature. This is
 * exactly the ADR-0039 shape; the resolver merely makes `bisg_full` real.
 *
 * ── Abstain, never default ──────────────────────────────────────────────────
 * A row with no snapshot reference, no resolvable profile, or a decrypt miss
 * resolves to `{ surname: null, geoKey: null }`. The monitor then falls back to
 * the row's state for that subject (state-only) or abstains — it NEVER invents a
 * class. A single decrypt failure never fails the pass (the resolver returns
 * one entry per row, in order, with nulls for the misses).
 */
@Injectable()
export class SealedProxyInputResolver implements ProxyInputResolver {
  private readonly logger = new Logger(SealedProxyInputResolver.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly vault: PiiVaultService,
  ) {}

  async resolve(
    rows: readonly FairLendingDecisionRow[],
  ): Promise<ReadonlyArray<{ surname?: string | null; geoKey?: string | null }>> {
    let accessed = 0;
    let decrypted = 0;

    const out = await Promise.all(
      rows.map(async (row) => {
        const snapshotId = row.highsaleSnapshotId;
        if (!snapshotId) return EMPTY;
        accessed += 1;
        try {
          const resolved = await this.resolveOne(snapshotId);
          if (resolved) decrypted += 1;
          return resolved ?? EMPTY;
        } catch {
          // A single decrypt/lookup failure abstains for this row only — the
          // monitor degrades it to state-only. NEVER throw (would fail the pass).
          return EMPTY;
        }
      }),
    );

    // PII-FREE audit of the access — counts only, never a name/ZIP/id (the
    // platform's agent-governance rail: every PII access is logged).
    this.logger.log(
      {
        control: 'FL-PII-ACCESS',
        actor: 'system:fair-lending-monitor',
        snapshotsReferenced: accessed,
        profilesDecrypted: decrypted,
      },
      'fair-lending sealed-path resolver: consumer PII accessed for BISG imputation (monitoring-only)',
    );

    return out;
  }

  /**
   * Walk the PII-free reference to the encrypted profile and decrypt the two
   * BISG inputs. snapshot → application(userId) → ConsumerProfile → open().
   * Returns null at any miss so the caller abstains for the row.
   */
  private async resolveOne(
    snapshotId: string,
  ): Promise<{ surname: string | null; geoKey: string | null } | null> {
    const snapshot = await this.prisma.highsaleSnapshot.findUnique({
      where: { id: snapshotId },
      select: { application: { select: { userId: true } } },
    });
    const userId = snapshot?.application?.userId;
    if (!userId) return null;

    const profile = await this.prisma.consumerProfile.findUnique({
      where: { userId },
      select: {
        piiCiphertext: true,
        piiNonce: true,
        dataKeyCiphertext: true,
        kekId: true,
        piiSchemaVersion: true,
      },
    });
    if (!profile) return null;

    const pii = await this.vault.open(userId as never, {
      ciphertext: profile.piiCiphertext,
      nonce: profile.piiNonce,
      dataKeyCiphertext: profile.dataKeyCiphertext,
      kekId: profile.kekId,
      schemaVersion: profile.piiSchemaVersion,
    });

    // Surname = legalName.last; geocode = address.zip (ZCTA-compatible). Both are
    // consumed in memory by the monitor and never persisted.
    const surname = pii.legalName?.last ?? null;
    const geoKey = pii.address?.zip ?? null;
    return { surname, geoKey };
  }
}

/** The abstain result — no surname, no geo. Shared so the array stays cheap. */
const EMPTY: { surname: null; geoKey: null } = { surname: null, geoKey: null };
