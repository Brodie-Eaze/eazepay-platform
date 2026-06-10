'use client';
import { useMemo, useSyncExternalStore } from 'react';
import Link from 'next/link';
import { useParams, notFound } from 'next/navigation';
import { PageHeader, PageBody, Button, Money, ArrowRightIcon } from '@eazepay/ui/web';
import { Panel, PanelHeader, PanelBody } from '../../../components/ae-panel';
import {
  marketplaces,
  marketplaceLenders,
  tierLabel,
  tierFico,
  type CreditTier,
} from '../../../lib/marketplace-data';
import { BRANDS, type BrandCode } from '@eazepay/shared-types';
import {
  findMergedLender,
  subscribe,
  snapshot,
  serverSnapshot,
  type StoredLender,
} from '../../../lib/lender-store';

/**
 * /lender-marketplace/[lenderId] — the full admin detail for ONE lender.
 *
 * "Click a lender → see everything about it." Resolves from the MERGED
 * lender list (seed `marketplaceLenders` + anything added via the Add
 * form, stored in lib/lender-store) so a just-added lender has a working
 * detail page immediately. notFound() if the id doesn't resolve.
 *
 * Honest data discipline: real seed/stored fields render as real. Anything
 * derived for display (applications count) is labelled Derived. Integration
 * status is honest — a `pendingIntegration` lender shows "pending
 * credentials" + the adapter file an engineer edits to wire it.
 *
 * Mono house palette only (navy + light blue), tabular-nums, no
 * traffic-light colours, no colored pills/dots.
 */

/** Display order + short label for the tier coverage meter (reused from the
 *  Vertical Lender Setup page). */
const TIER_ORDER: { tier: CreditTier; short: string }[] = [
  { tier: 'prime_plus', short: 'P+' },
  { tier: 'prime', short: 'P' },
  { tier: 'near_prime', short: 'N' },
  { tier: 'sub_prime', short: 'S' },
];

/** Four-cell tier coverage meter — navy where served, hairline where not. */
function TierCoverage({ serves }: { serves: CreditTier[] }) {
  const set = new Set(serves);
  return (
    <div
      className="inline-flex items-center gap-0.5"
      role="img"
      aria-label={`Serves: ${serves.map((t) => tierLabel[t]).join(', ') || 'none'}`}
    >
      {TIER_ORDER.map(({ tier, short }) => {
        const on = set.has(tier);
        return (
          <span
            key={tier}
            title={`${tierLabel[tier]} (${tierFico[tier]}) — ${on ? 'served' : 'not served'}`}
            className={
              'inline-flex h-5 w-7 items-center justify-center rounded text-[10px] font-semibold tabular-nums ' +
              (on ? 'bg-ink text-white' : 'bg-line2 text-soft')
            }
            aria-hidden
          >
            {short}
          </span>
        );
      })}
    </div>
  );
}

const BRAND_LABEL = (code: BrandCode): string => BRANDS[code]?.name ?? code;

/** Deterministic sample applications count — mirrors the Panel's fallback
 *  (max(0, 24 - i*3)) by seed order so the two pages agree. Pending lenders
 *  show 0. Labelled Derived on this page. */
function derivedApplicationsCount(lender: StoredLender, seedIndex: number): number {
  if (lender.pendingIntegration) return 0;
  return Math.max(0, 24 - seedIndex * 3);
}

export default function LenderDetailPage() {
  const params = useParams();
  const lenderId =
    typeof params.lenderId === 'string'
      ? params.lenderId
      : Array.isArray(params.lenderId)
        ? params.lenderId[0]
        : '';

  // Subscribe so an edit elsewhere (or an add that races mount) reflects live.
  useSyncExternalStore(subscribe, snapshot, serverSnapshot);

  const lender = useMemo(
    () => (lenderId ? findMergedLender(lenderId) : null),
    [lenderId],
  );

  if (!lender) {
    notFound();
  }
  const l = lender as StoredLender;

  const marketplace = marketplaces.find((m) => m.id === l.marketplaceId) ?? null;
  const pending = l.pendingIntegration;
  const statusLabel = pending
    ? 'Pending integration'
    : l.globallyEnabled
      ? 'Live · globally enabled'
      : 'Live · globally disabled';

  // Seed-order index for the derived applications count (sample, labelled).
  const seedIndex = findSeedIndex(l.id);
  const applications = derivedApplicationsCount(l, seedIndex);

  const brandsLabel =
    l.brands.length === 0
      ? 'All verticals'
      : l.brands.map(BRAND_LABEL).join(', ');

  const statesLabel =
    l.permittedStates.length === 0 ? 'All states' : l.permittedStates.join(', ');

  const termLabel =
    pending?.minTermMonths != null && pending?.maxTermMonths != null
      ? `${pending.minTermMonths}–${pending.maxTermMonths} months`
      : '—';

  const kickbackLabel =
    l.kickbackBps != null
      ? `${(l.kickbackBps / 100).toFixed(2)}%`
      : '—';

  return (
    <>
      <PageHeader
        breadcrumbs={[
          { label: 'Master' },
          { label: 'Lenders', href: '/lender-marketplace' },
          { label: l.displayName },
        ]}
        title={l.displayName}
        actions={
          <Link href="/lender-marketplace">
            <Button variant="ghost" trailingIcon={<ArrowRightIcon size={14} />}>
              Back to Lender Panel
            </Button>
          </Link>
        }
      />
      <PageBody>
        {/* Honest integration banner — only for pending lenders. */}
        {pending && (
          <div
            className="mb-5 flex items-start gap-2 rounded-lg border border-line bg-paper px-3.5 py-2.5 text-[12px] leading-snug text-muted"
            role="note"
          >
            <span
              className="mt-0.5 size-4 rounded-full bg-ink text-white inline-flex items-center justify-center text-[10px] font-bold shrink-0"
              aria-hidden
            >
              i
            </span>
            <p>
              <span className="font-medium text-ink2">Pending credentials.</span> {pending.note} An
              engineer wires this in <code className="text-ink2">{pending.adapterFilePath}</code>{' '}
              once the API credentials are signed.
            </p>
          </div>
        )}

        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <Section title="Identity">
            <Row label="Display name" value={l.displayName} />
            <Row label="Legal name" value={l.legalName} />
            <Row label="External lender id" value={l.externalLenderId} mono />
            <Row label="Lender id" value={l.id} mono />
            <Row
              label="Marketplace / provider"
              value={marketplace ? `${marketplace.displayName} · ${marketplace.legalName}` : l.marketplaceId}
            />
            <Row label="Synced" value={formatDate(l.syncedAt)} />
            <Row label="Global enable" value={l.globallyEnabled ? 'On' : 'Off'} />
          </Section>

          <Section title="Integration">
            <Row label="Integration type" value="API" />
            <Row
              label="API base URL"
              value={l.apiBaseUrl ? l.apiBaseUrl : '—'}
              mono={!!l.apiBaseUrl}
            />
            <Row label="Webhook path" value={`/v1/webhooks/lenders/${l.id}`} mono derived />
            <Row
              label="Adapter file"
              value={pending ? pending.adapterFilePath : '—'}
              mono={!!pending}
            />
            <Row label="Status" value={statusLabel} />
          </Section>

          <Section title="Products & policies">
            <Row label="Credit tiers served" value={<TierCoverage serves={l.servesTiers} />} />
            <Row
              label="Min credit score"
              value={l.minScore != null ? String(l.minScore) : 'No floor'}
              numeric={l.minScore != null}
            />
            <Row
              label="Loan amount range"
              value={
                <span>
                  <Money cents={l.minAmountCents} noFractions /> –{' '}
                  <Money cents={l.maxAmountCents} noFractions />
                </span>
              }
              numeric
            />
            <Row label="Term range" value={termLabel} derived={!pending} numeric={!!pending} />
            <Row label="Brands / verticals" value={brandsLabel} />
          </Section>

          <Section title="Geography">
            <Row label="Permitted states" value={statesLabel} />
          </Section>

          <Section title="Commercials">
            <Row label="Referral kickback" value={kickbackLabel} numeric={l.kickbackBps != null} />
          </Section>

          <Section title="Activity">
            <Row label="Applications" value={String(applications)} numeric derived />
            <Row label="Status" value={statusLabel} />
          </Section>
        </div>
      </PageBody>
    </>
  );
}

/** Seed-order index for the deterministic applications count. Added lenders
 *  (not in the seed) fall to a high index → low/zero count, which is honest
 *  for a brand-new lender. */
function findSeedIndex(id: string): number {
  const idx = marketplaceLenders.findIndex((m) => m.id === id);
  return idx >= 0 ? idx : marketplaceLenders.length;
}

function formatDate(iso: string): string {
  return new Date(iso).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <Panel>
      <PanelHeader title={title} />
      <PanelBody padded={false}>
        <dl className="divide-y divide-line2">{children}</dl>
      </PanelBody>
    </Panel>
  );
}

/**
 * One label/value row. `derived` tags a field whose value is computed for
 * display (not a stored fact); everything else is the lender's real config.
 */
function Row({
  label,
  value,
  mono = false,
  numeric = false,
  derived = false,
}: {
  label: string;
  value: React.ReactNode;
  mono?: boolean;
  numeric?: boolean;
  derived?: boolean;
}) {
  return (
    <div className="flex items-center justify-between gap-3 px-5 py-2.5">
      <dt className="flex items-center gap-2 text-[12px] text-muted min-w-0">
        <span className="truncate">{label}</span>
        {derived && <DerivedTag />}
      </dt>
      <dd
        className={`shrink-0 text-right text-[13px] font-medium text-ink2 ${
          numeric ? 'numeric' : ''
        } ${mono ? 'font-mono text-[12px]' : ''}`}
      >
        {value}
      </dd>
    </div>
  );
}

/* Derived tag — quiet, A&E palette only. Marks computed-for-display fields
 * so the honesty contract is legible field-by-field. */
function DerivedTag() {
  return (
    <span className="inline-flex items-center rounded px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-[0.08em] bg-line2 text-muted">
      Derived
    </span>
  );
}
