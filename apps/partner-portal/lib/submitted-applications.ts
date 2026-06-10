/**
 * Submitted-application store. Mock-grade, localStorage-backed.
 *
 * What this powers
 * ----------------
 * When a consumer completes the /apply/<brand> flow under a partner's
 * referral link (`?ref=p_helio`), we record the application here.
 * Two surfaces then read from this store and merge with the seed
 * fixture in `master-data.ts`:
 *
 *   • Admin / Master  →  /applications        (sees every app)
 *   • Per-partner     →  /v/<brand>/applications  (sees ONLY their own)
 *
 * PII isolation discipline
 * ------------------------
 * This module is the only place in the client codebase that should
 * read submitted-app data. Every consumer goes through ONE of two
 * exported readers:
 *
 *   readSubmittedApps()                      → admin / master view
 *   readSubmittedAppsForPartner(partnerId)   → partner-scoped view
 *
 * The per-partner reader is hardened with a non-empty partnerId check
 * — passing an empty string returns `[]` instead of leaking the full
 * store. The store itself is keyed per application with the partner
 * attribution stamped at write time and never mutated.
 *
 * Unattributed applications (consumers who hit /apply/<brand> with no
 * `?ref=<partnerId>` query) are stamped with the UNATTRIBUTED_PARTNER_ID
 * sentinel rather than silently rolling onto the first partner in the
 * brand. The sentinel never matches a real partnerId, so unattributed
 * rows stay invisible to every partner portal and surface only in the
 * master admin view for triage.
 *
 * IMPORTANT: this is mock-grade. In production a real BFF endpoint
 * (`/api/applications?partnerId=…`) must enforce isolation on the
 * server, checking the session cookie's bound merchantId before
 * returning rows. The localStorage substrate here is operator-visible
 * (anyone with devtools on the consumer flow can read it), so it
 * carries demo-only seed data and synthetic PII — never real consumer
 * PII. See ADR-0016 (PII vault) + ADR-0017 (JIT unmask) for the
 * production architecture.
 *
 * SECURITY (P0-2 — PII at rest): localStorage is shared-device readable
 * (devtools, public/kiosk terminals). The server (`/api/v/<brand>/
 * applications`) is the SOURCE OF TRUTH for consumer identity — every
 * apply submission POSTs the full record there via
 * `submitApplicationToApi`. The localStorage row is now a NON-PII
 * FALLBACK only: it carries the application id, partner attribution,
 * brand, amount, credit tier, lender and status so the demo dashboards
 * stay functional without a DB — but it NEVER persists the consumer's
 * name, email, phone or SSN. Direct identifiers are redacted at write
 * time (see `saveSubmittedApp`). Dashboards that need the real name/
 * email must read it from the API path (`applications-client.ts`),
 * which returns it from the server, not from this substrate.
 */

import type { CreditTier } from './marketplace-data';
import { unsafeParseSignedDemoPreset } from './demo-cookie';

const STORAGE_KEY = 'eazepay_submitted_apps_v1';

/**
 * Sentinel partner-id used when an application reaches `/apply/<brand>`
 * with no `?ref=<partnerId>` attached. These rows are:
 *   • visible to master / admin operators for triage
 *   • NEVER returned by `readSubmittedAppsForPartner(partnerId)` — no
 *     real partnerId can match the sentinel, so the rows are
 *     guaranteed to stay out of every partner-scoped portal view.
 *
 * In production this is where an unattributed walk-in or a stale
 * marketing link would surface. Master ops should reattribute these
 * to a real partner via the admin tools (not yet wired) before they
 * are counted toward billing / settlement.
 */
export const UNATTRIBUTED_PARTNER_ID = '__unattributed__';

/**
 * Placeholder rendered in place of a redacted consumer name in any
 * localStorage-fallback row. The real name is only available via the
 * server API path (see `applications-client.ts`). UI surfaces show this
 * string so an operator can tell "this row's identity lives server-side,
 * not in this browser."
 */
export const REDACTED_CUSTOMER = 'Applicant (see server record)';

export type SubmittedAppBrand = 'medpay' | 'tradepay' | 'coachpay';
export type SubmittedAppStatus = 'submitted' | 'in_review' | 'approved' | 'funded' | 'declined';

export interface SubmittedApp {
  /** Stable identifier minted at write time. */
  id: string;
  /**
   * Canonical partner id (eg. `p_helio`). Set from the `?ref=` query
   * param on the apply page, or the demo brand's implicit partner
   * binding (see DEMO_PARTNER_BY_BRAND below) if no ref is present.
   */
  partnerId: string;
  brand: SubmittedAppBrand;
  /**
   * Display name composed at write time — first + last.
   *
   * SECURITY (P0-2): when this row came from the localStorage fallback
   * substrate, `customer` and `customerEmail` are REDACTED to the
   * non-PII placeholders below (`REDACTED_CUSTOMER` / empty email). The
   * real consumer identity lives only on the server. Rows sourced from
   * the API (`applications-client.ts`) carry the real values because
   * the server returns them over an authenticated, session-scoped call.
   */
  customer: string;
  customerEmail: string;
  amountCents: number;
  tier: CreditTier;
  lender: string;
  status: SubmittedAppStatus;
  /** ISO timestamp at write. */
  submittedAt: string;
}

/**
 * Demo brand → canonical partner id binding. Used by the per-brand
 * portal to determine "which apps are mine" when the operator is in a
 * demo session (no explicit partner identity).
 *
 * MedPay → Helio Dental Group
 * TradePay → Orion Roof & Solar
 * CoachPay → Atlas Executive Coaching
 */
export const DEMO_PARTNER_BY_BRAND: Record<SubmittedAppBrand, string> = {
  medpay: 'p_helio',
  tradepay: 'p_orion',
  coachpay: 'p_atlas',
};

/** Narrow runtime check used when parsing the localStorage payload. */
function isValidApp(x: unknown): x is SubmittedApp {
  if (!x || typeof x !== 'object') return false;
  const a = x as Record<string, unknown>;
  return (
    typeof a.id === 'string' &&
    typeof a.partnerId === 'string' &&
    typeof a.brand === 'string' &&
    // customer / customerEmail are redacted to '' (or the placeholder)
    // in the localStorage substrate — accept any string, including empty.
    typeof a.customer === 'string' &&
    typeof a.customerEmail === 'string' &&
    typeof a.amountCents === 'number' &&
    typeof a.tier === 'string' &&
    typeof a.lender === 'string' &&
    typeof a.status === 'string' &&
    typeof a.submittedAt === 'string'
  );
}

/**
 * Read every submitted application across every partner.
 *
 * ONLY callable from admin-flavour surfaces (the master `/applications`
 * page). Callers are required to be inside an admin-scoped route — the
 * platform middleware guards `/applications` behind the admin role.
 *
 * SSR-safe: returns `[]` when `window` is undefined.
 */
export function readSubmittedApps(): SubmittedApp[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isValidApp);
  } catch {
    return [];
  }
}

/**
 * Read submitted applications scoped to a single partner. Hardened:
 *
 *   • An empty / missing partnerId returns `[]` (never the full store).
 *   • The filter compares strict equality on `partnerId` — there is no
 *     substring / case-folding match.
 *   • Apps stamped with a different partnerId are dropped before the
 *     consumer sees them.
 *
 * This is the ONLY reader the per-partner portal should use. The
 * `partnerId` argument must come from the session, not from the URL or
 * any user-supplied input.
 */
export function readSubmittedAppsForPartner(partnerId: string): SubmittedApp[] {
  if (!partnerId || typeof partnerId !== 'string') return [];
  return readSubmittedApps().filter((a) => a.partnerId === partnerId);
}

/**
 * Persist a new application. Mints the id + timestamp.
 *
 * Returns the in-memory row (with the caller-supplied identity intact so
 * the apply page can render an immediate confirmation in the same tab).
 * No-op write when called server-side.
 *
 * SECURITY (P0-2 — PII at rest)
 * -----------------------------
 * The canonical record (name / email / phone) is POSTed to the server
 * by `submitApplicationToApi`. What gets PERSISTED to localStorage here
 * is REDACTED: `customer` → `REDACTED_CUSTOMER`, `customerEmail` → ''.
 * Only non-identifying attribution + financial-summary fields survive in
 * the browser (partnerId, brand, amount, tier, lender, status). This
 * means a public/shared device never retains a consumer's name or email
 * at rest, while the demo dashboards still render (they show the
 * placeholder, or pull the real identity from the API path).
 *
 * The returned value keeps the real identity because it lives only in
 * memory for the current render and is never written back to storage.
 *
 * Dual-write contract during the Postgres cutover
 * -----------------------------------------------
 * Every caller (the four apply pages) invokes this synchronously and
 * uses the in-memory return. The new write path also POSTs the full
 * record to `/api/v/<brand>/applications` via `submitApplicationToApi`.
 * Once the API path is verified in prod and DATABASE_URL is set
 * everywhere, the localStorage write can be retired entirely.
 */
export function saveSubmittedApp(
  input: Omit<SubmittedApp, 'id' | 'submittedAt' | 'status'> &
    Partial<Pick<SubmittedApp, 'status'>>,
): SubmittedApp {
  const id = `sub_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
  const submittedAt = new Date().toISOString();
  // In-memory row — keeps the real identity for the caller's immediate
  // render only. NEVER written to storage as-is.
  const row: SubmittedApp = {
    id,
    submittedAt,
    status: input.status ?? 'submitted',
    partnerId: input.partnerId,
    brand: input.brand,
    customer: input.customer,
    customerEmail: input.customerEmail,
    amountCents: input.amountCents,
    tier: input.tier,
    lender: input.lender,
  };
  if (typeof window === 'undefined') return row;
  try {
    // SECURITY (P0-2): strip direct identifiers before persisting. The
    // server holds the canonical name/email; localStorage keeps a
    // non-PII fallback only.
    const redacted: SubmittedApp = {
      ...row,
      customer: REDACTED_CUSTOMER,
      customerEmail: '',
    };
    const existing = readSubmittedApps();
    existing.push(redacted);
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(existing));
  } catch {
    /* localStorage may be full or disabled (private browsing) — the row
       is still useful to the caller's in-memory rendering even if it
       didn't persist. Swallow + continue. */
  }
  return row;
}

/**
 * Outcome of a server-side apply submission.
 *
 *   • `ok` + `applicationId`  — the row landed in Postgres and the
 *     server handed back the canonical `applications.id` (UUID v4).
 *     This is the identity EVERY downstream surface must key on (status
 *     poll, realtime channel, detail page) so a lender webhook keyed on
 *     the same UUID attaches to the right application. `duplicate` is
 *     true when the idempotency key (`requestId`) matched a prior POST
 *     and the server returned the original row.
 *
 *   • `degraded` — DATABASE_URL isn't provisioned yet (503
 *     db_unavailable). The apply flow continues on the localStorage
 *     fallback; there is no server UUID to key on. NOT an error the
 *     consumer should see — it's the expected pre-cutover state.
 *
 *   • `error` — the POST failed for any other reason (validation,
 *     network, 5xx). The caller surfaces this to the consumer instead
 *     of silently advancing, because without a persisted row the
 *     lender loop can never attach an outcome.
 */
export type SubmitApplicationResult =
  | { status: 'ok'; applicationId: string; duplicate: boolean }
  | { status: 'degraded'; reason: 'db_unavailable' }
  | { status: 'error'; httpStatus: number | null; detail: string };

interface ApplicationPostResponse {
  id: string;
  duplicate?: boolean;
}

/**
 * Submit an application to the server-side database via the write API
 * and RETURN the canonical `applications.id` (UUID) the server minted.
 *
 * This is the load-bearing half of the application identity join: the
 * apply flow AWAITS this and adopts the returned UUID as the id every
 * downstream surface keys on (status poll, realtime channel, merchant
 * detail page). Before this change the POST was fire-and-forget and the
 * UUID was thrown away, so a lender webhook keyed on `applications.id`
 * had nothing on the client to attach to — the loop was severed.
 *
 * The shape mirrors what `/api/v/<brand>/applications` POST expects.
 * `requestId` is the apply-form session/application id and remains the
 * idempotency key — a retried POST returns the original row (and its
 * original UUID) instead of minting a duplicate.
 *
 * SSR-safe: returns a `degraded` result when called without `window`.
 */
export async function submitApplicationToApi(input: {
  brand: SubmittedAppBrand;
  partnerId: string;
  refQuery?: string;
  consumerFirst: string;
  consumerLast: string;
  consumerEmail: string;
  consumerPhone: string;
  amountCents: number;
  tier?: CreditTier;
  selectedLender?: string;
  requestId: string;
}): Promise<SubmitApplicationResult> {
  if (typeof window === 'undefined') {
    return { status: 'degraded', reason: 'db_unavailable' };
  }
  let res: Response;
  try {
    res = await fetch(`/api/v/${input.brand}/applications`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
  } catch (err) {
    console.warn('[applications.submitApi] network', err);
    return { status: 'error', httpStatus: null, detail: 'network_error' };
  }

  // 503 (db_unavailable) is the expected pre-cutover state — the apply
  // flow degrades to the localStorage fallback, no server UUID exists.
  if (res.status === 503) {
    console.info('[applications.submitApi] 503 db_unavailable — localStorage fallback');
    return { status: 'degraded', reason: 'db_unavailable' };
  }

  if (!res.ok) {
    const body = await res.text().catch(() => '');
    console.warn(`[applications.submitApi] ${res.status}`, body.slice(0, 200));
    return { status: 'error', httpStatus: res.status, detail: body.slice(0, 200) || 'http_error' };
  }

  let body: ApplicationPostResponse;
  try {
    body = (await res.json()) as ApplicationPostResponse;
  } catch {
    return { status: 'error', httpStatus: res.status, detail: 'malformed_response' };
  }
  if (!body.id || typeof body.id !== 'string') {
    return { status: 'error', httpStatus: res.status, detail: 'missing_application_id' };
  }
  return { status: 'ok', applicationId: body.id, duplicate: body.duplicate === true };
}

/**
 * Resolve the canonical partner id for the current demo session. Reads
 * the `eazepay_demo` cookie client-side; returns `null` when running
 * server-side, when the cookie isn't a known brand, or when no demo
 * cookie is set (real-session partner identity will be wired here once
 * the BFF exposes `/api/me`).
 */
export function readCurrentPartnerIdFromDemoCookie(): string | null {
  if (typeof document === 'undefined') return null;
  const match = document.cookie.match(/(?:^|;\s*)eazepay_demo=([^;]+)/);
  if (!match) return null;
  const raw = decodeURIComponent(match[1] ?? '');
  // The cookie carries the SIGNED format `<preset>.<expiresAtMs>.<sig>`
  // (SEC-103). A bare `raw === 'medpay'` check silently fails on the signed
  // value and was returning null — collapsing the merchant identity to empty
  // on every per-partner demo page (the "partner portal isn't working with the
  // demo data" bug). Parse the preset prefix (UI scoping only — the server
  // `/v/[brand]/layout` still enforces the real brand-ownership fence). Falls
  // back to `raw` so a legacy unsigned cookie still resolves.
  const brand = unsafeParseSignedDemoPreset(raw)?.preset ?? raw;
  if (brand === 'medpay' || brand === 'tradepay' || brand === 'coachpay') {
    return DEMO_PARTNER_BY_BRAND[brand];
  }
  return null;
}

/**
 * Convert a submitted app into the legacy `ApplicationRow` shape used
 * by the admin /applications + per-partner /v/[brand]/applications
 * tables. Centralised so the two callers stay in lockstep.
 */
export interface LegacyApplicationRow {
  id: string;
  customer: string;
  customerEmail: string;
  partner: string;
  product: 'med-pay' | 'trade-pay' | 'coach-pay';
  amountCents: number;
  fico: number;
  lender: string;
  status: 'submitted' | 'in_review' | 'approved' | 'funded' | 'declined';
  date: string;
}

const TIER_TO_FICO: Record<CreditTier, number> = {
  prime_plus: 760,
  prime: 720,
  near_prime: 680,
  sub_prime: 620,
  no_match: 580,
};

const BRAND_TO_PRODUCT: Record<SubmittedAppBrand, LegacyApplicationRow['product']> = {
  medpay: 'med-pay',
  tradepay: 'trade-pay',
  coachpay: 'coach-pay',
};

export function toLegacyRow(a: SubmittedApp, partnerLegalName: string): LegacyApplicationRow {
  return {
    id: a.id,
    customer: a.customer,
    customerEmail: a.customerEmail,
    partner: partnerLegalName,
    product: BRAND_TO_PRODUCT[a.brand],
    amountCents: a.amountCents,
    fico: TIER_TO_FICO[a.tier],
    lender: a.lender,
    status: a.status,
    date: a.submittedAt.slice(0, 10),
  };
}
