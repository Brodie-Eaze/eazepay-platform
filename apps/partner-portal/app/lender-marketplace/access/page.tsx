'use client';
import { useEffect, useMemo, useRef, useState } from 'react';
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
  partnerAccessOverrides as seedOverrides,
  tierLabel,
  type CreditTier,
  type PartnerAccessOverride,
} from '../../../lib/marketplace-data';
import { partners as partnerList, type PartnerSummary } from '../../../lib/master-data';

type AccessStatus = { enabled: boolean; via: 'global' | 'override' | 'marketplace-paused' };

const TierPill = ({ tier }: { tier: CreditTier }) => {
  const tone =
    tier === 'prime_plus' || tier === 'prime'
      ? ('success' as const)
      : tier === 'near_prime'
        ? ('info' as const)
        : tier === 'sub_prime'
          ? ('warning' as const)
          : ('neutral' as const);
  return <StatusPill tone={tone}>{tierLabel[tier]}</StatusPill>;
};

/** Cap on visible combobox matches — everything past this collapses into
 *  a "keep typing" hint so the picker stays the same size at 9 partners
 *  or 10,000. */
const PICKER_LIMIT = 8;

/**
 * Searchable partner picker. Replaces the old fixed rail that listed
 * every partner — that pattern dies at fleet scale, this one doesn't:
 * the dropdown only ever renders the top N matches for the current
 * query plus an "N more" hint. Filters on legal name and brand;
 * arrow keys + Enter to select, Escape to dismiss.
 */
function PartnerCombobox({
  selectedId,
  onSelect,
  overrideCountFor,
}: {
  selectedId: string;
  onSelect: (id: string) => void;
  overrideCountFor: (id: string) => number;
}) {
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const rootRef = useRef<HTMLDivElement>(null);

  const matches = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return partnerList;
    return partnerList.filter(
      (p) => p.legalName.toLowerCase().includes(q) || p.product.toLowerCase().includes(q),
    );
  }, [query]);

  const visible = matches.slice(0, PICKER_LIMIT);
  const hiddenCount = matches.length - visible.length;

  // Click-away closes the listbox (same pattern as the shell's brand switcher).
  useEffect(() => {
    const onClick = (e: MouseEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('click', onClick);
    return () => document.removeEventListener('click', onClick);
  }, []);

  // Keep the active row inside the visible window as the query narrows.
  useEffect(() => {
    setActiveIndex((i) => Math.min(i, Math.max(visible.length - 1, 0)));
  }, [visible.length]);

  const pick = (p: PartnerSummary) => {
    onSelect(p.id);
    setQuery('');
    setOpen(false);
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (!open && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      setOpen(true);
      return;
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActiveIndex((i) => Math.min(i + 1, visible.length - 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveIndex((i) => Math.max(i - 1, 0));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const p = visible[activeIndex];
      if (p) pick(p);
    } else if (e.key === 'Escape') {
      setOpen(false);
    }
  };

  return (
    <div className="relative w-full sm:w-72" ref={rootRef}>
      <label className="flex items-center gap-2 rounded-lg border border-line bg-surface px-2.5 h-9 text-[13px] focus-within:border-border-focus transition-colors">
        <SearchIcon size={13} className="text-soft shrink-0" aria-hidden />
        <span className="sr-only">Switch partner</span>
        <input
          role="combobox"
          aria-expanded={open}
          aria-controls="partner-picker-listbox"
          aria-activedescendant={
            open && visible[activeIndex] ? `partner-opt-${visible[activeIndex].id}` : undefined
          }
          aria-autocomplete="list"
          placeholder="Switch partner — name or brand…"
          className="bg-transparent outline-none w-full placeholder:text-soft text-ink"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setOpen(true);
            setActiveIndex(0);
          }}
          onFocus={() => setOpen(true)}
          onKeyDown={onKeyDown}
        />
      </label>
      {open && (
        <ul
          id="partner-picker-listbox"
          role="listbox"
          aria-label="Partners"
          className="absolute left-0 right-0 top-10 z-20 rounded-lg border border-line bg-surface shadow-lg overflow-hidden"
        >
          {visible.map((p, i) => {
            const overrideCount = overrideCountFor(p.id);
            const isActive = i === activeIndex;
            const isSelected = p.id === selectedId;
            return (
              <li
                key={p.id}
                id={`partner-opt-${p.id}`}
                role="option"
                aria-selected={isSelected}
                // mousedown beats the input's blur so the pick lands
                onMouseDown={(e) => {
                  e.preventDefault();
                  pick(p);
                }}
                onMouseEnter={() => setActiveIndex(i)}
                className={
                  'flex items-center gap-2.5 px-3 py-2 cursor-pointer text-[13px] ' +
                  (isActive ? 'bg-paper' : '')
                }
              >
                <span className="size-7 rounded-full bg-bg-muted text-fg-secondary inline-flex items-center justify-center text-[10px] font-semibold shrink-0">
                  {p.initials}
                </span>
                <span className="flex-1 min-w-0">
                  <span className="block font-medium text-ink truncate">{p.legalName}</span>
                  <span className="block text-[11px] text-muted">
                    {p.product}
                    {overrideCount > 0 &&
                      ` · ${overrideCount} override${overrideCount === 1 ? '' : 's'}`}
                  </span>
                </span>
                {isSelected && <span className="text-[10px] text-soft shrink-0">Current</span>}
              </li>
            );
          })}
          {visible.length === 0 && (
            <li className="px-3 py-2.5 text-[12px] text-muted">No partner matches “{query}”</li>
          )}
          {hiddenCount > 0 && (
            <li
              aria-hidden
              className="px-3 py-2 text-[11px] text-soft border-t border-line2 bg-paper"
            >
              {hiddenCount} more — keep typing
            </li>
          )}
        </ul>
      )}
    </div>
  );
}

export default function AccessMatrixPage() {
  const [selectedPartnerId, setSelectedPartnerId] = useState(partnerList[0]?.id ?? '');
  const [query, setQuery] = useState('');
  const [marketplaceFilter, setMarketplaceFilter] = useState('');
  const [overrides, setOverrides] = useState<PartnerAccessOverride[]>(seedOverrides);

  const partner = partnerList.find((p) => p.id === selectedPartnerId)!;

  /**
   * Map the selected partner's `product` to the lender catalog's brand
   * code. MedPay / TradePay / CoachPay partners only see lenders that
   * serve their vertical (or are brand-agnostic via `brands: []`).
   * Multi-brand / consumer / direct partners see every lender.
   */
  const partnerBrandCode = useMemo(() => {
    const p = partner.product.toLowerCase();
    if (p === 'medpay') return 'medpay' as const;
    if (p === 'tradepay') return 'tradepay' as const;
    if (p === 'coachpay') return 'coachpay' as const;
    return null;
  }, [partner.product]);

  const lenderRows = useMemo(() => {
    let list = marketplaceLenders;
    // 1) Scope the catalog to the selected partner's vertical so picking
    //    a different partner actually changes the table.
    if (partnerBrandCode) {
      list = list.filter((l) => l.brands.length === 0 || l.brands.includes(partnerBrandCode));
    }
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
  }, [marketplaceFilter, query, partnerBrandCode]);

  const accessFor = (lenderId: string): AccessStatus => {
    const lender = marketplaceLenders.find((l) => l.id === lenderId)!;
    const marketplace = marketplaces.find((m) => m.id === lender.marketplaceId)!;
    if (marketplace.status !== 'active') return { enabled: false, via: 'marketplace-paused' };
    const override = overrides.find(
      (o) => o.merchantId === selectedPartnerId && o.marketplaceLenderId === lenderId,
    );
    if (override) return { enabled: override.enabled, via: 'override' };
    return { enabled: lender.globallyEnabled, via: 'global' };
  };

  const setOverride = (lenderId: string, enabled: boolean | null) => {
    setOverrides((prev) => {
      const without = prev.filter(
        (o) => !(o.merchantId === selectedPartnerId && o.marketplaceLenderId === lenderId),
      );
      if (enabled === null) return without; // revert to global default
      return [
        ...without,
        {
          merchantId: selectedPartnerId,
          marketplaceLenderId: lenderId,
          enabled,
          reason: enabled ? 'Force-enabled by master admin' : 'Disabled by master admin',
          changedAt: new Date().toISOString(),
        },
      ];
    });
  };

  const effectiveEnabledForPartner = lenderRows.filter((l) => accessFor(l.id).enabled).length;
  const explicitOverridesForPartner = overrides.filter(
    (o) => o.merchantId === selectedPartnerId,
  ).length;

  const columns: Column<(typeof marketplaceLenders)[number]>[] = [
    {
      key: 'lender',
      header: 'Lender',
      cell: (l) => {
        const mkt = marketplaces.find((m) => m.id === l.marketplaceId)!;
        return (
          <div>
            <div className="font-medium">{l.displayName}</div>
            <div className="text-[12px] text-fg-muted">
              {l.legalName} · {mkt.displayName}
            </div>
          </div>
        );
      },
    },
    {
      key: 'tiers',
      header: 'Tiers',
      cell: (l) => (
        // Single-line tier list. If the lender serves all 4 tiers we
        // collapse to one "All tiers" pill so the row stays tight.
        <div className="flex items-center gap-1 whitespace-nowrap">
          {l.servesTiers.length >= 4 ? (
            <StatusPill tone="neutral">All tiers</StatusPill>
          ) : (
            l.servesTiers.map((t) => <TierPill key={t} tier={t} />)
          )}
        </div>
      ),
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
      key: 'access',
      header: 'Access',
      align: 'right',
      cell: (l) => {
        const status = accessFor(l.id);
        const lender = marketplaceLenders.find((ml) => ml.id === l.id)!;
        const isOverridden = status.via === 'override';
        const isPaused = status.via === 'marketplace-paused';

        if (isPaused) {
          return (
            <div className="flex items-center justify-end gap-2">
              <StatusPill tone="warning">Marketplace paused</StatusPill>
            </div>
          );
        }

        const handleToggle = () => setOverride(l.id, !status.enabled);

        return (
          <div className="flex items-center justify-end gap-2">
            {isOverridden && (
              <button
                type="button"
                onClick={() => setOverride(l.id, null)}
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
                  ? 'Click to disable for this partner'
                  : 'Click to enable for this partner'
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
                onChange={handleToggle}
                className="peer sr-only"
                aria-label={`Toggle ${l.displayName} for this partner`}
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
          { label: 'Access Matrix' },
        ]}
        title="Per-partner access matrix"
        actions={
          <Link href="/lender-marketplace">
            <Button variant="ghost" trailingIcon={<ArrowRightIcon size={14} />}>
              Back to marketplaces
            </Button>
          </Link>
        }
      />
      <PageBody>
        {/* Partner context bar — who the matrix below is scoped to, plus
            the picker. Search-first instead of a rail of every partner:
            the rail capped out at dozens, the picker doesn't. */}
        <Card className="mb-4">
          <CardBody className="flex flex-col sm:flex-row sm:items-center gap-3 px-5 py-3.5">
            <div className="flex items-center gap-3 flex-1 min-w-0">
              <span className="size-9 rounded-full bg-fg text-bg-elevated inline-flex items-center justify-center text-[11px] font-semibold shrink-0">
                {partner.initials}
              </span>
              <div className="min-w-0">
                <div className="flex items-center gap-2 min-w-0">
                  <span className="text-[14px] font-semibold text-ink truncate">
                    {partner.legalName}
                  </span>
                  <StatusPill tone="accent">{partner.product}</StatusPill>
                </div>
                <p className="text-[12px] text-muted mt-0.5">
                  <strong className="text-ink2 font-semibold">{effectiveEnabledForPartner}</strong>{' '}
                  of {lenderRows.length} lenders enabled ·{' '}
                  <strong className="text-ink2 font-semibold">{explicitOverridesForPartner}</strong>{' '}
                  explicit override{explicitOverridesForPartner === 1 ? '' : 's'}
                </p>
              </div>
            </div>
            <PartnerCombobox
              selectedId={selectedPartnerId}
              onSelect={setSelectedPartnerId}
              overrideCountFor={(id) => overrides.filter((o) => o.merchantId === id).length}
            />
          </CardBody>
        </Card>

        <Card>
          <CardHeader
            title="Lender access"
            description={
              <span>
                Showing lenders that serve <strong>{partner.product}</strong>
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
                <Link href={`/control-panel/${partner.id}`}>
                  <Button size="sm" variant="secondary" trailingIcon={<ArrowRightIcon size={12} />}>
                    Open control panel
                  </Button>
                </Link>
              </div>
            }
          />
          <CardBody padded={false}>
            <DataTable columns={columns} rows={lenderRows} rowKey={(l) => l.id} dense />
          </CardBody>
        </Card>
      </PageBody>
    </>
  );
}
