'use client';
import type { ReactNode } from 'react';
import { useState, useRef, useEffect } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import Link from 'next/link';
import './ae-theme.css';
import {
  Button,
  StatusPill,
  HomeIcon,
  QueueIcon,
  ChartIcon,
  PackageIcon,
  DollarIcon,
  KeyIcon,
  WebhookIcon,
  BoltIcon,
  DocIcon,
  SettingsIcon,
  ChevronDownIcon,
  UsersIcon,
  ShieldIcon,
  BankIcon,
  SparkIcon,
  RouteIcon,
  FlagIcon,
  ArrowRightIcon,
  AlertIcon,
  GaugeIcon,
  SendIcon,
  HeartPulseIcon,
  CrownIcon,
  CardIcon,
  RobotIcon,
  SearchIcon,
  MenuIcon,
  XIcon,
  Avatar,
  AvatarFallback,
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  type NavGroup,
  type NavItem,
} from '@eazepay/ui/web';
import { BRAND_ORDER, BRANDS, type BrandCode } from '@eazepay/shared-types';
import { partnerOrg } from '../lib/mock-data';
import { LiveActivityStrip } from '../components/LiveActivityStrip';
import { NotificationBell } from '../components/NotificationBell';
import { partners as MASTER_PARTNERS_ROSTER } from '../lib/master-data';

/**
 * Map a per-brand portal to the notification recipient key — the
 * partner merchantId. The demo signs every brand portal in as the
 * FIRST roster partner for that brand (matches the BillingTab demo
 * pattern in /v/[brand]/billing). When real auth lands, swap this
 * for the merchantId resolved from the JWT.
 */
function notificationRecipientForBrand(brand: BrandCode): string {
  const brandName = BRANDS[brand].name.toLowerCase();
  const partner = MASTER_PARTNERS_ROSTER.find((p) => p.product.toLowerCase() === brandName);
  return partner?.id ?? `partner_${brand}`;
}

/**
 * Master Command Centre menu — restructured into clear sections so an
 * operator never has to scan a 24-item flat list. Each group answers a
 * specific job-to-be-done:
 *
 *   COMMAND CENTRE — overview + executive control
 *   PIPELINE       — day-to-day operational queue
 *   LENDER INTEGRATIONS — registry, per-partner access, routing, events
 *   SUBMIT APPLICATION  — the three brand application forms
 *   PRODUCTS       — the configurable product surfaces partners adopt
 *   SERVICES       — agency-style services (marketing / sales / affiliate)
 *   DEVELOPER      — docs, sandbox, API keys
 *   ACCOUNT        — AI assistant + settings
 *
 * Lender Integrations is the section explicitly carved out — every
 * lender-orchestration knob lives here so it's findable from the menu
 * rather than buried inside "Integrations" with non-lender tools.
 */
const masterGroups: NavGroup[] = [
  {
    // Command Centre leads the nav (Brodie's call): the operator lands on the
    // analytical home first, then drops into Work. Command Center is the first
    // item so it's the literal top of the menu.
    label: 'Command Centre',
    items: [
      { href: '/', label: 'Command Center', icon: <GaugeIcon /> },
      { href: '/control-panel', label: 'Control Panel', icon: <SettingsIcon /> },
      { href: '/reports', label: 'Reports', icon: <ChartIcon /> },
      { href: '/insights', label: 'Insights', icon: <SparkIcon /> },
      // Client Data — enriched per-applicant profiles (Highsale enrichment
      // view). Sits after Insights: the donut deep-links a credit-band
      // cohort straight into /clients?band=.
      { href: '/clients', label: 'Client Data', icon: <UsersIcon /> },
    ],
  },
  {
    // Work sits directly under Command Centre (Brodie's order: Command Centre →
    // Work → Partners). The live application queue is the daily driver — the
    // support team lives here, working deals that get stuck; each carries the
    // full intake-form detail so they can call the applicant, and the outcome
    // updates when the lender pushes status back via API. The old "Events" item
    // moved to Account › Activity (an audit stream, not daily work).
    label: 'Work',
    items: [{ href: '/queue', label: 'Queue', icon: <QueueIcon /> }],
  },
  {
    // "Partners" is the front-of-house section for every partner-facing
    // operation: their initial onboarding (the pipeline) and the live
    // directory of approved partners. Merchant Approvals previously
    // lived as a separate menu — it duplicated the pipeline's approve
    // step, so it now lives inside Business Onboarding itself.
    label: 'Partners',
    items: [
      { href: '/onboarding-pipeline', label: 'Business Onboarding', icon: <SendIcon /> },
      { href: '/partners', label: 'Partner Directory', icon: <UsersIcon /> },
    ],
  },
  {
    // Pipeline now carries Billing only — the platform invoices merchants
    // for the platform-fee % on funded volume (varies by vertical). The
    // /invoices workspace is a 3-tab Monthly/Collections/Automation page.
    // /payouts deep-links here so old bookmarks still resolve.
    //
    // 2026-05 reorder: "All Applications" moved into the Submit
    // Application group so the application surfaces (submit + queue)
    // are visually adjacent. /applications still works at its direct
    // URL for anyone with the deep link.
    label: 'Pipeline',
    items: [{ href: '/invoices', label: 'Billing', icon: <DollarIcon /> }],
  },
  {
    // Lender Network is intentionally two items:
    //   - "Lender Network" is the catalog (was Marketplaces + Lender Panel —
    //     consolidated because they were two views of the same data).
    //   - "Vertical Lender Setup" is the per-vertical allow-list: which lenders
    //     serve each vertical (the master switch). Per-ACCOUNT lender control
    //     lives in the Control Panel, so this page is the vertical axis, not a
    //     duplicate of it (Brodie's walkthrough call).
    // Operations chrome (routing queues, DLQ, webhooks, lender events) lives
    // at its own routes and isn't surfaced here.
    label: 'Lender Network',
    items: [
      { href: '/lender-marketplace', label: 'Lender Network', icon: <BankIcon /> },
      { href: '/lender-marketplace/access', label: 'Vertical Lender Setup', icon: <KeyIcon /> },
      { href: '/routing', label: 'Routing', icon: <RouteIcon /> },
    ],
  },
  {
    // 2026-05 reorder: "All Applications" lives at the top of this
    // group now, alongside the per-brand application links. Keeps the
    // "show me apps / submit an app" surface visually together.
    label: 'Submit Application',
    items: [
      { href: '/applications', label: 'All Applications', icon: <DocIcon /> },
      { href: '/submit/coach-pay', label: 'CoachPay Application', icon: <SendIcon /> },
      { href: '/submit/med-pay', label: 'MedPay Application', icon: <HeartPulseIcon /> },
      { href: '/submit/trade-pay', label: 'TradePay Application', icon: <BankIcon /> },
    ],
  },
  {
    label: 'Developer',
    items: [
      { href: '/docs', label: 'Documentation', icon: <DocIcon /> },
      { href: '/sandbox', label: 'Sandbox', icon: <FlagIcon /> },
      { href: '/api-keys', label: 'API Keys', icon: <KeyIcon /> },
    ],
  },
  {
    label: 'Account',
    items: [
      { href: '/eaze-ai', label: 'EAZE AI', icon: <RobotIcon /> },
      // Activity — the append-only, immutable stream of every action, comm,
      // and system event across the platform (was "Events" up in Work). It's
      // a proof-of-everything audit feed, so it belongs down here under
      // Account, not in the operator's daily-work group.
      { href: '/events', label: 'Activity', icon: <BoltIcon /> },
      { href: '/settings', label: 'Settings', icon: <SettingsIcon /> },
    ],
  },
];

/**
 * Per-brand partner menu — scoped to a single vertical. A TradePay
 * partner sees only the TradePay submit-application item, never the
 * Med Pay or EAZE Pay variants. The link rendered on the submit page
 * is partner-unique (carries `?ref=<partnerSlug>`) so every signed
 * client click maps back to the partner in the master command centre.
 *
 * Per-brand Integrations section: every partner can configure their
 * brand-specific Processing (acquiring rail), EZ Check (soft-pull
 * pre-qual), and DialerPay (outbound dialler) inside their portal —
 * the brand prefix in each label keeps it clear which vertical the
 * integration is wired to (eg. "MedPay Processing" vs "TradePay
 * Processing").
 */
const verticalGroups = (brand: BrandCode): NavGroup[] => {
  const b = BRANDS[brand];
  const base = `/v/${b.slug}`;
  const brandSubmitLabel =
    brand === 'medpay'
      ? 'MedPay Application'
      : brand === 'tradepay'
        ? 'TradePay Application'
        : brand === 'coachpay'
          ? 'CoachPay Application'
          : 'Application';
  const brandSubmitIcon =
    brand === 'medpay' ? <HeartPulseIcon /> : brand === 'tradepay' ? <BankIcon /> : <SendIcon />;
  return [
    {
      label: 'Overview',
      items: [
        { href: `${base}`, label: 'Home', icon: <HomeIcon /> },
        { href: `${base}/insights`, label: 'Insights', icon: <ChartIcon /> },
      ],
    },
    {
      // 2026-05 reorder: Applications lives alongside Submit + Send
      // Application Link so the "apps I've sent, apps I'm reviewing"
      // surfaces sit together.
      // Submit Application — "Send Application Link" was removed (Brodie: it's a
      // payments/billing surface, not part of submitting an application).
      label: 'Submit Application',
      items: [
        { href: `${base}/applications`, label: 'Applications', icon: <DocIcon /> },
        { href: `${base}/submit`, label: brandSubmitLabel, icon: brandSubmitIcon },
      ],
    },
    {
      // Billing stays under Payments — the per-brand merchant doesn't
      // process cards through EazePay (MiCamp handles their gateway
      // separately) so this group is just the platform-fee invoice
      // surface today.
      label: 'Payments',
      items: [{ href: `${base}/billing`, label: 'Billing', icon: <DollarIcon /> }],
    },
    {
      // Integrations — DialerPay removed (Brodie). Keeps EZ Check + Processing.
      label: 'Integrations',
      items: [
        {
          href: `${base}/integrations/ez-check`,
          label: `EZ Check ${b.name}`,
          icon: <ShieldIcon />,
        },
        {
          href: `${base}/integrations/processing`,
          label: `${b.name} Processing`,
          icon: <CardIcon />,
        },
      ],
    },
    {
      // Account — the "Services" group was removed (Marketing Consult / Sales
      // Recruitment / Marketplace deleted; Eaze Affiliate moved down here per
      // Brodie). "Notifications" is the one-way inbox where messages pushed from
      // EazePay land (also surfaced on the topbar bell).
      label: 'Account',
      items: [
        { href: `${base}/notifications`, label: 'Notifications', icon: <BoltIcon /> },
        { href: `${base}/services/eaze-affiliate`, label: 'Eaze Affiliate', icon: <SparkIcon /> },
        { href: `${base}/team`, label: 'Team & Roles', icon: <UsersIcon /> },
        { href: `${base}/settings`, label: 'Settings', icon: <SettingsIcon /> },
      ],
    },
  ];
};

/** Routes that render their own full-page chrome (no shell sidebar). */
const NAKED_ROUTES = [
  '/sign-in',
  '/welcome',
  '/onboarding',
  '/forgot-password',
  '/create-account',
  '/apply', // consumer apply landing — external customers, no sidebar
  '/lenders', // public lender developer hub — prospective lenders, no sidebar
  '/landing', // per-vertical marketing landing pages — public, no sidebar
  '/invoices/confirm', // recipient confirm/dispute page — public, token-gated
  '/accept', // team-invite accept landing — recipient may have no cookie
  '/sales', // sales-team pitch decks (full-screen slide presentations)
  '/medpay', // MedPay flow pages (Landing/Website/Checkout/Success/Onboarding)
  '/tradepay', // TradePay flow pages (Checkout/Onboarding)
  '/coachpay', // CoachPay flow pages (Checkout/Onboarding)
];

const brandFromPath = (pathname: string): BrandCode | null => {
  const match = pathname.match(/^\/v\/([^/]+)/);
  if (!match) return null;
  const slug = match[1];
  const found = BRAND_ORDER.find((b) => BRANDS[b].slug === slug);
  return found ?? null;
};

/** Shared sign-out: server-side cookie teardown, then back to sign-in. */
async function signOutAndRedirect(push: (href: string) => void): Promise<void> {
  try {
    await fetch('/api/auth/logout', { method: 'POST', credentials: 'include' });
  } catch {
    /* network error is non-fatal — proceed with client-side teardown */
  } finally {
    push('/sign-in');
  }
}

function BrandSwitcher({ activeBrand }: { activeBrand: BrandCode | null }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onClick = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('click', onClick);
    return () => document.removeEventListener('click', onClick);
  }, []);

  const label = activeBrand ? BRANDS[activeBrand].name : 'Master · all products';

  return (
    <div className="relative" ref={ref}>
      <button
        onClick={() => setOpen((v) => !v)}
        className="h-9 rounded-md border border-line2 bg-surface px-3 text-[13px] font-medium text-ink2 flex items-center gap-2 transition hover:bg-paper hover:border-line"
      >
        {label}
        <ChevronDownIcon size={14} className="text-soft" />
      </button>
      {open && (
        <div className="absolute right-0 top-11 z-20 w-72 rounded-lg border border-line bg-surface shadow-lg overflow-hidden">
          <Link
            href="/"
            onClick={() => setOpen(false)}
            className={`block px-3 py-2.5 text-[13px] hover:bg-paper flex items-start gap-2 ${activeBrand === null ? 'bg-paper' : ''}`}
          >
            <span className="flex-1">
              <span className="block font-semibold text-ink">Master · all products</span>
              <span className="block text-[11px] text-muted leading-snug">
                Cross-vertical command centre
              </span>
            </span>
            {activeBrand === null && <span className="text-[11px] text-soft mt-1.5">Active</span>}
          </Link>
          <div className="h-px bg-line2" />
          <div className="px-3 pt-2 pb-1 text-[10px] uppercase tracking-[0.12em] text-soft font-semibold">
            Vertical portals
          </div>
          {BRAND_ORDER.filter((b) => b !== 'direct').map((code) => {
            const b = BRANDS[code];
            const isActive = activeBrand === code;
            return (
              <Link
                key={code}
                href={`/v/${b.slug}`}
                onClick={() => setOpen(false)}
                className={`block px-3 py-2 text-[13px] hover:bg-paper flex items-start gap-2 ${isActive ? 'bg-paper' : ''}`}
              >
                <span className="flex-1">
                  <span className="block font-medium text-ink">{b.name}</span>
                  <span className="block text-[11px] text-muted leading-snug">
                    {b.verticals.slice(0, 3).join(' · ')}
                  </span>
                </span>
                {isActive ? (
                  <span className="text-[11px] text-soft mt-1.5">Active</span>
                ) : (
                  <ArrowRightIcon size={12} className="text-soft mt-1.5" />
                )}
              </Link>
            );
          })}
        </div>
      )}
    </div>
  );
}

function UserMenu({ activeBrand }: { activeBrand: BrandCode | null }) {
  const router = useRouter();

  // Per-brand account chrome: every link stays inside /v/<brand>/. The
  // master operator's /admin/team, /audit, /security, /help are walled
  // off — a brand merchant never resolves to those routes.
  const base = activeBrand ? `/v/${BRANDS[activeBrand].slug}` : '';
  const settingsHref = activeBrand ? `${base}/settings` : '/settings';
  const teamHref = activeBrand ? `${base}/team` : '/admin/team';
  const activityHref = activeBrand ? `${base}/settings` : '/audit';
  const securityHref = activeBrand ? `${base}/settings` : '/security';
  const helpHref = activeBrand ? `${base}/settings` : '/help';
  const teamLabel = activeBrand ? 'Manage team & roles' : 'Manage internal team';

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          className="flex items-center gap-2 pl-3 border-l border-line2 rounded-md outline-none focus-visible:ring-2 focus-visible:ring-border-focus focus-visible:ring-offset-2 focus-visible:ring-offset-surface"
          aria-label="Open user menu"
        >
          {/* Navy initials circle — the A&E avatar treatment. */}
          <Avatar size={28}>
            <AvatarFallback className="bg-ink text-white">EA</AvatarFallback>
          </Avatar>
          <div className="hidden md:block leading-tight text-left">
            <div className="text-[12px] font-medium text-ink">EAZE Admin</div>
            <div className="text-[11px] text-muted">admin@eaze.test</div>
          </div>
          <ChevronDownIcon size={12} className="text-soft" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-56">
        <DropdownMenuLabel>EAZE Admin</DropdownMenuLabel>
        <DropdownMenuItem onSelect={() => router.push(settingsHref)}>
          <SettingsIcon size={14} /> Profile & preferences
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => router.push(teamHref)}>
          <UsersIcon size={14} /> {teamLabel}
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => router.push(activityHref)}>
          <DocIcon size={14} /> My activity log
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={() => router.push(securityHref)}>
          <ShieldIcon size={14} /> Security & 2FA
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => router.push(helpHref)}>
          <DocIcon size={14} /> Help & support
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem variant="danger" onSelect={() => signOutAndRedirect(router.push)}>
          <RouteIcon size={14} /> Sign out
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * Dev-time guard: when rendering a per-brand portal, every sidebar
 * href MUST start with `/v/<brand>/` (or be an explicitly allow-listed
 * external/protocol link like `https:`, `mailto:`, etc.). This catches
 * regressions where someone adds a nav item that would leak back to
 * the master operating system. Production builds skip the check.
 */
function assertNoMasterLeaks(groups: NavGroup[], brandSlug: string): void {
  if (process.env.NODE_ENV === 'production') return;
  const allowedPrefix = `/v/${brandSlug}/`;
  const allowedExternal = /^(https?:|mailto:|tel:|#)/;
  for (const group of groups) {
    for (const item of group.items) {
      const href = item.href;
      if (!href) continue;
      if (href === `/v/${brandSlug}`) continue;
      if (href.startsWith(allowedPrefix)) continue;
      if (allowedExternal.test(href)) continue;
      // eslint-disable-next-line no-console
      console.error(
        `[partner-portal wall-up] href "${href}" in group "${group.label}" leaks ` +
          `out of /v/${brandSlug}/. Every per-brand nav item must stay inside ` +
          `the partner's portal namespace.`,
      );
    }
  }
}

/* ------------------------------------------------------------------------ */
/*  A&E shell frame — white sidebar, navy active pill, slim white topbar.    */
/*  Replaces the shared dark AppShell for this app only (libs/ui untouched   */
/*  — the dark shell is hardcoded to bg-sidebar/white-alpha classes and      */
/*  can't be re-themed to the A&E white sidebar via tokens).                 */
/* ------------------------------------------------------------------------ */

/**
 * Pick the single nav href that should highlight for a given path —
 * the LONGEST href that matches exactly or as a parent prefix. Stops
 * two sibling items like `/lender-marketplace` and `/lender-marketplace/
 * access` from both lighting up. (Same logic the shared AppShell uses.)
 */
function pickActiveHref(items: NavItem[], path: string): string | null {
  let bestHref: string | null = null;
  let bestLen = -1;
  for (const it of items) {
    // A "root" href (master '/' OR a brand home '/v/<brand>') must match ONLY
    // exactly — never as a prefix — otherwise the brand Home lights up on every
    // sub-page (e.g. /v/medpay/applications also lit Home). Fixes the
    // double-highlight of Home + Applications.
    const isRoot = it.href === '/' || /^\/v\/[^/]+$/.test(it.href);
    const matches = path === it.href || (!isRoot && path.startsWith(it.href + '/'));
    if (matches && it.href.length > bestLen) {
      bestHref = it.href;
      bestLen = it.href.length;
    }
  }
  return bestHref;
}

function AeNavGroup({ group, activePath }: { group: NavGroup; activePath: string }) {
  const [open, setOpen] = useState(true);
  const winningHref = pickActiveHref(group.items, activePath);
  const groupId = group.label
    ? `nav-group-${group.label.replace(/\s+/g, '-').toLowerCase()}`
    : undefined;
  return (
    <div>
      {group.label && (
        <button
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
          aria-controls={groupId}
          className="w-full px-3 mb-1.5 text-[10px] font-semibold uppercase tracking-[0.16em] text-soft hover:text-muted flex items-center justify-between"
        >
          <span>{group.label}</span>
          <ChevronDownIcon
            size={9}
            className={`transition-transform opacity-60 ${open ? '' : '-rotate-90'}`}
            aria-hidden
          />
        </button>
      )}
      {open && (
        <div id={groupId} className="flex flex-col gap-0.5">
          {group.items.map((item) => {
            const active = winningHref === item.href;
            return (
              <Link
                key={item.href}
                href={item.href}
                className={`group flex items-center justify-between gap-3 px-3 py-2 rounded-lg text-[13px] tracking-tight no-underline transition-all duration-[120ms] ease-out focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-border-focus ${
                  active
                    ? 'bg-ink text-white font-medium shadow-sm'
                    : /* Hover = quiet pill lift: paper fill + hairline ring +
                       * ink text + 1px rise. Same geometry as the active navy
                       * pill, none of its weight. No underlines. */
                      'text-ink2 font-normal hover:bg-paper hover:text-ink hover:ring-1 hover:ring-inset hover:ring-line hover:-translate-y-px'
                }`}
              >
                <span className="flex items-center gap-3 min-w-0">
                  {item.icon && (
                    <span
                      className={`w-4 h-4 shrink-0 flex items-center justify-center [&>svg]:w-4 [&>svg]:h-4 transition-colors duration-[120ms] ease-out ${active ? 'text-white' : 'text-soft group-hover:text-muted'}`}
                      aria-hidden
                    >
                      {item.icon}
                    </span>
                  )}
                  <span className="truncate">{item.label}</span>
                </span>
                {item.badge != null && (
                  <span className="min-w-[16px] h-[16px] px-1 rounded-full bg-ink text-white text-[9px] font-bold flex items-center justify-center">
                    {item.badge}
                  </span>
                )}
              </Link>
            );
          })}
        </div>
      )}
    </div>
  );
}

/** "as of <date>" — mount-gated so server/client timezone drift never
 *  causes a hydration mismatch. */
function AsOfDate() {
  const [date, setDate] = useState<string | null>(null);
  useEffect(() => {
    setDate(
      new Date().toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }),
    );
  }, []);
  if (!date) return null;
  return <span className="numeric hidden text-[11px] text-muted xl:inline">as of {date}</span>;
}

export function Shell({ children }: { children: ReactNode }) {
  const pathname = usePathname() || '/';
  const router = useRouter();
  // Mobile drawer state — closed by default, closes on route change.
  const [drawerOpen, setDrawerOpen] = useState(false);
  useEffect(() => {
    setDrawerOpen(false);
  }, [pathname]);
  // Lock body scroll while the drawer is open; Escape closes it.
  useEffect(() => {
    if (!drawerOpen) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setDrawerOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => {
      document.body.style.overflow = prev;
      window.removeEventListener('keydown', onKey);
    };
  }, [drawerOpen]);

  if (NAKED_ROUTES.some((r) => pathname === r || pathname.startsWith(r + '/'))) {
    return <>{children}</>;
  }

  const activeBrand = brandFromPath(pathname);
  const groups = activeBrand ? verticalGroups(activeBrand) : masterGroups;
  if (activeBrand) assertNoMasterLeaks(groups, BRANDS[activeBrand].slug);

  // Back button shows ONLY when you've drilled INTO something (Brodie's call):
  // a top-level nav destination (Command Center, Queue, Control Panel, …) has
  // nowhere to go "back" to, so no Back there. A detail/sub-page (e.g.
  // /control-panel/p_atlas, /onboarding-pipeline/biz_x, /clients/abc) isn't a
  // nav destination → Back appears so you can climb back out one level.
  // NOTE: plain Set, NOT useMemo — this line sits AFTER the NAKED_ROUTES early
  // return above, so a hook here would be conditionally reached and violate the
  // rules of hooks ("rendered more hooks than during the previous render" on
  // naked/brand routes). The allocation is trivial; correctness wins.
  const topLevelPaths = new Set(groups.flatMap((g) => g.items.map((i) => i.href)));
  const showBack = !topLevelPaths.has(pathname);
  // Brand block: "EazePay" wordmark over a small tracked-uppercase
  // product line — the A&E "A&E Solutions / INTELLIGENCE" treatment.
  // Master → OPERATING SYSTEM · brand portals → PARTNER PORTAL (brand
  // identity comes through the topbar context chip).
  const product = activeBrand ? 'Partner Portal' : 'Operating System';
  const contextTitle = activeBrand ? BRANDS[activeBrand].name : 'EazePay Operating System';
  const envChip = activeBrand ? `${BRANDS[activeBrand].name} · Live` : 'Live · Master';
  const searchPlaceholder = activeBrand
    ? `Search ${BRANDS[activeBrand].name} applications, partners…`
    : 'Search partners, applications, merchants…';

  const sidebarContents = (
    <>
      <Link href={activeBrand ? `/v/${BRANDS[activeBrand].slug}` : '/'} className="block px-3 mb-7">
        {/* Brand wordmark — a vertical partner portal carries ITS OWN brand
            (MedPay / TradePay / CoachPay), not "EazePay" (Brodie's call). The
            master OS keeps "EazePay". */}
        <p className="text-[17px] font-semibold tracking-tight text-ink leading-none">
          {activeBrand ? BRANDS[activeBrand].name : 'EazePay'}
        </p>
        <p className="text-blue-500 text-[10px] font-semibold uppercase tracking-[0.18em] mt-1.5">
          {product}
        </p>
      </Link>
      <nav className="flex-1 overflow-y-auto flex flex-col gap-5" aria-label="Primary">
        {groups.map((g, gi) => (
          <AeNavGroup key={g.label ?? gi} group={g} activePath={pathname} />
        ))}
      </nav>
      <div className="mt-auto px-3 pt-4 border-t border-line2 text-[10px] text-soft space-y-1">
        <p className="font-semibold uppercase tracking-[0.12em] text-muted truncate">
          {partnerOrg.displayName}
        </p>
        <p className="leading-snug">
          {activeBrand
            ? `${BRANDS[activeBrand].name} merchant · ${partnerOrg.liveStates} live states`
            : `${partnerOrg.tier} · ${partnerOrg.liveStates} live states`}
        </p>
        <p>
          Member since{' '}
          {new Date(partnerOrg.joinedAt).toLocaleDateString('en-US', {
            month: 'short',
            year: 'numeric',
          })}
        </p>
      </div>
    </>
  );

  return (
    <div className="flex h-screen overflow-hidden bg-bg">
      {/* Skip-to-main link — first tab stop, jumps past sidebar + topbar. */}
      <a href="#main-content" className="skip-to-main">
        Skip to main content
      </a>

      {/* Persistent sidebar — white surface, navy active pill (A&E). */}
      <aside
        aria-label="Primary navigation"
        className="fixed inset-y-0 left-0 z-30 hidden lg:flex w-64 shrink-0 flex-col bg-surface border-r border-line2 px-3 py-6"
      >
        {sidebarContents}
      </aside>

      {/* Mobile drawer — slides in from the left under `lg`. */}
      {drawerOpen && (
        <div
          className="fixed inset-0 z-40 lg:hidden"
          role="dialog"
          aria-modal="true"
          aria-label="Primary navigation"
        >
          <button
            type="button"
            aria-label="Close navigation"
            className="absolute inset-0 bg-ink/40 backdrop-blur-sm"
            onClick={() => setDrawerOpen(false)}
          />
          <div className="relative h-full w-64 max-w-[80vw] flex flex-col bg-surface border-r border-line2 px-3 py-6 shadow-2xl">
            <button
              type="button"
              onClick={() => setDrawerOpen(false)}
              aria-label="Close navigation"
              className="absolute top-3 right-3 inline-flex items-center justify-center h-9 w-9 rounded-md text-muted hover:text-ink hover:bg-paper focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-border-focus"
            >
              <XIcon size={16} />
            </button>
            {sidebarContents}
          </div>
        </div>
      )}

      <div className="flex-1 lg:ml-64 flex flex-col min-h-screen min-w-0">
        {/* Slim white topbar — context left, search + as-of + identity right. */}
        <header className="h-14 border-b border-line2 bg-surface/95 backdrop-blur flex items-center px-4 sm:px-6 gap-2 sm:gap-3 sticky top-0 z-10">
          <button
            type="button"
            onClick={() => setDrawerOpen(true)}
            aria-label="Open navigation"
            aria-expanded={drawerOpen}
            className="lg:hidden inline-flex items-center justify-center min-h-[44px] min-w-[44px] -ml-2 rounded-md text-muted hover:text-ink hover:bg-paper focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-border-focus"
          >
            <MenuIcon size={18} />
          </button>

          {/* Back — ONLY on drilled-in detail pages (showBack), never on a
              top-level nav destination. Top-left, before search. */}
          {showBack && (
            <button
              type="button"
              onClick={() => router.back()}
              aria-label="Go back to the previous page"
              className="inline-flex items-center gap-1 shrink-0 rounded-md px-2 h-8 text-[12px] font-medium text-muted transition-colors hover:bg-paper hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-border-focus"
            >
              <svg
                width="14"
                height="14"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden
              >
                <path d="M15 18l-6-6 6-6" />
              </svg>
              Back
            </button>
          )}

          {/* Search — hard left, right after the Back affordance. */}
          <div className="flex-1 flex justify-start min-w-0">
            <label className="flex w-full max-w-md items-center gap-2 rounded-lg border border-line2 bg-paper px-2.5 h-8 text-[12px] text-muted focus-within:bg-surface focus-within:border-soft transition-colors">
              <SearchIcon size={13} />
              <span className="sr-only">Search</span>
              <input
                placeholder={searchPlaceholder}
                /* Suppress the global :focus-visible navy outline (the "black
                   box" when typing). The label's focus-within (white bg + soft
                   grey border) is the focus indicator instead — clean + still
                   a11y-visible. focus-visible:outline-none has higher specificity
                   than the global :focus-visible rule, so it wins. */
                className="w-full bg-transparent text-ink outline-none focus:outline-none focus-visible:outline-none placeholder:text-soft"
                aria-label={searchPlaceholder}
              />
              <kbd className="text-[10px] font-mono text-soft border border-line2 rounded px-1.5 py-0.5 bg-surface hidden sm:inline">
                ⌘K
              </kbd>
            </label>
          </div>

          <div className="flex items-center gap-2 sm:gap-3 shrink-0">
            <AsOfDate />
            {/* The brand switcher was removed (Brodie / isolation): the EazePay
                OS is the mothership and must NOT offer a click-through into a
                partner portal. To demo a vertical portal you log out and log
                back in via its sign-in tile. Partner portals stay fully
                isolated — nothing crosses the boundary except the merchant's
                own data, which the operator reads server-side. */}
            {/* Notification bell — scope = 'master' on operator surfaces,
                partner merchantId on per-brand. */}
            <NotificationBell
              recipient={activeBrand ? notificationRecipientForBrand(activeBrand) : 'master'}
            />
            <Button size="sm" variant="ghost">
              Help
            </Button>
            <UserMenu activeBrand={activeBrand} />
            <button
              type="button"
              onClick={() => signOutAndRedirect(router.push)}
              className="hidden sm:inline-flex items-center gap-1.5 text-xs px-3 py-1.5 rounded-md border border-line2 text-ink2 transition-colors duration-[120ms] ease-out hover:bg-paper hover:border-line hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-border-focus"
            >
              Sign out
            </button>
          </div>
        </header>

        <main
          id="main-content"
          tabIndex={-1}
          className="flex-1 overflow-auto px-4 sm:px-6 py-5 min-w-0 bg-bg"
        >
          {/* The live event feed moved into the Work › Events nav item
              (was a floating strip here). Master operator only. */}
          {children}
        </main>
      </div>
    </div>
  );
}
