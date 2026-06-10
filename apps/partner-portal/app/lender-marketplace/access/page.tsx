'use client';
import { useMemo, useState, useSyncExternalStore } from 'react';
import Link from 'next/link';
import {
  PageHeader,
  PageBody,
  Card,
  CardHeader,
  CardBody,
  Button,
  StatusPill,
  Input,
  Select,
  DataTable,
  Money,
  type Column,
  SearchIcon,
  ArrowRightIcon,
} from '@eazepay/ui/web';
import {
  marketplaces,
  marketplaceLenders,
  tierLabel,
  tierFico,
  type CreditTier,
} from '../../../lib/marketplace-data';
import { BRANDS, BRAND_ORDER, type BrandCode } from '@eazepay/shared-types';
import {
  overrideFor,
  setEnabled,
  subscribe,
  snapshot,
  serverSnapshot,
} from '../../../lib/vertical-lender-store';

/**
 * VERTICAL LENDER SETUP  (repurposed from the old "Partner Access" matrix).
 *
 * Brodie's walkthrough question on the old page: "if it's per-ACCOUNT lender
 * control, that's redundant — that's done in the Control Panel per account."
 * He's right. So this page is flipped to the axis that ISN'T redundant:
 *
 *     VERTICAL  →  which lenders serve this whole vertical (the master switch)
 *     CONTROL PANEL  →  per-account override within what the vertical allows
 *
 * Pick a vertical (TradePay / MedPay / CoachPay / Direct) and you see every
 * lender that serves it, its tier coverage, its envelope, and a single
 * availability toggle that is the vertical-level default. Turning a lender
 * off here removes it for EVERY merchant in that vertical; the per-account
 * toggle in the Control Panel only narrows further within this allow-list.
 *
 * The old page's green/blue/amber tier "pills" (which also broke the mono
 * house palette) are replaced with a TIER COVERAGE METER — four fixed cells
 * P+ / P / N / S, navy where the lender serves that band, hairline where it
 * doesn't. Dense, honest, same width on every row.
 *
 * Toggles persist via lib/vertical-lender-store (localStorage, reload-safe)
 * until the `vertical_lender_config` service is wired — labeled as such.
 */

/** Display order + short label for the coverage meter. */
const TIER_ORDER: { tier: CreditTier; short: string }[] = [
  { tier: 'prime_plus', short: 'P+' },
  { tier: 'prime', short: 'P' },
  { tier: 'near_prime', short: 'N' },
  { tier: 'sub_prime', short: 'S' },
];

/** Four-cell tier coverage meter — the replacement for the old colour pills.
 *  Navy cell = lender serves that band; hairline cell = it doesn't. */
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
              'inline-flex h-5 w-6 items-center justify-center rounded text-[10px] font-semibold tabular-nums transition-colors ' +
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

export default function VerticalLenderSetupPage() {
  const [brand, setBrand] = useState<BrandCode>('medpay');
  const [query, setQuery] = useState('');
  const [marketplaceFilter, setMarketplaceFilter] = useState('');

  // Subscribe to the vertical-lender store so toggles re-render live and
  // survive reload. snapshot identity is stable until a write changes it.
  useSyncExternalStore(subscribe, snapshot, serverSnapshot);

  const spec = BRANDS[brand];

  /** Lenders serving the selected vertical. A lender serves a vertical if it
   *  lists that brand OR is brand-agnostic (brands: []). */
  const lenderRows = useMemo(() => {
    let list = marketplaceLenders.filter(
      (l) => l.brands.length === 0 || l.brands.includes(brand),
    );
    if (marketplaceFilter) list = list.filter((l) => l.marketplaceId === marketplaceFilter);
    if (query) {
      const q = query.toLowerCase();
      list = list.filter(
        (l) =>
          l.displayName.toLowerCase().includes(q) ||
          l.legalName.toLowerCase().includes(q) ||
          l.externalLenderId.toLowerCase().includes(q),
      );
    }
    return list;
  }, [brand, marketplaceFilter, query]);

  /** Effective availability for a lender in this vertical: a marketplace that
   *  isn't active forces off; otherwise the vertical override wins over the
   *  lender's global default. */
  const availabilityFor = (
    lenderId: string,
  ): { enabled: boolean; via: 'default' | 'override' | 'marketplace-paused' } => {
    const lender = marketplaceLenders.find((l) => l.id === lenderId)!;
    const marketplace = marketplaces.find((m) => m.id === lender.marketplaceId)!;
    if (marketplace.status !== 'active') return { enabled: false, via: 'marketplace-paused' };
    const ov = overrideFor(brand, lenderId);
    if (ov !== null) return { enabled: ov, via: 'override' };
    return { enabled: lender.globallyEnabled, via: 'default' };
  };

  const enabledCount = lenderRows.filter((l) => availabilityFor(l.id).enabled).length;
  const overrideCount = lenderRows.filter(
    (l) => availabilityFor(l.id).via === 'override',
  ).length;

  const columns: Column<(typeof marketplaceLenders)[number]>[] = [
    {
      key: 'lender',
      header: 'Lender',
      cell: (l) => {
        const mkt = marketplaces.find((m) => m.id === l.marketplaceId)!;
        const agnostic = l.brands.length === 0;
        return (
          <div>
            <div className="font-medium text-ink">{l.displayName}</div>
            <div className="text-[12px] text-fg-muted">
              {l.legalName} · {mkt.displayName}
              {agnostic && ' · all verticals'}
            </div>
          </div>
        );
      },
    },
    {
      key: 'tiers',
      header: 'Tier coverage',
      cell: (l) => <TierCoverage serves={l.servesTiers} />,
    },
    {
      key: 'envelope',
      header: 'Envelope',
      align: 'right',
      cell: (l) => (
        <span className="text-[12px] tabular-nums text-fg-muted">
          <Money cents={l.minAmountCents} compact noFractions /> –{' '}
          <Money cents={l.maxAmountCents} compact noFractions />
        </span>
      ),
    },
    {
      key: 'availability',
      header: `Available to ${spec.name}`,
      align: 'right',
      cell: (l) => {
        const status = availabilityFor(l.id);
        const lender = marketplaceLenders.find((ml) => ml.id === l.id)!;

        if (status.via === 'marketplace-paused') {
          return (
            <div className="flex items-center justify-end">
              <StatusPill tone="warning">Marketplace paused</StatusPill>
            </div>
          );
        }

        const isOverridden = status.via === 'override';
        return (
          <div className="flex items-center justify-end gap-2">
            {isOverridden && (
              <button
                type="button"
                onClick={() => setEnabled(brand, l.id, null)}
                className="text-[10px] text-fg-muted hover:text-fg underline-offset-2 hover:underline transition"
                title={`Reset to global default (${lender.globallyEnabled ? 'enabled' : 'disabled'})`}
              >
                reset
              </button>
            )}
            <label
              className="relative inline-flex items-center gap-2 cursor-pointer"
              title={
                status.enabled
                  ? `Disable for the entire ${spec.name} vertical`
                  : `Enable for the entire ${spec.name} vertical`
              }
            >
              <span
                className={`text-[11px] tabular-nums font-medium ${
                  status.enabled ? 'text-fg' : 'text-fg-muted'
                }`}
                aria-hidden
              >
                {status.enabled ? 'On' : 'Off'}
              </span>
              <input
                type="checkbox"
                checked={status.enabled}
                onChange={() => setEnabled(brand, l.id, !status.enabled)}
                className="peer sr-only"
                aria-label={`Toggle ${l.displayName} for the ${spec.name} vertical`}
              />
              {/* Navy fill on, hairline grey off — A&E mono palette, no
                  traffic-light colours. */}
              <span
                className="relative h-5 w-9 rounded-full bg-line2 ring-1 ring-line transition-colors duration-200 peer-checked:bg-ink peer-checked:ring-ink/40 peer-focus-visible:ring-2 peer-focus-visible:ring-border-focus"
                aria-hidden
              >
                <span
                  className={`absolute top-0.5 left-0.5 h-4 w-4 rounded-full bg-white shadow-sm transition-transform duration-200 ${
                    status.enabled ? 'translate-x-4' : ''
                  }`}
                />
              </span>
            </label>
          </div>
        );
      },
    },
  ];

  return (
    <>
      <PageHeader
        breadcrumbs={[
          { label: 'Master' },
          { label: 'Lender Marketplace', href: '/lender-marketplace' },
          { label: 'Vertical Lender Setup' },
        ]}
        title="Vertical lender setup"
        actions={
          <Link href="/lender-marketplace">
            <Button variant="ghost" trailingIcon={<ArrowRightIcon size={14} />}>
              Back to marketplaces
            </Button>
          </Link>
        }
      />
      <PageBody>
        {/* Vertical selector — the axis this page is scoped to. Replaces the
            old per-partner picker (that control lives in the Control Panel). */}
        <div
          role="tablist"
          aria-label="Vertical"
          className="mb-4 inline-flex flex-wrap items-center gap-1 rounded-lg border border-line bg-surface p-1"
        >
          {BRAND_ORDER.map((code) => {
            const b = BRANDS[code];
            const active = code === brand;
            return (
              <button
                key={code}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setBrand(code)}
                className={
                  'inline-flex items-center gap-2 rounded-md px-3 h-8 text-[13px] font-medium transition-colors ' +
                  (active ? 'bg-ink text-white' : 'text-muted hover:bg-paper hover:text-ink')
                }
              >
                <span
                  className="inline-block size-2 rounded-full"
                  style={{ background: active ? '#FFFFFF' : b.accentHex }}
                  aria-hidden
                />
                {b.name}
              </button>
            );
          })}
        </div>

        {/* Context bar — what the table below is scoped to + the count math. */}
        <Card className="mb-4">
          <CardBody className="flex flex-col sm:flex-row sm:items-center gap-3 px-5 py-3.5">
            <span
              className="size-9 rounded-lg inline-flex items-center justify-center text-[12px] font-bold text-white shrink-0"
              style={{ background: spec.accentHex }}
              aria-hidden
            >
              {spec.name.slice(0, 2)}
            </span>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2 min-w-0">
                <span className="text-[14px] font-semibold text-ink truncate">{spec.name}</span>
                <StatusPill tone="accent">vertical</StatusPill>
              </div>
              <p className="text-[12px] text-muted mt-0.5">
                <strong className="text-ink2 font-semibold">{enabledCount}</strong> of{' '}
                {lenderRows.length} lenders available to {spec.name} ·{' '}
                <strong className="text-ink2 font-semibold">{overrideCount}</strong> explicit
                override{overrideCount === 1 ? '' : 's'}
              </p>
            </div>
            <Link href="/control-panel" className="shrink-0">
              <Button size="sm" variant="secondary" trailingIcon={<ArrowRightIcon size={12} />}>
                Per-account control
              </Button>
            </Link>
          </CardBody>
        </Card>

        <Card>
          <CardHeader
            title="Lenders serving this vertical"
            description={
              <span>
                The <strong>vertical-level</strong> allow-list. Per-merchant overrides happen in
                the Control Panel — those can only narrow within what's enabled here.
              </span>
            }
            action={
              <div className="flex items-center gap-2">
                <Input
                  placeholder="Search lender…"
                  leadingIcon={<SearchIcon size={14} />}
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                />
                <Select
                  label=""
                  value={marketplaceFilter}
                  onChange={(e: React.ChangeEvent<HTMLSelectElement>) =>
                    setMarketplaceFilter(e.target.value)
                  }
                  options={[
                    { value: '', label: 'All marketplaces' },
                    ...marketplaces.map((m) => ({ value: m.id, label: m.displayName })),
                  ]}
                />
              </div>
            }
          />
          <CardBody padded={false}>
            <DataTable columns={columns} rows={lenderRows} rowKey={(l) => l.id} dense />
          </CardBody>
        </Card>

        <p className="mt-3 text-[11px] text-soft">
          Vertical availability is saved locally and survives reload. It becomes the
          decision-engine's outer gate when the <code className="text-muted">vertical_lender_config</code>{' '}
          service is wired — until then, changes here are a configuration preview, not yet
          enforced on live routing.
        </p>
      </PageBody>
    </>
  );
}
