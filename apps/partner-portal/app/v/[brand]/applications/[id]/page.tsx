'use client';
/**
 * Sales-team deal-detail page for one consumer financing application.
 *
 * Reachable via row-click from `/v/[brand]/applications`. This is the
 * MERCHANT's view (e.g. a dental practice's front desk) — NOT the EazePay
 * master operator view. It answers three questions for a sales rep:
 *   1. Who is the customer?            → header
 *   2. Where are they in the flow?     → live consumer tracker + progress bar
 *   3. What offers came back?          → live offers (accordion)
 *
 * Operator/compliance chrome (event stream, masked PII, risk/fraud,
 * documents, audit chain, disbursement, system footer) has been removed
 * from this surface — those belong to the master side.
 *
 * Data sources:
 *   • Consumer progress (tracker + progress bar) reads the LIVE status
 *     endpoint (`/api/v/<brand>/applications/<id>/status`); falls back to
 *     an honest "Connecting…" state until it resolves.
 *   • Live offers are seeded (US Bank, then Covered Care) with economics
 *     derived DETERMINISTICALLY from amount + FICO — the same banded
 *     APR/term/monthly the control-panel drill-in uses — and labelled
 *     "Representative" until the live lender API returns real offers.
 *     TODO(Spine B): replace the seeded offers with the offers table
 *     (offers.apr_bps / term_months / monthly_payment_cents) keyed on the
 *     canonical applications.id once the lender webhook feeds this route;
 *     the "Representative" tag comes off with no layout change.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { notFound, useParams } from 'next/navigation';
import {
  PageHeader,
  PageBody,
  Card,
  CardHeader,
  CardBody,
  Button,
  Money,
  Apr,
  CheckIcon,
  ChevronDownIcon,
} from '@eazepay/ui/web';

/* ─── Live-status shapes — mirror the BFF status route response. ─── */
type LiveStatus =
  | 'invite_sent'
  | 'form_started'
  | 'consent_captured'
  | 'soft_pull_initiated'
  | 'soft_pull_returned'
  | 'orchestration_running'
  | 'offers_available'
  | 'offer_accepted'
  | 'contract_signed'
  | 'funded';

const LIVE_STATUS_ORDER: LiveStatus[] = [
  'invite_sent',
  'form_started',
  'consent_captured',
  'soft_pull_initiated',
  'soft_pull_returned',
  'orchestration_running',
  'offers_available',
  'offer_accepted',
  'contract_signed',
  'funded',
];

const LIVE_STATUS_LABEL: Record<LiveStatus, string> = {
  invite_sent: 'Invite sent',
  form_started: 'Form started',
  consent_captured: 'Consent captured',
  soft_pull_initiated: 'Soft pull initiated',
  soft_pull_returned: 'Soft pull returned',
  orchestration_running: 'Orchestration running',
  offers_available: 'Offers available',
  offer_accepted: 'Offer accepted',
  contract_signed: 'Contract signed',
  funded: 'Funded',
};

interface LiveTimelineEntry {
  ts: string;
  event: LiveStatus | string;
  detail: string;
}

interface LiveOffer {
  lenderId: string;
  lenderName: string;
  decision: 'approved' | 'declined' | 'pending';
  apr?: number;
  termMonths?: number;
  amount?: number;
}

interface LiveStatusBody {
  applicationId: string;
  status: LiveStatus;
  statusLabel: string;
  progressPct: number;
  timeline: LiveTimelineEntry[];
  offers: LiveOffer[];
  consumerContact: { firstName: string; lastInitial: string };
  lastUpdatedAt: string;
  source?: 'db' | 'synthetic';
}
import { BRANDS, BRAND_ORDER, type BrandCode } from '@eazepay/shared-types';
import { applications, type ApplicationRow } from '../../../../../lib/master-data';
import {
  readSubmittedAppsForPartner,
  readCurrentPartnerIdFromDemoCookie,
  DEMO_PARTNER_BY_BRAND,
  toLegacyRow,
} from '../../../../../lib/submitted-applications';
import { findPartner } from '../../../../../lib/master-data';
import { useApplicationRealtime } from '../../../../../lib/use-application-realtime';

const slugToBrand = (slug: string): BrandCode | null =>
  BRAND_ORDER.find((c) => BRANDS[c].slug === slug) ?? null;

const productLabel: Record<ApplicationRow['product'], string> = {
  'med-pay': 'Medical procedure',
  'trade-pay': 'Home improvement',
  'coach-pay': 'Coaching program',
};

const initialsOf = (name: string): string =>
  name
    .split(/\s+/)
    .map((p) => p[0])
    .filter(Boolean)
    .slice(0, 2)
    .join('')
    .toUpperCase();

// ─────────────────────────────────────────────────────────────────────────────
// Representative offer economics.
//
// Derived DETERMINISTICALLY from amount + FICO — same banded APR/term and
// amortized monthly the control-panel application drill-in uses, so the two
// surfaces agree. Tagged "Representative" until the live lender API feeds real
// offers (offers.apr_bps / term_months / monthly_payment_cents).
// ─────────────────────────────────────────────────────────────────────────────

/** Amortized monthly payment in integer cents — standard annuity formula,
 * APR in bps. Deterministic; no rounding drift beyond the final cent. */
function monthlyPaymentCents(principalCents: number, aprBps: number, termMonths: number): number {
  const monthlyRate = aprBps / 10_000 / 12;
  if (monthlyRate === 0) return Math.round(principalCents / termMonths);
  const factor = Math.pow(1 + monthlyRate, termMonths);
  return Math.round((principalCents * monthlyRate * factor) / (factor - 1));
}

interface SeedOffer {
  lenderId: string;
  lenderName: string;
  loanCents: number;
  aprBps: number;
  termMonths: number;
  monthlyCents: number;
  feeCents: number;
}

/** Risk-priced APR: better FICO → lower rate. Banded, integer bps — same
 * bands as deriveApplicationDetail in the control panel. The per-lender
 * delta keeps US Bank a touch sharper than Covered Care without inventing a
 * separate pricing model. */
function deriveOffer(app: ApplicationRow, lenderId: string, lenderName: string): SeedOffer {
  const baseBps = app.fico >= 740 ? 1199 : app.fico >= 700 ? 1599 : app.fico >= 660 ? 1999 : 2499;
  const aprBps = lenderId === 'us-bank' ? baseBps : baseBps + 200;
  const termMonths = app.amountCents >= 30_000_00 ? 60 : app.amountCents >= 15_000_00 ? 48 : 36;
  // No origination fee on the bank line; Covered Care carries a flat program fee.
  const feeCents = lenderId === 'us-bank' ? 0 : 9900;
  return {
    lenderId,
    lenderName,
    loanCents: app.amountCents,
    aprBps,
    termMonths,
    monthlyCents: monthlyPaymentCents(app.amountCents, aprBps, termMonths),
    feeCents,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Brand lockups.
//
// HOUSE SVG RENDITIONS of the lender marks — crisp inline SVG in the official
// brand colors, drawn with the page's own type (`currentColor` inherits Inter;
// no external font). They are NOT the licensed logo files: drop the official
// "US Bank · Avvance" and "Covered Care" asset SVGs into `public/` and swap the
// <img> in here later — the ~h-5 (20px) lockup footprint keeps the row stable.
// The brand accent hex (Avvance green, Covered Care orange) live ONLY inside
// these marks; the rest of the page stays on the house navy/light-blue palette.
// ─────────────────────────────────────────────────────────────────────────────

const US_BANK_NAVY = '#0A2240';
const US_BANK_RED = '#E03A3E';
const AVVANCE_BLUE = '#2D5BE3';
const AVVANCE_GREEN = '#3AB54A';
const COVERED_NAVY = '#1B2A66';
const COVERED_ORANGE = '#E8722B';

/** "U.S. Bank ▸ Avvance" horizontal lockup, ~20px tall. */
function UsBankAvvanceMark() {
  return (
    <span
      aria-label="U.S. Bank Avvance"
      role="img"
      className="inline-flex shrink-0 items-center gap-2"
    >
      {/* small red shield accent */}
      <svg width="14" height="18" viewBox="0 0 14 18" aria-hidden className="block">
        <path d="M7 0 0 2.4V9c0 4.2 2.9 6.9 7 9 4.1-2.1 7-4.8 7-9V2.4L7 0Z" fill={US_BANK_RED} />
        <path d="M7 2 2 3.7V9c0 3.2 2.1 5.4 5 7 2.9-1.6 5-3.8 5-7V3.7L7 2Z" fill="#fff" opacity={0.18} />
      </svg>
      <span
        className="text-[13px] font-bold leading-none tracking-tight"
        style={{ color: US_BANK_NAVY }}
      >
        U.S.&nbsp;Bank
      </span>
      <span aria-hidden className="h-3.5 w-px bg-border" />
      <span className="text-[13px] font-bold leading-none tracking-tight">
        <span style={{ color: AVVANCE_BLUE }}>A</span>
        {/* signature green double-v accent */}
        <span style={{ color: AVVANCE_GREEN }}>vv</span>
        <span style={{ color: AVVANCE_BLUE }}>ance</span>
      </span>
    </span>
  );
}

/** "covered ▮ CARE" horizontal lockup, ~20px tall. */
function CoveredCareMark() {
  return (
    <span aria-label="Covered Care" role="img" className="inline-flex shrink-0 items-center gap-1.5">
      <span className="inline-flex items-center gap-1 leading-none">
        <span className="text-[13px] font-semibold tracking-tight" style={{ color: COVERED_NAVY }}>
          covered
        </span>
        {/* small orange bar accent */}
        <span
          aria-hidden
          className="h-3 w-[3px] rounded-full"
          style={{ backgroundColor: COVERED_ORANGE }}
        />
      </span>
      <span
        className="inline-flex items-center rounded px-1.5 py-0.5 text-[10px] font-bold uppercase leading-none tracking-wide text-white"
        style={{ backgroundColor: COVERED_ORANGE }}
      >
        Care
      </span>
    </span>
  );
}

function BrandMark({ lenderId }: { lenderId: string }) {
  return lenderId === 'us-bank' ? <UsBankAvvanceMark /> : <CoveredCareMark />;
}

// ─────────────────────────────────────────────────────────────────────────────
// Page
// ─────────────────────────────────────────────────────────────────────────────

export default function DealDetailPage() {
  const { brand: brandSlug, id } = useParams<{ brand: string; id: string }>();

  // Lookup hydrates from two sources, in order:
  //   1. master-data seed (historical apps; partner-scoped)
  //   2. local-storage submitted apps minted via the brand wizard
  const submittedApp = useMemo<ApplicationRow | null>(() => {
    if (typeof window === 'undefined') return null;
    try {
      const cookiePartner = readCurrentPartnerIdFromDemoCookie();
      const fallback =
        brandSlug === 'medpay' || brandSlug === 'tradepay' || brandSlug === 'coachpay'
          ? DEMO_PARTNER_BY_BRAND[brandSlug]
          : null;
      const partnerId = cookiePartner ?? fallback;
      if (!partnerId) return null;
      const legalName = findPartner(partnerId)?.legalName ?? partnerId;
      const matching = readSubmittedAppsForPartner(partnerId).find((a) => a.id === id);
      return matching ? toLegacyRow(matching, legalName) : null;
    } catch {
      return null;
    }
  }, [brandSlug, id]);

  const brand = slugToBrand(brandSlug);
  if (!brand) notFound();
  const spec = BRANDS[brand];

  const seedApp = applications.find((a) => a.id === id);
  const app = seedApp ?? submittedApp;
  if (!app) notFound();

  /* ─── Live-tracking poll ─────────────────────────────────────────
   * Fetch `/api/v/<brand>/applications/<id>/status` every 5s so the rep
   * sees the consumer advance through the apply flow in real time.
   * Polling stops on funded (terminal) or after a 30-minute safety cap. */
  const [live, setLive] = useState<LiveStatusBody | null>(null);
  const [liveError, setLiveError] = useState(false);
  const [pollPaused, setPollPaused] = useState(false);
  const pollStartedAtRef = useRef<number>(Date.now());
  const errorLoggedRef = useRef(false);

  const fetchLive = useCallback(async () => {
    try {
      const res = await fetch(
        `/api/v/${brandSlug}/applications/${encodeURIComponent(app.id)}/status`,
        { credentials: 'include' },
      );
      if (!res.ok) {
        if (!errorLoggedRef.current) {
          errorLoggedRef.current = true;
          console.warn(`[live-status] non-2xx for ${app.id}: ${res.status}`);
        }
        setLiveError(true);
        return;
      }
      const body = (await res.json()) as LiveStatusBody;
      setLive(body);
      setLiveError(false);
    } catch (err) {
      if (!errorLoggedRef.current) {
        errorLoggedRef.current = true;
        console.warn('[live-status] fetch failed', err);
      }
      setLiveError(true);
    }
  }, [app.id, brandSlug]);

  useEffect(() => {
    pollStartedAtRef.current = Date.now();
    void fetchLive();
    const interval = window.setInterval(() => {
      const elapsed = Date.now() - pollStartedAtRef.current;
      const reachedCap = elapsed > 30 * 60 * 1000;
      const reachedTerminal = live?.status === 'funded';
      if (reachedCap || reachedTerminal) {
        setPollPaused(true);
        window.clearInterval(interval);
        return;
      }
      void fetchLive();
    }, 5_000);
    return () => window.clearInterval(interval);
  }, [fetchLive, live?.status]);

  /* Realtime: when a lender webhook lands and we publish to Pusher,
   * refetch immediately so the tracker flips in <1s instead of waiting
   * for the next poll. Falls back to poll-only when Pusher env is unset. */
  useApplicationRealtime(app.id, () => {
    void fetchLive();
  });

  // ─── Live offers (seeded → animated) ───
  // The section animates spinner → US Bank → US Bank + Covered Care so a rep
  // watches offers land. US Bank appears first.
  const seededOffers = useMemo<SeedOffer[]>(
    () => [
      deriveOffer(app, 'us-bank', 'US Bank'),
      deriveOffer(app, 'covered-care', 'Covered Care'),
    ],
    [app],
  );

  // Reveal offers one at a time. Funded/approved apps reveal both instantly
  // (the work is done); live apps stagger so the arrival is visible.
  const offersSettled = app.status === 'funded' || app.status === 'approved';
  const [revealCount, setRevealCount] = useState(offersSettled ? seededOffers.length : 0);
  useEffect(() => {
    if (offersSettled) {
      setRevealCount(seededOffers.length);
      return;
    }
    setRevealCount(0);
    const timers = seededOffers.map((_, i) =>
      window.setTimeout(() => setRevealCount((c) => Math.max(c, i + 1)), 1400 * (i + 1)),
    );
    return () => timers.forEach((t) => window.clearTimeout(t));
  }, [seededOffers, offersSettled]);

  const revealedOffers = seededOffers.slice(0, revealCount);
  const offersPending = revealCount < seededOffers.length;

  const [openOfferId, setOpenOfferId] = useState<string | null>(null);

  return (
    <>
      <PageHeader
        breadcrumbs={[
          { label: spec.name, href: `/v/${spec.slug}` },
          { label: 'Applications', href: `/v/${spec.slug}/applications` },
          { label: app.customer },
        ]}
        title={
          <span className="flex items-center gap-3">
            <span className="size-9 rounded-full bg-bg-muted text-fg-secondary inline-flex items-center justify-center text-[12px] font-semibold ring-1 ring-border">
              {initialsOf(app.customer)}
            </span>
            <span>{app.customer}</span>
          </span>
        }
        description={
          <>
            Requested <Money cents={app.amountCents} noFractions />
            <span className="mx-1.5 text-fg-muted">·</span>
            FICO {app.fico}
            <span className="mx-1.5 text-fg-muted">·</span>
            {productLabel[app.product]}
          </>
        }
        meta={<span className="text-[13px] font-medium text-fg">{app.partner}</span>}
      />
      <PageBody>
        {/* ─── A. Live offers — accordion rows; spinner until they land.
            Sits ABOVE the tracker: the offer that came back is the headline a
            rep cares about; the flow steps are supporting context below. ─── */}
        <Card className="mb-4">
          <CardHeader
            title="Live offers"
            action={
              <span className="inline-flex items-center rounded bg-bg-muted px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-fg-muted ring-1 ring-inset ring-border">
                Representative
              </span>
            }
          />
          <CardBody className="space-y-2">
            {revealedOffers.map((offer, idx) => {
              const isOpen = openOfferId === offer.lenderId;
              const panelId = `offer-panel-${offer.lenderId}`;
              // US Bank is seeded first and priced a touch sharper, so index 0
              // is the best rate — a quiet affordance, no loud "winner" pill.
              const isBestRate = idx === 0 && revealedOffers.length > 1;
              return (
                <div
                  key={offer.lenderId}
                  className={
                    'group rounded-md border bg-bg-elevated overflow-hidden transition-all duration-200 ' +
                    'hover:-translate-y-px hover:shadow-sm hover:ring-1 hover:ring-info/30 ' +
                    'motion-safe:animate-fade-in ' +
                    (isBestRate ? 'border-info/40 border-l-2 border-l-info' : 'border-border')
                  }
                >
                  <button
                    type="button"
                    aria-expanded={isOpen}
                    aria-controls={panelId}
                    onClick={() => setOpenOfferId((cur) => (cur === offer.lenderId ? null : offer.lenderId))}
                    className="w-full flex items-center gap-3 px-3 py-2.5 text-left hover:bg-bg-muted/40 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-info/40"
                  >
                    {/* Brand lockup carries the lender name — keep it as the
                        visual anchor; the line below is APR/term/monthly. */}
                    <BrandMark lenderId={offer.lenderId} />
                    <span className="min-w-0 flex-1">
                      <span className="block text-[12px] text-fg-muted tabular-nums">
                        <Apr bps={offer.aprBps} /> APR · {offer.termMonths} mo ·{' '}
                        <Money cents={offer.monthlyCents} />
                        /mo
                      </span>
                    </span>
                    {isBestRate && (
                      <span className="hidden sm:inline-flex items-center rounded bg-info-bg px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-info ring-1 ring-inset ring-info/30">
                        Best rate
                      </span>
                    )}
                    <ChevronDownIcon
                      size={16}
                      className={
                        'shrink-0 text-fg-muted transition-transform duration-200 ' +
                        (isOpen ? 'rotate-180' : '')
                      }
                    />
                  </button>
                  {isOpen && (
                    <div
                      id={panelId}
                      className="border-t border-border px-3 py-3 motion-safe:animate-fade-in"
                    >
                      <dl className="grid grid-cols-2 gap-x-6 gap-y-2 text-[13px]">
                        <OfferRow label="Lender" value={offer.lenderName} />
                        <OfferRow label="Loan amount" value={<Money cents={offer.loanCents} />} />
                        <OfferRow label="APR" value={<Apr bps={offer.aprBps} />} />
                        <OfferRow label="Term" value={`${offer.termMonths} months`} />
                        <OfferRow
                          label="Monthly payment"
                          value={<Money cents={offer.monthlyCents} />}
                        />
                        <OfferRow
                          label="Fee"
                          value={offer.feeCents > 0 ? <Money cents={offer.feeCents} /> : 'None'}
                        />
                      </dl>
                    </div>
                  )}
                </div>
              );
            })}

            {offersPending && (
              <div className="flex items-center gap-3 px-3 py-5 text-[13px] text-fg-muted">
                <Spinner />
                <span className="motion-safe:animate-pulse">
                  Offers will appear here as lenders respond.
                </span>
              </div>
            )}
          </CardBody>
        </Card>

        {/* ─── B. Live consumer tracker — the rep watches this advance ─── */}
        <Card>
          <CardHeader
            title={
              <span className="flex items-center gap-2">
                Live consumer tracker
                <span className="size-1.5 rounded-full bg-info animate-pulse" aria-hidden />
                <span className="text-[11px] font-normal text-fg-muted">
                  {pollPaused ? 'paused' : 'polling every 5s'}
                </span>
              </span>
            }
            action={
              <Button
                size="sm"
                variant="secondary"
                onClick={() => {
                  setLiveError(false);
                  errorLoggedRef.current = false;
                  void fetchLive();
                }}
              >
                Refresh
              </Button>
            }
          />
          <CardBody>
            {/* Progress bar — Apply · Soft pull · … through the flow.
                Inter (page default), tabular-nums, subtle navy/blue accents
                on done/active steps. */}
            <div className="mb-4">
              <div className="flex items-center justify-between text-[11px] text-fg-muted mb-2 tabular-nums">
                <span>{live ? `${live.progressPct}%` : '—'} complete</span>
                <span className="font-mono">
                  {live
                    ? `step ${LIVE_STATUS_ORDER.indexOf(live.status) + 1} of ${LIVE_STATUS_ORDER.length}`
                    : ''}
                </span>
              </div>
              <div className="h-1.5 rounded-full bg-bg-muted overflow-hidden">
                <span
                  className="block h-full rounded-full bg-gradient-to-r from-accent to-info transition-all duration-500"
                  style={{ width: `${live?.progressPct ?? 0}%` }}
                />
              </div>
            </div>

            {liveError && (
              <div className="mb-3 rounded-md border border-border bg-bg-muted/40 px-3 py-2 text-[12px] text-fg-secondary">
                Live updates paused. Click Refresh to retry.
              </div>
            )}

            {/* Vertical stepper — tracks the consumer through the apply flow.
                Offers are owned entirely by the Live offers section below. */}
            <div>
              <div className="text-[10px] font-semibold uppercase tracking-wider text-fg-muted mb-2">
                Flow
              </div>
              <ol className="space-y-2">
                {LIVE_STATUS_ORDER.map((stage, idx) => {
                  const currentIdx = live ? LIVE_STATUS_ORDER.indexOf(live.status) : -1;
                  const isDone = currentIdx >= 0 && idx < currentIdx;
                  const isActive = currentIdx === idx;
                  const isPending = currentIdx >= 0 && idx > currentIdx;
                  const entry = live?.timeline.find((t) => t.event === stage);
                  return (
                    <li key={stage} className="flex items-start gap-3">
                      <span className="shrink-0 mt-0.5">
                        {isDone ? (
                          <span className="inline-flex size-5 rounded-full bg-info-bg ring-1 ring-inset ring-info/30 items-center justify-center text-info">
                            <CheckIcon size={11} />
                          </span>
                        ) : isActive ? (
                          <span className="relative inline-flex size-5 items-center justify-center">
                            <span
                              className="absolute inset-0 rounded-full bg-info/20 animate-pulse"
                              aria-hidden
                            />
                            <span
                              className="relative inline-flex size-2.5 rounded-full bg-info ring-2 ring-info/30"
                              aria-hidden
                            />
                          </span>
                        ) : (
                          <span
                            className="inline-flex size-5 rounded-full bg-bg-elevated ring-1 ring-inset ring-border"
                            aria-hidden
                          />
                        )}
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <span
                            className={
                              'text-[13px] font-medium ' + (isPending ? 'text-fg-muted' : 'text-fg')
                            }
                          >
                            {LIVE_STATUS_LABEL[stage]}
                          </span>
                          {entry && (
                            <span className="font-mono text-[10px] text-fg-muted tabular-nums">
                              {new Date(entry.ts).toLocaleTimeString()}
                            </span>
                          )}
                        </div>
                        {entry?.detail && (
                          <p className="text-[11px] text-fg-muted truncate">{entry.detail}</p>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ol>
            </div>
          </CardBody>
        </Card>
      </PageBody>
    </>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Small subcomponents
// ─────────────────────────────────────────────────────────────────────────────

function OfferRow({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-4">
      <dt className="text-[10px] font-semibold uppercase tracking-wider text-fg-muted">{label}</dt>
      <dd className="text-fg tabular-nums">{value}</dd>
    </div>
  );
}

function Spinner() {
  return (
    <span
      className="inline-block size-4 shrink-0 rounded-full border-2 border-border border-t-info animate-spin"
      role="status"
      aria-label="Waiting for lender offers"
    />
  );
}
