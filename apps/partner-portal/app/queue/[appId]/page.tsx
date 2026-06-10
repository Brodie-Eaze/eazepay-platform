'use client';
import { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import {
  PageBody,
  Money,
  ArrowRightIcon,
  RouteIcon,
  DocIcon,
  SendIcon,
  AlertIcon,
  CheckIcon,
  ClockIcon,
} from '@eazepay/ui/web';
import { Panel, PanelHeader, PanelBody } from '../../../components/ae-panel';
import { ageLabel } from '../../../lib/age';
import { findPartner } from '../../../lib/master-data';
import type { SubmittedAppBrand } from '../../../lib/submitted-applications';

/**
 * /queue/[appId] — the lifecycle case view. THE demo moment: click one
 * application and see it as ONE connected story (THE-EDGE / BLUEPRINT:
 * "consumer → merchant → lender decision → settlement → audit as one
 * connected story" — the single most valuable thing to build for the
 * 'how it all connects' narrative).
 *
 * Two real reads, both operator-gated, both honest-empty when the DB or
 * operator session aren't present — nothing here is synthesized:
 *   1. GET /api/admin/applications/<id>/events
 *        → the hero facts (masked applicant, amount, vertical, status,
 *          age) + the append-only AUDIT chain (application_events).
 *   2. GET /api/v/<brand>/applications/<id>/status
 *        → the lifecycle timeline + each lender's response (offers).
 *      Brand comes from read #1, so we resolve it before this fetch.
 *
 * State + motion, not decorative bubbles: the lifecycle is a connected
 * vertical timeline (Consumer → Merchant → Decision → Funding → Audit),
 * each section reading real rows or showing an honest "nothing yet"
 * line. The current state is the navy hero number + age, not a pill that
 * merely names a step.
 */

type AppStatus = 'submitted' | 'in_review' | 'approved' | 'funded' | 'declined';

const BRAND_LABEL: Record<SubmittedAppBrand, string> = {
  medpay: 'MedPay',
  tradepay: 'TradePay',
  coachpay: 'CoachPay',
};

const STATUS_LABEL: Record<AppStatus, string> = {
  submitted: 'Submitted',
  in_review: 'In review',
  approved: 'Approved',
  funded: 'Funded',
  declined: 'Declined',
};

/* ── Shapes mirrored from the two endpoints (only fields we render). ── */

interface EventsApplication {
  id: string;
  brand: SubmittedAppBrand;
  partnerId: string;
  consumer: string;
  amountCents: number;
  tier: string | null;
  selectedLender: string | null;
  status: AppStatus;
  createdAt: string;
}

interface AuditEvent {
  id: string;
  type: string;
  fromStatus: AppStatus | null;
  toStatus: AppStatus | null;
  actor: string;
  payload: unknown;
  createdAt: string;
}

interface EventsResponse {
  application: EventsApplication;
  items: AuditEvent[];
  nextCursor: string | null;
}

interface LiveOffer {
  lenderId: string;
  lenderName: string;
  decision: 'approved' | 'declined' | 'pending';
  apr?: number;
  termMonths?: number;
  amount?: number;
}

interface LiveTimelineEntry {
  ts: string;
  event: string;
  detail: string;
}

interface StatusResponse {
  applicationId: string;
  status: string;
  statusLabel: string;
  progressPct: number;
  timeline: LiveTimelineEntry[];
  offers: LiveOffer[];
  consumerContact: { firstName: string; lastInitial: string };
  lastUpdatedAt: string;
  source?: 'db' | 'synthetic';
}

type LoadState = 'loading' | 'ready' | 'unavailable' | 'notfound';

const EVENT_LABEL: Record<string, string> = {
  created: 'Application created',
  status_changed: 'Status changed',
  lender_quoted: 'Lender returned a quote',
  offer_accepted: 'Consumer accepted an offer',
  lender_funded: 'Funds disbursed',
  note_added: 'Note added',
};

export default function CaseViewPage() {
  const { appId } = useParams<{ appId: string }>();

  const [app, setApp] = useState<EventsApplication | null>(null);
  const [audit, setAudit] = useState<AuditEvent[]>([]);
  const [status, setStatus] = useState<StatusResponse | null>(null);
  const [state, setState] = useState<LoadState>('loading');
  const [toast, setToast] = useState<string | null>(null);

  const [now, setNow] = useState<number>(() => Date.now());
  useEffect(() => {
    const i = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(i);
  }, []);

  function flash(msg: string) {
    setToast(msg);
    window.setTimeout(() => setToast(null), 3500);
  }

  /* Load order: events endpoint first (hero facts + audit + the brand we
   * need), then the brand-scoped status endpoint for the lifecycle +
   * offers. Honest states throughout — 404 when the row doesn't exist,
   * 'unavailable' when the DB / operator session aren't present. */
  const load = useCallback(async () => {
    setState('loading');
    let evRes: Response;
    try {
      evRes = await fetch(`/api/admin/applications/${encodeURIComponent(appId)}/events`, {
        credentials: 'include',
        cache: 'no-store',
      });
    } catch {
      setState('unavailable');
      return;
    }
    if (evRes.status === 404) {
      setState('notfound');
      return;
    }
    if (!evRes.ok) {
      // 503 db_unavailable / 403 forbidden / 400 → honest no-data.
      setState('unavailable');
      return;
    }
    const ev = (await evRes.json()) as EventsResponse;
    setApp(ev.application);
    setAudit(ev.items);

    // Lifecycle + offers from the brand-scoped status BFF.
    try {
      const stRes = await fetch(
        `/api/v/${ev.application.brand}/applications/${encodeURIComponent(appId)}/status`,
        { credentials: 'include', cache: 'no-store' },
      );
      if (stRes.ok) {
        setStatus((await stRes.json()) as StatusResponse);
      } else {
        setStatus(null);
      }
    } catch {
      setStatus(null);
    }
    setState('ready');
  }, [appId]);

  useEffect(() => {
    void load();
  }, [load]);

  /* Real lender responses are the offers the status BFF resolved from DB
   * rows. We only treat them as real when source === 'db'; a synthetic
   * status response (seeded demo, no DB row) is shown as "no lender
   * responses yet" rather than fabricated decisions on the case view. */
  const realOffers = status?.source === 'db' ? status.offers : [];
  const approvedOffers = realOffers.filter((o) => o.decision === 'approved');

  /* Audit payloads can carry a human note; surface it when present. */
  const noteText = (e: AuditEvent): string | null => {
    if (e.payload && typeof e.payload === 'object' && 'note' in e.payload) {
      const n = (e.payload as { note?: unknown }).note;
      return typeof n === 'string' ? n : null;
    }
    return null;
  };

  const merchant = useMemo(() => {
    if (!app) return null;
    return findPartner(app.partnerId) ?? null;
  }, [app]);

  /* ── Loading / honest-empty top-level states ── */
  if (state === 'loading') {
    return (
      <PageBody>
        <CaseShellHeader appId={appId} />
        <div className="mt-5 text-[13px] text-muted" role="status">
          Loading case…
        </div>
      </PageBody>
    );
  }
  if (state === 'notfound') {
    return (
      <PageBody>
        <CaseShellHeader appId={appId} />
        <Panel className="mt-5">
          <PanelBody>
            <p className="text-[13px] text-muted">
              No application found for this id. It may have been removed, or the id is wrong.{' '}
              <Link
                href="/queue"
                className="text-blue-500 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-border-focus rounded"
              >
                Back to the queue
              </Link>
              .
            </p>
          </PanelBody>
        </Panel>
      </PageBody>
    );
  }
  if (state === 'unavailable' || !app) {
    return (
      <PageBody>
        <CaseShellHeader appId={appId} />
        <Panel className="mt-5">
          <PanelBody>
            <div className="flex items-center gap-2 text-[13px] text-muted" role="status">
              <ClockIcon size={14} className="text-soft" aria-hidden />
              No live data — connect the application database and sign in as an operator to open this
              case. Nothing is fabricated here.
            </div>
          </PanelBody>
        </Panel>
      </PageBody>
    );
  }

  const heroEyebrow = ['Application', BRAND_LABEL[app.brand], STATUS_LABEL[app.status]]
    .join(' · ')
    .toUpperCase();

  return (
    <>
      <div className="px-4 sm:px-7 pt-5">
        {/* Breadcrumbs */}
        <nav
          aria-label="Breadcrumb"
          className="flex items-center gap-1.5 text-[10px] uppercase tracking-[0.1em] text-muted font-semibold mb-3 flex-wrap"
        >
          <span>Master</span>
          <span className="text-soft" aria-hidden>
            /
          </span>
          <Link
            href="/queue"
            className="hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-border-focus rounded-sm"
          >
            Queue
          </Link>
          <span className="text-soft" aria-hidden>
            /
          </span>
          <span aria-current="page">{app.consumer}</span>
        </nav>

        {/* Navy hero band — the A&E mission-control signature. Amount is
            the hero number; age + state are the live signal. */}
        <section className="relative overflow-hidden rounded-xl border border-ink2 bg-gradient-to-br from-[#0B1220] via-[#111d34] to-[#0F172A] p-4 text-white lg:p-5">
          <div
            aria-hidden
            className="pointer-events-none absolute inset-0 opacity-[0.06]"
            style={{
              backgroundImage:
                'linear-gradient(rgba(255,255,255,0.4) 1px, transparent 1px), linear-gradient(90deg, rgba(255,255,255,0.4) 1px, transparent 1px)',
              backgroundSize: '32px 32px',
            }}
          />
          <div
            aria-hidden
            className="pointer-events-none absolute -right-24 -top-24 h-[300px] w-[300px] rounded-full opacity-25"
            style={{
              background:
                'radial-gradient(circle, rgba(96,165,250,0.7) 0%, rgba(96,165,250,0) 70%)',
            }}
          />
          <div className="relative">
            <div className="flex items-start justify-between gap-4 flex-wrap">
              <div className="min-w-0">
                <p className="text-[10px] font-semibold uppercase tracking-[0.16em] text-white/45">
                  {heroEyebrow}
                </p>
                <p className="mt-1.5 flex items-center gap-2.5 flex-wrap">
                  <span className="text-[15px] font-semibold tracking-tight">{app.consumer}</span>
                  <span className="inline-flex items-center px-2 py-0.5 rounded-md text-[11px] font-medium tracking-tight bg-white/10 text-white">
                    {STATUS_LABEL[app.status]}
                  </span>
                </p>
                <p className="numeric mt-2 text-[30px] font-bold leading-none tracking-tight">
                  <Money cents={app.amountCents} noFractions />
                </p>
                <p className="mt-1.5 text-[11px] text-white/40">
                  requested · {BRAND_LABEL[app.brand]} · via{' '}
                  {merchant?.legalName ?? app.partnerId} · submitted {ageLabel(app.createdAt, now)}{' '}
                  ago · case {app.id}
                </p>
              </div>
              {/* Action affordances — honest labels. Re-route / request
                  docs / adverse-action are stubs-with-toast until the
                  decisioning service is live; Add note is the same until
                  the write path lands. None fake a success. */}
              <div className="shrink-0 flex items-center gap-2 flex-wrap justify-end">
                <button
                  type="button"
                  className={HERO_BTN}
                  title="Available when the decisioning service is live"
                  onClick={() => flash('Re-route is available when decisioning is live.')}
                >
                  <RouteIcon size={12} aria-hidden /> Re-route
                </button>
                <button
                  type="button"
                  className={HERO_BTN}
                  title="Available when the documents service is live"
                  onClick={() => flash('Document requests arrive with the documents service.')}
                >
                  <DocIcon size={12} aria-hidden /> Request docs
                </button>
                <button
                  type="button"
                  className={HERO_BTN}
                  title="Available when the adverse-action register is live"
                  onClick={() => flash('Adverse-action is wired with the FCRA register.')}
                >
                  <AlertIcon size={12} aria-hidden /> Adverse action
                </button>
                <button
                  type="button"
                  className={HERO_BTN}
                  title="Available when the case-note write path is live"
                  onClick={() => flash('Notes persist once the case-note write path lands.')}
                >
                  <SendIcon size={12} aria-hidden /> Add note
                </button>
              </div>
            </div>
          </div>
        </section>
      </div>

      <PageBody>
        {/* The connected lifecycle — one story, top to bottom. Each
            section is a real read or an honest "nothing yet". */}
        <div className="space-y-4">
          {/* 1 · CONSUMER — who applied, when, consent. */}
          <Lifecycle
            step={1}
            title="Consumer"
            subtitle="Who applied, when, and consent captured"
          >
            <Field label="Applicant">{app.consumer}</Field>
            <Field label="Requested">
              <Money cents={app.amountCents} noFractions />
            </Field>
            <Field label="Submitted">
              {new Date(app.createdAt).toLocaleString()} · {ageLabel(app.createdAt, now)} ago
            </Field>
            <Field label="Consent">
              {/* Consent is captured before the apply POST; the status
                  timeline carries the consent_captured event when DB-backed. */}
              {status?.timeline.some((t) => t.event === 'consent_captured')
                ? 'TILA + credit-pull consent acknowledged'
                : 'Consent record will appear once the application timeline is live'}
            </Field>
          </Lifecycle>

          {/* 2 · MERCHANT — which partner, which vertical. */}
          <Lifecycle
            step={2}
            title="Merchant"
            subtitle="Which partner sourced this application"
          >
            <Field label="Partner">{merchant?.legalName ?? app.partnerId}</Field>
            <Field label="Vertical">{BRAND_LABEL[app.brand]}</Field>
            {merchant && (
              <Field label="Partner profile">
                <Link
                  href={`/control-panel/${merchant.id}`}
                  className="inline-flex items-center gap-1 text-blue-500 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-border-focus rounded"
                >
                  Open partner control panel
                  <ArrowRightIcon size={12} aria-hidden />
                </Link>
              </Field>
            )}
          </Lifecycle>

          {/* 3 · DECISION — lender routing + each lender's response. */}
          <Lifecycle
            step={3}
            title="Decision"
            subtitle="Lender routing and each lender's response"
          >
            {realOffers.length === 0 ? (
              <p className="text-[13px] text-muted col-span-full">
                No lender responses yet. Each lender's decision appears here as it replies to the
                application waterfall.
              </p>
            ) : (
              <div className="col-span-full overflow-x-auto">
                <table className="w-full border-separate border-spacing-0">
                  <thead>
                    <tr>
                      <DecTh>Lender</DecTh>
                      <DecTh>Decision</DecTh>
                      <DecTh align="right">APR</DecTh>
                      <DecTh align="right">Term</DecTh>
                      <DecTh align="right">Amount</DecTh>
                    </tr>
                  </thead>
                  <tbody>
                    {realOffers.map((o, i) => {
                      const last = i === realOffers.length - 1;
                      const c = `px-3 py-2 align-middle text-[12px] ${last ? '' : 'border-b border-line2'}`;
                      return (
                        <tr key={o.lenderId}>
                          <td className={`${c} text-ink2`}>{o.lenderName}</td>
                          <td className={c}>
                            <span
                              className={`inline-flex items-center px-2 py-0.5 rounded-md text-[11px] font-medium tracking-tight ${
                                o.decision === 'approved'
                                  ? 'bg-blue-100 text-ink'
                                  : o.decision === 'declined'
                                    ? 'bg-ink text-white'
                                    : 'bg-line2 text-muted'
                              }`}
                            >
                              {o.decision === 'approved'
                                ? 'Approved'
                                : o.decision === 'declined'
                                  ? 'Declined'
                                  : 'Pending'}
                            </span>
                          </td>
                          <td className={`${c} text-right numeric text-ink2`}>
                            {typeof o.apr === 'number' ? `${o.apr.toFixed(2)}%` : '—'}
                          </td>
                          <td className={`${c} text-right numeric text-ink2`}>
                            {o.termMonths ? `${o.termMonths} mo` : '—'}
                          </td>
                          <td className={`${c} text-right numeric text-ink2`}>
                            {typeof o.amount === 'number' ? (
                              <Money cents={o.amount} noFractions />
                            ) : (
                              '—'
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </Lifecycle>

          {/* 4 · FUNDING — if funded. */}
          <Lifecycle step={4} title="Funding" subtitle="Disbursement to the partner">
            {app.status === 'funded' ? (
              <>
                <Field label="State">Funded · disbursed</Field>
                <Field label="Lender of record">
                  {app.selectedLender ?? approvedOffers[0]?.lenderName ?? '—'}
                </Field>
                <Field label="Amount funded">
                  <Money cents={app.amountCents} noFractions />
                </Field>
              </>
            ) : (
              <p className="text-[13px] text-muted col-span-full">
                Not funded yet. Funding details appear here once a lender disburses to the partner.
              </p>
            )}
          </Lifecycle>

          {/* 5 · AUDIT — the append-only event chain. */}
          <Lifecycle
            step={5}
            title="Audit"
            subtitle="Append-only event chain — the regulator-replay trail"
            full
          >
            {audit.length === 0 ? (
              <p className="text-[13px] text-muted">
                No recorded events yet. Every state change on this application is appended here for
                Reg B / FCRA replay.
              </p>
            ) : (
              <ol className="space-y-0">
                {audit.map((e, i) => {
                  const last = i === audit.length - 1;
                  const note = noteText(e);
                  return (
                    <li
                      key={e.id}
                      className={`flex items-start gap-3 py-2.5 ${last ? '' : 'border-b border-line2'}`}
                    >
                      <span className="shrink-0 mt-0.5">
                        {e.type === 'lender_funded' || e.toStatus === 'funded' ? (
                          <span className="inline-flex size-5 rounded-full bg-blue-100 items-center justify-center text-ink">
                            <CheckIcon size={11} aria-hidden />
                          </span>
                        ) : (
                          <span className="inline-flex size-2 rounded-full bg-soft mt-1.5" aria-hidden />
                        )}
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="text-[13px] font-medium text-ink">
                            {EVENT_LABEL[e.type] ?? e.type}
                          </span>
                          {e.fromStatus && e.toStatus && (
                            <span className="eyebrow normal-case tracking-normal text-muted">
                              {STATUS_LABEL[e.fromStatus]} → {STATUS_LABEL[e.toStatus]}
                            </span>
                          )}
                          <span className="numeric text-[10px] text-soft ml-auto">
                            {ageLabel(e.createdAt, now)} ago
                          </span>
                        </div>
                        {note && <p className="text-[12px] text-muted mt-0.5">{note}</p>}
                        <p className="eyebrow normal-case tracking-normal text-soft mt-0.5">
                          actor {e.actor} · {new Date(e.createdAt).toLocaleString()}
                        </p>
                      </div>
                    </li>
                  );
                })}
              </ol>
            )}
          </Lifecycle>
        </div>
      </PageBody>

      {toast && <Toast message={toast} />}
    </>
  );
}

/* ----------------------------------------------------------------------- */
/*  Sub-components                                                          */
/* ----------------------------------------------------------------------- */

/** Ghost button on the navy hero band (A&E treatment, reused). */
const HERO_BTN =
  'inline-flex items-center gap-1.5 text-xs px-3 py-1.5 rounded-md border border-white/15 text-white transition hover:bg-white/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/60';

/** Minimal breadcrumb-only header used by the loading / empty states so
 *  the page chrome is consistent before the hero band can render. */
function CaseShellHeader({ appId }: { appId: string }) {
  return (
    <nav
      aria-label="Breadcrumb"
      className="flex items-center gap-1.5 text-[10px] uppercase tracking-[0.1em] text-muted font-semibold mb-1 flex-wrap"
    >
      <span>Master</span>
      <span className="text-soft" aria-hidden>
        /
      </span>
      <Link
        href="/queue"
        className="hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-border-focus rounded-sm"
      >
        Queue
      </Link>
      <span className="text-soft" aria-hidden>
        /
      </span>
      <span aria-current="page" className="normal-case tracking-normal text-ink2">
        {appId}
      </span>
    </nav>
  );
}

/** One lifecycle section — numbered step, title, real body or honest
 *  empty. The number + connecting rail are the "connected story" motion. */
function Lifecycle({
  step,
  title,
  subtitle,
  children,
  full = false,
}: {
  step: number;
  title: string;
  subtitle: string;
  children: React.ReactNode;
  full?: boolean;
}) {
  return (
    <Panel>
      <PanelHeader
        title={
          <span className="flex items-center gap-2.5">
            <span
              className="numeric inline-flex size-6 items-center justify-center rounded-full bg-ink text-white text-[11px] font-semibold"
              aria-hidden
            >
              {step}
            </span>
            {title}
          </span>
        }
        description={subtitle}
      />
      <PanelBody>
        {full ? (
          children
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-x-6 gap-y-3">
            {children}
          </div>
        )}
      </PanelBody>
    </Panel>
  );
}

/** A&E label/value pair — eyebrow over an ink value. */
function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0">
      <p className="eyebrow">{label}</p>
      <div className="numeric mt-0.5 text-[13px] text-ink2 break-words">{children}</div>
    </div>
  );
}

const DEC_TH_BASE =
  'px-3 py-2 text-[10px] font-medium uppercase tracking-[0.08em] text-muted border-b border-line2 whitespace-nowrap';

function DecTh({
  children,
  align = 'left',
}: {
  children: React.ReactNode;
  align?: 'left' | 'right';
}) {
  return (
    <th scope="col" className={`${DEC_TH_BASE} ${align === 'right' ? 'text-right' : 'text-left'}`}>
      {children}
    </th>
  );
}

function Toast({ message }: { message: string }) {
  return (
    <div
      role="status"
      aria-live="polite"
      aria-atomic="true"
      className="fixed bottom-6 left-1/2 -translate-x-1/2 z-50 rounded-lg bg-ink text-white px-4 py-2 text-[12px] shadow-lg flex items-center gap-2"
    >
      <ClockIcon size={14} aria-hidden />
      {message}
    </div>
  );
}
