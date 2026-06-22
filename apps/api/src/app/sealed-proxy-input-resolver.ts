import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
// Value import (NOT `import type`): NestJS reads the constructor param's runtime
// type to resolve the dependency under emitDecoratorMetadata. `import type` would
// erase it and inject undefined. Mirrors BasisCipherPiiVaultAdapter.
// eslint-disable-next-line @typescript-eslint/consistent-type-imports
import { PiiVaultService } from '@eazepay/service-user';
import { DECISION_METRICS_PORT, NOOP_DECISION_METRICS } from '@eazepay/service-orchestration';
import type {
  DecisionMetricsPort,
  FairLendingDecisionRow,
  ProxyInputResolver,
  ZipZctaCrosswalk,
} from '@eazepay/service-orchestration';
// Value import (NOT `import type`): constructor-injected, so Nest needs the
// runtime class for DI metadata — same reason as PiiVaultService above.
// eslint-disable-next-line @typescript-eslint/consistent-type-imports
import { PrismaService } from '../prisma/prisma.service.js';

/** DI token for the optional ZIP→ZCTA crosswalk (apps/api-local, ADR-0043). */
export const ZIP_ZCTA_CROSSWALK_TOKEN = Symbol.for('eazepay.api.zipZctaCrosswalk');

/**
 * Geo-match-rate alert threshold (ADR-0043). When fewer than this fraction of
 * resolved ZIPs map to a Census ZCTA, BISG has silently lost its geographic prior
 * for the rest and degraded toward surname-only — so we raise a `geo_match_rate`
 * alert. 0.90 mirrors the spirit of the capture-coverage 0.99 floor (the crosswalk
 * is inherently lossy — PO-box / point / military ZIPs have no ZCTA — so a lower
 * floor is correct, but a drop below 90% means the geo signal is materially gone).
 */
const GEO_MATCH_RATE_ALERT_THRESHOLD = 0.9;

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
 * is added; surname comes from `legalName.last`.
 *
 * ── ZIP → ZCTA crosswalk (ADR-0043) ──────────────────────────────────────────
 * The geocode comes from `address.zip` — a USPS 5-digit ZIP. But the Census
 * demographic reference (`geoPrior`) is keyed by ZCTA, NOT by ZIP: a USPS ZIP is
 * a delivery-route id, a ZCTA is the Census's areal approximation of it, and they
 * are different key spaces (PO-box / point / military ZIPs have no ZCTA at all).
 * Handing a raw ZIP to `geoPrior(zip)` MISSES for a large fraction of ZIPs and
 * returns null, which made BISG silently drop the geographic prior and degrade
 * `bisg_full` toward surname-only — biasing the disparate-impact verdict (the
 * exact silent degradation ADR-0039/0043 forbid). This resolver now maps the ZIP
 * to its ZCTA through an injected `ZipZctaCrosswalk` BEFORE handing the geo key to
 * the monitor, so the key matches the reference. When NO crosswalk is bound it
 * falls back to passing the raw ZIP (legacy behaviour) but says so on the audit
 * line — never silently. It also emits a geo-match-rate gauge + a `geo_match_rate`
 * alert (mirroring the capture-coverage metric) so a low ZCTA hit-rate is VISIBLE.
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
  private readonly metrics: DecisionMetricsPort;

  constructor(
    private readonly prisma: PrismaService,
    private readonly vault: PiiVaultService,
    // @Optional() — when the public-domain ZIP→ZCTA crosswalk is not provisioned
    // the resolver still runs, but it CANNOT map ZIP→ZCTA and says so on the audit
    // line (never silently). Bound by the apps/api composition root (ADR-0043).
    @Optional()
    @Inject(ZIP_ZCTA_CROSSWALK_TOKEN)
    private readonly crosswalk: ZipZctaCrosswalk | null = null,
    // @Optional() — no observability pipeline (tests, World B) → no-op gauge.
    @Optional()
    @Inject(DECISION_METRICS_PORT)
    metrics: DecisionMetricsPort | null = null,
  ) {
    this.metrics = metrics ?? NOOP_DECISION_METRICS;
  }

  async resolve(
    rows: readonly FairLendingDecisionRow[],
  ): Promise<ReadonlyArray<{ surname?: string | null; geoKey?: string | null }>> {
    let accessed = 0;
    let decrypted = 0;
    // Geo-match accounting (ADR-0043): of the profiles that carried a ZIP, how
    // many mapped to a Census ZCTA. A low ratio means BISG lost its geographic
    // prior for the rest — surfaced as a gauge + alert below, never silent.
    let geoAttempted = 0;
    let geoMatched = 0;

    const out = await Promise.all(
      rows.map(async (row) => {
        const snapshotId = row.highsaleSnapshotId;
        if (!snapshotId) return EMPTY;
        accessed += 1;
        try {
          const resolved = await this.resolveOne(snapshotId);
          if (resolved) {
            decrypted += 1;
            if (resolved.hadZip) geoAttempted += 1;
            if (resolved.geoMatched) geoMatched += 1;
          }
          return resolved ? { surname: resolved.surname, geoKey: resolved.geoKey } : EMPTY;
        } catch {
          // A single decrypt/lookup failure abstains for this row only — the
          // monitor degrades it to state-only. NEVER throw (would fail the pass).
          return EMPTY;
        }
      }),
    );

    // ── Geo-match-rate gauge + alert (ADR-0043) ──────────────────────────────
    // matched / attempted over the ZIPs we saw this pass. Emit the gauge always
    // (so a steady-state rate is observable) and alert when it drops below the
    // threshold — a low ZCTA hit-rate means the geographic prior silently dropped
    // out and `bisg_full` degraded toward surname-only. The crosswalk is lossy by
    // design (PO-box / point / military ZIPs have no ZCTA), so we never alert on a
    // zero-ZIP pass; we alert only when ZIPs were present but mostly did not map.
    if (geoAttempted > 0) {
      const geoMatchRate = geoMatched / geoAttempted;
      // Best-effort gauge emit; the adapter swallows its own errors by contract,
      // and the method is optional so a pre-ADR-0043 adapter simply lacks it.
      this.metrics.recordGeoMatchRate?.(round4(geoMatchRate));
      if (!this.crosswalk) {
        // No crosswalk bound → every ZIP is handed raw to geoPrior, which is keyed
        // by ZCTA. This is the legacy mismatch ADR-0043 fixes; make it LOUD.
        this.logger.error(
          {
            alert: true,
            sev: 'warning',
            signal: 'geo_match_rate',
            control: 'FL-GEO-MATCH',
            crosswalkBound: false,
            geoAttempted,
            geoMatched: 0,
          },
          'fair-lending sealed-path resolver: NO ZIP→ZCTA crosswalk bound — BISG geo key is a raw ZIP that will miss the ZCTA-keyed reference; provision ZIP_ZCTA_CROSSWALK_PATH (ADR-0043)',
        );
      } else if (geoMatchRate < GEO_MATCH_RATE_ALERT_THRESHOLD) {
        this.logger.error(
          {
            alert: true,
            sev: 'warning',
            signal: 'geo_match_rate',
            control: 'FL-GEO-MATCH',
            crosswalkBound: true,
            geoMatchRate: round4(geoMatchRate),
            threshold: GEO_MATCH_RATE_ALERT_THRESHOLD,
            geoAttempted,
            geoMatched,
          },
          'fair-lending sealed-path resolver: ZIP→ZCTA match rate below threshold — BISG geographic prior is materially incomplete, bisg_full is degrading toward surname-only (ADR-0043)',
        );
      }
    }

    // PII-FREE audit of the access — counts only, never a name/ZIP/id (the
    // platform's agent-governance rail: every PII access is logged).
    this.logger.log(
      {
        control: 'FL-PII-ACCESS',
        actor: 'system:fair-lending-monitor',
        snapshotsReferenced: accessed,
        profilesDecrypted: decrypted,
        geoAttempted,
        geoMatched,
        crosswalkBound: this.crosswalk !== null,
      },
      'fair-lending sealed-path resolver: consumer PII accessed for BISG imputation (monitoring-only)',
    );

    return out;
  }

  /**
   * Walk the PII-free reference to the encrypted profile and decrypt the two
   * BISG inputs. snapshot → application(userId) → ConsumerProfile → open().
   * Returns null at any miss so the caller abstains for the row.
   *
   * `hadZip` is true when the profile carried a usable ZIP (the geo-match-rate
   * denominator); `geoMatched` is true when that ZIP mapped to a ZCTA through the
   * crosswalk (the numerator). Both are PII-FREE booleans, never the ZIP itself.
   */
  private async resolveOne(snapshotId: string): Promise<{
    surname: string | null;
    geoKey: string | null;
    hadZip: boolean;
    geoMatched: boolean;
  } | null> {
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

    // Surname = legalName.last (consumed in memory by the monitor, never persisted).
    const surname = pii.legalName?.last ?? null;

    // Geocode = address.zip — a USPS 5-digit ZIP. Map it to its Census ZCTA so the
    // key matches the ZCTA-keyed demographic reference (`geoPrior`). Without the
    // mapping a raw ZIP would miss the reference and silently drop the geo prior.
    const rawZip = pii.address?.zip ?? null;
    const hadZip = rawZip !== null && rawZip.trim() !== '';
    let geoKey: string | null = null;
    let geoMatched = false;
    if (hadZip) {
      if (this.crosswalk) {
        // Crosswalk bound: a hit yields the ZCTA the reference is keyed by; a miss
        // (PO-box / point / military ZIP with no ZCTA) yields null → geo prior
        // legitimately abstains for this subject and counts against the match rate.
        const zcta = this.crosswalk.zctaForZip(rawZip as string);
        geoKey = zcta;
        geoMatched = zcta !== null;
      } else {
        // No crosswalk bound: legacy behaviour — pass the raw ZIP. It will almost
        // always miss the ZCTA-keyed reference, so we count it as NOT matched and
        // the resolve()-level alert fires (crosswalkBound:false). Never silent.
        geoKey = rawZip;
        geoMatched = false;
      }
    }
    return { surname, geoKey, hadZip, geoMatched };
  }
}

/** Round to 4 dp for a stable, low-noise gauge/log value (mirrors the monitor). */
function round4(n: number): number {
  return Math.round(n * 1e4) / 1e4;
}

/** The abstain result — no surname, no geo. Shared so the array stays cheap. */
const EMPTY: { surname: null; geoKey: null } = { surname: null, geoKey: null };
