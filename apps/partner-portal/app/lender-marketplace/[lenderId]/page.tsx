'use client';
import { useMemo, useState, useSyncExternalStore } from 'react';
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
import { BRANDS, BRAND_ORDER, type BrandCode } from '@eazepay/shared-types';
import {
  findMergedLender,
  updateLender,
  subscribe,
  snapshot,
  serverSnapshot,
  type LenderPatch,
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
 * EDITABLE: an operator can flip the page into edit mode (header "Edit"
 * button) to change the operator-controllable config — display/legal name,
 * external id, API base URL, brands/tiers served, score floor, amount
 * envelope, permitted states, kickback, global enable. Saves write through
 * `updateLender` (read-time override for seed rows, folded for added ones),
 * so an edit persists across reload and re-renders live via the
 * useSyncExternalStore subscription below. Derived/system fields
 * (applications count, synced date, webhook path, adapter file) are never
 * editable.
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

/** Tiers an operator can toggle in edit mode — mirrors the Add form's set
 *  (no_match is a routing fallback, not a served tier). */
const EDITABLE_TIERS: CreditTier[] = ['prime_plus', 'prime', 'near_prime', 'sub_prime'];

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

/** Editable draft — strings for inputs; dollars (not cents) for amounts so
 *  the input matches the Add form's `Min/Max amount ($)` convention. */
interface Draft {
  displayName: string;
  legalName: string;
  externalLenderId: string;
  marketplaceId: string;
  apiBaseUrl: string;
  brands: BrandCode[];
  servesTiers: CreditTier[];
  minScore: string;
  minAmountDollars: string;
  maxAmountDollars: string;
  permittedStates: string; // comma-separated; blank = all states
  kickbackPct: string; // percent; stored as basis points
  globallyEnabled: boolean;
}

/** Cents → a plain dollar string for the amount inputs (no thousands
 *  separators so it round-trips through parseFloat cleanly). */
function centsToDollarString(cents: number): string {
  if (!Number.isFinite(cents) || cents === 0) return '';
  return (cents / 100).toString();
}

function lenderToDraft(l: StoredLender): Draft {
  return {
    displayName: l.displayName,
    legalName: l.legalName,
    externalLenderId: l.externalLenderId,
    marketplaceId: l.marketplaceId,
    apiBaseUrl: l.apiBaseUrl ?? '',
    brands: [...l.brands],
    servesTiers: l.servesTiers.filter((t): t is CreditTier => EDITABLE_TIERS.includes(t)),
    minScore: l.minScore != null ? String(l.minScore) : '',
    minAmountDollars: centsToDollarString(l.minAmountCents),
    maxAmountDollars: centsToDollarString(l.maxAmountCents),
    permittedStates: l.permittedStates.join(', '),
    kickbackPct: l.kickbackBps != null ? (l.kickbackBps / 100).toString() : '',
    globallyEnabled: l.globallyEnabled,
  };
}

/** Parse a comma-separated list into trimmed, non-empty tokens. */
function csv(raw: string): string[] {
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Validate the draft and build a store patch (dollars → integer cents,
 * percent → integer basis points). Returns either a patch or a first-error
 * message — money stays BigInt-of-cents discipline (Math.round, never a
 * float in the store). Mirrors the Add form's parsing so the two surfaces
 * agree.
 */
function buildPatch(draft: Draft): { patch: LenderPatch } | { error: string } {
  const displayName = draft.displayName.trim();
  if (!displayName) return { error: 'Display name is required.' };

  const minAmountCents = draft.minAmountDollars
    ? Math.round(parseFloat(draft.minAmountDollars) * 100)
    : 0;
  const maxAmountCents = draft.maxAmountDollars
    ? Math.round(parseFloat(draft.maxAmountDollars) * 100)
    : 0;
  if (!Number.isFinite(minAmountCents) || minAmountCents < 0)
    return { error: 'Min amount must be a non-negative number.' };
  if (!Number.isFinite(maxAmountCents) || maxAmountCents < 0)
    return { error: 'Max amount must be a non-negative number.' };
  if (maxAmountCents && minAmountCents && maxAmountCents < minAmountCents)
    return { error: 'Max amount must be greater than or equal to min amount.' };

  let minScore: number | null = null;
  if (draft.minScore.trim()) {
    const parsed = parseInt(draft.minScore, 10);
    if (!Number.isFinite(parsed) || parsed < 300 || parsed > 850)
      return { error: 'Min credit score must be between 300 and 850, or blank for no floor.' };
    minScore = parsed;
  }

  let kickbackBps: number | null = null;
  if (draft.kickbackPct.trim()) {
    const pct = parseFloat(draft.kickbackPct);
    if (!Number.isFinite(pct) || pct < 0)
      return { error: 'Referral kickback must be a non-negative percentage, or blank.' };
    kickbackBps = Math.round(pct * 100);
  }

  const patch: LenderPatch = {
    displayName,
    legalName: draft.legalName.trim() || displayName,
    externalLenderId: draft.externalLenderId.trim(),
    marketplaceId: draft.marketplaceId,
    apiBaseUrl: draft.apiBaseUrl.trim() || null,
    brands: draft.brands,
    servesTiers: draft.servesTiers,
    minScore,
    minAmountCents,
    maxAmountCents,
    permittedStates: csv(draft.permittedStates).map((s) => s.toUpperCase()),
    kickbackBps,
    globallyEnabled: draft.globallyEnabled,
  };
  return { patch };
}

export default function LenderDetailPage() {
  const params = useParams();
  const lenderId =
    typeof params.lenderId === 'string'
      ? params.lenderId
      : Array.isArray(params.lenderId)
        ? params.lenderId[0]
        : '';

  // Subscribe so an edit (here or elsewhere) — or an add that races mount —
  // reflects live. A Save below writes the store, which fires this.
  useSyncExternalStore(subscribe, snapshot, serverSnapshot);

  const lender = useMemo(
    () => (lenderId ? findMergedLender(lenderId) : null),
    [lenderId],
  );

  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [formError, setFormError] = useState<string | null>(null);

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

  const startEdit = () => {
    setDraft(lenderToDraft(l));
    setFormError(null);
    setEditing(true);
  };

  const cancelEdit = () => {
    setEditing(false);
    setDraft(null);
    setFormError(null);
  };

  const saveEdit = () => {
    if (!draft) return;
    const result = buildPatch(draft);
    if ('error' in result) {
      setFormError(result.error);
      return;
    }
    // updateLender persists (read-time override for seed rows, folded into
    // the record for added ones) and fires the store subscription, so the
    // read view below re-renders with the new values — reload-safe.
    updateLender(l.id, result.patch);
    setEditing(false);
    setDraft(null);
    setFormError(null);
  };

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
          editing ? (
            <div className="flex items-center gap-2">
              <Button variant="ghost" onClick={cancelEdit}>
                Cancel
              </Button>
              <Button onClick={saveEdit}>Save</Button>
            </div>
          ) : (
            <div className="flex items-center gap-2">
              <Button variant="secondary" onClick={startEdit}>
                Edit
              </Button>
              <Link href="/lender-marketplace">
                <Button variant="ghost" trailingIcon={<ArrowRightIcon size={14} />}>
                  Back to Lender Panel
                </Button>
              </Link>
            </div>
          )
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

        {editing && formError && (
          <div
            className="mb-5 rounded-lg border border-line bg-paper px-3.5 py-2.5 text-[12px] font-medium text-ink2"
            role="alert"
          >
            {formError}
          </div>
        )}

        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <Section title="Identity">
            {editing && draft ? (
              <>
                <FieldRow label="Display name">
                  <TextInput
                    value={draft.displayName}
                    onChange={(v) => setDraft((d) => (d ? { ...d, displayName: v } : d))}
                  />
                </FieldRow>
                <FieldRow label="Legal name">
                  <TextInput
                    value={draft.legalName}
                    onChange={(v) => setDraft((d) => (d ? { ...d, legalName: v } : d))}
                  />
                </FieldRow>
                <FieldRow label="External lender id">
                  <TextInput
                    mono
                    value={draft.externalLenderId}
                    onChange={(v) => setDraft((d) => (d ? { ...d, externalLenderId: v } : d))}
                  />
                </FieldRow>
                <Row label="Lender id" value={l.id} mono />
                <FieldRow label="Marketplace / provider">
                  <SelectInput
                    value={draft.marketplaceId}
                    onChange={(v) => setDraft((d) => (d ? { ...d, marketplaceId: v } : d))}
                    options={marketplaces.map((m) => ({ value: m.id, label: m.displayName }))}
                  />
                </FieldRow>
                <Row label="Synced" value={formatDate(l.syncedAt)} derived />
                <FieldRow label="Global enable">
                  <ToggleInput
                    checked={draft.globallyEnabled}
                    onChange={(v) => setDraft((d) => (d ? { ...d, globallyEnabled: v } : d))}
                    label={draft.globallyEnabled ? 'On' : 'Off'}
                  />
                </FieldRow>
              </>
            ) : (
              <>
                <Row label="Display name" value={l.displayName} />
                <Row label="Legal name" value={l.legalName} />
                <Row label="External lender id" value={l.externalLenderId} mono />
                <Row label="Lender id" value={l.id} mono />
                <Row
                  label="Marketplace / provider"
                  value={
                    marketplace
                      ? `${marketplace.displayName} · ${marketplace.legalName}`
                      : l.marketplaceId
                  }
                />
                <Row label="Synced" value={formatDate(l.syncedAt)} />
                <Row label="Global enable" value={l.globallyEnabled ? 'On' : 'Off'} />
              </>
            )}
          </Section>

          <Section title="Integration">
            <Row label="Integration type" value="API" />
            {editing && draft ? (
              <FieldRow label="API base URL">
                <TextInput
                  mono
                  type="url"
                  placeholder="https://api.lender.example.com"
                  value={draft.apiBaseUrl}
                  onChange={(v) => setDraft((d) => (d ? { ...d, apiBaseUrl: v } : d))}
                />
              </FieldRow>
            ) : (
              <Row
                label="API base URL"
                value={l.apiBaseUrl ? l.apiBaseUrl : '—'}
                mono={!!l.apiBaseUrl}
              />
            )}
            <Row label="Webhook path" value={`/v1/webhooks/lenders/${l.id}`} mono derived />
            <Row
              label="Adapter file"
              value={pending ? pending.adapterFilePath : '—'}
              mono={!!pending}
            />
            <Row label="Status" value={statusLabel} />
          </Section>

          <Section title="Products & policies">
            {editing && draft ? (
              <>
                <FieldRow label="Credit tiers served">
                  <ChipMultiSelect
                    options={EDITABLE_TIERS.map((t) => ({ value: t, label: tierLabel[t] }))}
                    selected={draft.servesTiers}
                    onToggle={(t) =>
                      setDraft((d) =>
                        d
                          ? {
                              ...d,
                              servesTiers: d.servesTiers.includes(t as CreditTier)
                                ? d.servesTiers.filter((x) => x !== t)
                                : [...d.servesTiers, t as CreditTier],
                            }
                          : d,
                      )
                    }
                  />
                </FieldRow>
                <FieldRow label="Min credit score">
                  <NumberInput
                    placeholder="No floor"
                    value={draft.minScore}
                    onChange={(v) => setDraft((d) => (d ? { ...d, minScore: v } : d))}
                  />
                </FieldRow>
                <FieldRow label="Min amount ($)">
                  <NumberInput
                    value={draft.minAmountDollars}
                    onChange={(v) => setDraft((d) => (d ? { ...d, minAmountDollars: v } : d))}
                  />
                </FieldRow>
                <FieldRow label="Max amount ($)">
                  <NumberInput
                    value={draft.maxAmountDollars}
                    onChange={(v) => setDraft((d) => (d ? { ...d, maxAmountDollars: v } : d))}
                  />
                </FieldRow>
                <Row label="Term range" value={termLabel} derived={!pending} numeric={!!pending} />
                <FieldRow label="Brands / verticals">
                  <ChipMultiSelect
                    options={BRAND_ORDER.map((b) => ({ value: b, label: BRAND_LABEL(b) }))}
                    selected={draft.brands}
                    onToggle={(b) =>
                      setDraft((d) =>
                        d
                          ? {
                              ...d,
                              brands: d.brands.includes(b as BrandCode)
                                ? d.brands.filter((x) => x !== b)
                                : [...d.brands, b as BrandCode],
                            }
                          : d,
                      )
                    }
                  />
                </FieldRow>
              </>
            ) : (
              <>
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
              </>
            )}
          </Section>

          <Section title="Geography">
            {editing && draft ? (
              <FieldRow label="Permitted states">
                <TextInput
                  placeholder="CA, TX, NY — blank = all states"
                  value={draft.permittedStates}
                  onChange={(v) => setDraft((d) => (d ? { ...d, permittedStates: v } : d))}
                />
              </FieldRow>
            ) : (
              <Row label="Permitted states" value={statesLabel} />
            )}
          </Section>

          <Section title="Commercials">
            {editing && draft ? (
              <FieldRow label="Referral kickback (%)">
                <NumberInput
                  step="0.01"
                  placeholder="2.50"
                  value={draft.kickbackPct}
                  onChange={(v) => setDraft((d) => (d ? { ...d, kickbackPct: v } : d))}
                />
              </FieldRow>
            ) : (
              <Row label="Referral kickback" value={kickbackLabel} numeric={l.kickbackBps != null} />
            )}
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

/** Edit-mode row: same label gutter as Row, but the value cell holds an
 *  editable control and is given room to breathe (right-aligned, ~60% width).
 *  Keeps the read-mode layout untouched. */
function FieldRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-3 px-5 py-2">
      <dt className="text-[12px] text-muted min-w-0 shrink-0">
        <span className="truncate">{label}</span>
      </dt>
      <dd className="min-w-0 flex-1 flex justify-end">{children}</dd>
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

/* --- Edit-mode inputs. House palette only (navy + light blue), hairline
 *     rings, tabular-nums for numerics. No colored states. --- */

const INPUT_BASE =
  'w-full max-w-[18rem] rounded-md border border-line bg-paper px-2.5 py-1.5 text-[13px] text-ink2 ' +
  'outline-none focus:border-accent focus:ring-1 focus:ring-accent';

function TextInput({
  value,
  onChange,
  placeholder,
  type = 'text',
  mono = false,
}: {
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
  type?: 'text' | 'url';
  mono?: boolean;
}) {
  return (
    <input
      type={type}
      value={value}
      placeholder={placeholder}
      onChange={(e) => onChange(e.target.value)}
      className={`${INPUT_BASE} ${mono ? 'font-mono text-[12px]' : ''}`}
    />
  );
}

function NumberInput({
  value,
  onChange,
  placeholder,
  step,
}: {
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
  step?: string;
}) {
  return (
    <input
      type="number"
      inputMode="decimal"
      step={step}
      value={value}
      placeholder={placeholder}
      onChange={(e) => onChange(e.target.value)}
      className={`${INPUT_BASE} numeric text-right`}
    />
  );
}

function SelectInput({
  value,
  onChange,
  options,
}: {
  value: string;
  onChange: (v: string) => void;
  options: { value: string; label: string }[];
}) {
  return (
    <select
      value={value}
      onChange={(e) => onChange(e.target.value)}
      className={INPUT_BASE}
    >
      {options.map((o) => (
        <option key={o.value} value={o.value}>
          {o.label}
        </option>
      ))}
    </select>
  );
}

function ToggleInput({
  checked,
  onChange,
  label,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  label: string;
}) {
  return (
    <label className="inline-flex items-center gap-2 text-[13px] font-medium text-ink2">
      <input
        type="checkbox"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
        className="size-4 accent-accent"
      />
      {label}
    </label>
  );
}

/** Multi-select rendered as toggle chips — navy when selected, hairline
 *  when not, mirroring the TierCoverage meter's on/off vocabulary. Used for
 *  both brands and credit tiers (each option a value+label). */
function ChipMultiSelect({
  options,
  selected,
  onToggle,
}: {
  options: { value: string; label: string }[];
  selected: string[];
  onToggle: (value: string) => void;
}) {
  const set = new Set(selected);
  return (
    <div className="flex flex-wrap justify-end gap-1.5">
      {options.map((o) => {
        const on = set.has(o.value);
        return (
          <button
            key={o.value}
            type="button"
            aria-pressed={on}
            onClick={() => onToggle(o.value)}
            className={
              'inline-flex items-center rounded-md px-2.5 py-1 text-[12px] font-medium transition-colors ' +
              (on
                ? 'bg-ink text-white'
                : 'border border-line bg-paper text-muted hover:border-accent')
            }
          >
            {o.label}
          </button>
        );
      })}
    </div>
  );
}
