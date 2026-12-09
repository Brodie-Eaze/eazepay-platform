'use client';

import { useEffect, useRef, useState } from 'react';

/* ============================================================================
   EazePay · Parent orchestration platform landing page (enterprise-first).
   Single-file rebuild. Inline SVG icons. Tailwind for layout, custom CSS
   block for animations, glass, ambient grid, scroll-reveal, marquee,
   perspective stacks, tilt, 3D extrusion, parallax mesh.
   Palette: navy + light blue + blue-grey + white.
   Visual benchmark: Stripe / Linear / Vercel enterprise polish.
   ========================================================================== */

/* ----------------------------- copy / config ---------------------------- */

const NAV_LINKS: Array<{ href: string; label: string }> = [
  { href: '#platform', label: 'Platform' },
  { href: '#how', label: 'How it works' },
  { href: '#agents', label: 'Agents' },
  { href: '#marketplace', label: 'Marketplace' },
  { href: '#industries', label: 'Industries' },
  { href: '#faq', label: 'FAQ' },
];

// Live leads flowing through the smart-routing tree visualization.
// Each lead is generic — any source, any business. It carries an ID, an
// intent signal (hot / warm / cold), the ticket size, the routing path
// it takes through the binary-then-ternary tree, and a staggered
// animation delay so the chips never all bunch together.
//
// Routing paths:
//   high-call  → Smart Check → HIGH-TICKET VSL → BOOK A CALL (premium)
//   low-slo    → Smart Check → LOW-TICKET VSL  → SLO
//   low-offer  → Smart Check → LOW-TICKET VSL  → LOW-TICKET OFFER
//   low-call   → Smart Check → LOW-TICKET VSL  → BOOK A CALL (standard)
type LeadIntent = 'hot' | 'warm' | 'cold';
type LeadPath = 'high-call' | 'low-slo' | 'low-offer' | 'low-call';

const LIVE_LEADS: Array<{
  id: string;
  intent: LeadIntent;
  amount: string;
  path: LeadPath;
  delay: string;
}> = [
  { id: 'L-8421', intent: 'hot',  amount: '$48,000', path: 'high-call', delay: '0s' },
  { id: 'L-8419', intent: 'hot',  amount: '$72,400', path: 'high-call', delay: '1.5s' },
  { id: 'L-8418', intent: 'warm', amount: '$2,400',  path: 'low-slo',   delay: '3s' },
  { id: 'L-8417', intent: 'warm', amount: '$5,800',  path: 'low-slo',   delay: '4.5s' },
  { id: 'L-8416', intent: 'cold', amount: '$497',    path: 'low-offer', delay: '6s' },
  { id: 'L-8415', intent: 'cold', amount: '$1,200',  path: 'low-offer', delay: '7.5s' },
  { id: 'L-8414', intent: 'warm', amount: '$3,600',  path: 'low-call',  delay: '9s' },
  { id: 'L-8413', intent: 'warm', amount: '$7,800',  path: 'low-call',  delay: '10.5s' },
];

// Pipeline-then-tree node definitions. Stage 0+1 are the linear pipeline
// (LEAD IN → SMART CHECK). Stage 2 splits into the two VSL nodes. Stage 3
// holds the four outcome leaves. Each node carries a stable key the chip
// animation references via CSS path-* classes.
type FunnelNodeKey =
  | 'lead'
  | 'smart'
  | 'high-vsl'
  | 'low-vsl'
  | 'leaf-high-call'
  | 'leaf-low-slo'
  | 'leaf-low-offer'
  | 'leaf-low-call';

const FUNNEL_STAGES: Array<{ code: string; label: string; sub: string }> = [
  { code: 'LEAD IN',     label: 'Inbound capture', sub: 'any source · any business' },
  { code: 'SMART CHECK', label: 'Intent + ticket score', sub: 'ORACLE + PRISM' },
];

// Two VSL branch nodes — the binary fork from Smart Check.
const FUNNEL_VSL: Array<{ key: 'high-vsl' | 'low-vsl'; code: string; label: string; sub: string }> = [
  { key: 'high-vsl', code: 'HIGH-TICKET VSL', label: 'Premium offer', sub: 'video sales letter' },
  { key: 'low-vsl',  code: 'LOW-TICKET VSL',  label: 'Fast offer',     sub: 'video sales letter' },
];

// The four leaf outcomes the tree resolves into.
const FUNNEL_OUTCOMES: Array<{ key: LeadPath; label: string; sub: string }> = [
  { key: 'high-call', label: 'BOOK A CALL · PREMIUM',  sub: 'high-intent · sales team' },
  { key: 'low-slo',   label: 'SLO',                    sub: 'self-liquidating offer' },
  { key: 'low-offer', label: 'LOW-TICKET OFFER',       sub: 'instant checkout · $97–$497' },
  { key: 'low-call',  label: 'BOOK A CALL · STANDARD', sub: 'warm pipeline · group call' },
];

// Two anchor chips frame the hero offer card on opposite corners.
// SOC 2 chip up-top-left signals enterprise compliance, settlement
// chip bottom-right signals merchant-direct money movement.
const HERO_CHIPS: Array<{
  k: string;
  v: string;
  top?: string;
  bottom?: string;
  left?: string;
  right?: string;
  delay: string;
  rotate: string;
}> = [
  { k: 'SOC 2', v: 'type II · audited', top: '-5%', left: '-3%', delay: '0s', rotate: '-3deg' },
  {
    k: 'Settlement',
    v: 'merchant-direct · 48–72hr',
    bottom: '-5%',
    right: '-3%',
    delay: '1.2s',
    rotate: '2deg',
  },
];

const TICKER: Array<{ value: string; label: string; delta: string }> = [
  { value: '$240M+', label: 'Orchestrated', delta: '+$18M this quarter' },
  { value: '52', label: 'Lenders in marketplace', delta: 'prime → near-prime · soft pull' },
  { value: '<2s', label: 'Avg decision', delta: 'parallel waterfall · p95' },
  { value: '99.8%', label: 'Uptime SLA', delta: 'rolling 12mo · audited' },
];

const STITCHED_STACK: Array<{ stat: string; label: string }> = [
  { stat: '4–6', label: 'Separate vendors stitched together (processor, lender, AI, attribution, KYB, ledger)' },
  { stat: 'Manual', label: 'Lender routing · single-lender failover or human triage' },
  { stat: 'Broken', label: 'Attribution between ad spend, applications and funded loans' },
  { stat: '5–10 days', label: 'Settlement and reconciliation lag · funds held by intermediary' },
];

const WITH_EAZEPAY: Array<{ stat: string; label: string }> = [
  { stat: 'One API', label: 'Processor + financing marketplace + agentic layer on a single platform' },
  { stat: 'Parallel', label: '52-lender marketplace quotes in parallel · best-offer wins by total cost' },
  { stat: 'Agentic', label: 'Seven autonomous agents on intake, scoring, routing and attribution' },
  { stat: '48–72hr', label: 'Lender disburses merchant-direct · closed-loop attribution back to ad spend' },
];

const STAGES: Array<{ n: string; stage: string; title: string; body: string; metric: string }> = [
  {
    n: '01',
    stage: 'Lead In',
    title: 'Any source. Any business.',
    body: "EazePay's intake captures every inbound — paid social, organic, partner referral, affiliate, direct. Source is tagged, ticket-size hint is parsed from the form, intent signals are normalised before the routing layer ever sees the lead.",
    metric: 'Any · any',
  },
  {
    n: '02',
    stage: 'Smart Check',
    title: 'Intent + ticket size scored',
    body: 'ORACLE scores intent against the live propensity model. PRISM checks fit — form completeness, signal quality, source profile. Decision in under 2 seconds. The binary fork (high-ticket vs low-ticket) is set here.',
    metric: '<2s decision',
  },
  {
    n: '03',
    stage: 'Funnel Selection',
    title: 'Binary route to the right VSL',
    body: 'High-intent / high-ticket leads route into the premium video sales letter. Low-ticket / warm leads route into the fast VSL. The split is signal-driven, not arbitrary — and re-evaluated every time the propensity model retrains.',
    metric: '2 VSL paths',
  },
  {
    n: '04',
    stage: 'VSL Branch',
    title: 'Secondary routing inside the funnel',
    body: 'Inside the low-ticket VSL, a secondary router chooses the right call-to-action per lead: self-liquidating offer, instant low-ticket checkout, or warm book-a-call. High-ticket VSL routes straight to the sales team calendar.',
    metric: '4 leaf outcomes',
  },
  {
    n: '05',
    stage: 'Outcome',
    title: 'Lead lands in the right mechanic',
    body: "Every lead lands in the conversion mechanic built for that exact profile — premium call, SLO sequence, instant offer, or warm pipeline. Pipeline routed. Revenue captured. Attribution stitched back to the original ad spend.",
    metric: 'Routed · captured',
  },
];

type AgentStatus = 'ONLINE' | 'LEARNING';
type AgentIconKey = 'prism' | 'vega' | 'oracle' | 'helix' | 'nexus' | 'flux' | 'echo';

const AGENTS: Array<{
  n: string;
  code: string;
  role: string;
  span: 7 | 5 | 12;
  status: AgentStatus;
  description: string;
  stats: Array<{ k: string; v: string }>;
  lastAction: string;
  iconKey: AgentIconKey;
}> = [
  {
    n: '01',
    code: 'PRISM',
    role: 'Intake Agent',
    span: 7,
    status: 'ONLINE',
    description:
      'PRISM watches every apply-form session in real time. It reshapes question order based on partial answers, kills friction for high-intent applicants, and adds verification steps when it detects junk. It learns which question sequences convert per merchant, per traffic source.',
    stats: [
      { k: 'Sessions/hr', v: '4,820' },
      { k: 'Field skips', v: '38%' },
      { k: 'Form drop-off', v: '−41%' },
    ],
    lastAction:
      'reordered branch on traffic_source=meta_advantage to ask ticket_size before income_band · 14s ago',
    iconKey: 'prism',
  },
  {
    n: '02',
    code: 'VEGA',
    role: 'Enrichment Agent',
    span: 5,
    status: 'ONLINE',
    description:
      'VEGA orchestrates 12 enrichment providers in parallel. It picks the cheapest source likely to return a match, falls back automatically on failure, and dedupes identity collisions across vendors.',
    stats: [
      { k: 'Avg cost/lead', v: '$0.41' },
      { k: 'Identity match', v: '94%' },
    ],
    lastAction: 'fell back to provider_03 after timeout on provider_01 · saved $0.18 · 2s ago',
    iconKey: 'vega',
  },
  {
    n: '03',
    code: 'ORACLE',
    role: 'Scoring Agent',
    span: 5,
    status: 'LEARNING',
    description:
      'ORACLE runs a calibrated propensity model trained on closed-won outcomes per merchant, not a generic lookalike. It retrains nightly on every disposition the merchant logs and surfaces drift before it affects revenue.',
    stats: [
      { k: 'Model AUC', v: '0.89' },
      { k: 'Last retrain', v: '4h ago' },
    ],
    lastAction: 'flagged feature drift on ticket_value. Recalibrated thresholds · 4h ago',
    iconKey: 'oracle',
  },
  {
    n: '04',
    code: 'HELIX',
    role: 'Routing Agent',
    span: 7,
    status: 'ONLINE',
    description:
      'HELIX matches every qualified applicant to the right rep, not just the next available one. It learns which reps close which tiers, accounts for rep capacity in real time, and routes around vacations, lunch breaks, and underperformance without anyone asking.',
    stats: [
      { k: 'Avg route time', v: '320ms' },
      { k: 'Rep match lift', v: '+31%' },
      { k: 'SLA breach', v: '0.4%' },
    ],
    lastAction: 'rerouted T1 applicant away from rep_M.Chen (capacity 98%) → rep_S.Patel · 1s ago',
    iconKey: 'helix',
  },
  {
    n: '05',
    code: 'NEXUS',
    role: 'Lender Marketplace Agent',
    span: 7,
    status: 'ONLINE',
    description:
      'NEXUS routes every qualified applicant through a curated 52-lender marketplace, prime to near-prime, $3k to $50k. Soft pull only. It learns which lenders approve which applicant profiles, watches stip rates in real time, and reroutes around lenders that tighten overnight.',
    stats: [
      { k: 'Decision', v: '< 2s' },
      { k: 'Pull type', v: 'Soft only' },
      { k: 'Marketplace', v: '52 lenders' },
    ],
    lastAction:
      'matched applicant profile (V4=712, DTI=0.34, ask=$12k) to lender_07 + 2 backups · 12s ago',
    iconKey: 'nexus',
  },
  {
    n: '06',
    code: 'FLUX',
    role: 'Payment Agent',
    span: 5,
    status: 'ONLINE',
    description:
      'FLUX handles the actual money movement. It presents BNPL, POS finance, ACH, and card options based on the lender approval, retries failed payments intelligently, and reconciles every settled cent back to the originating ad campaign.',
    stats: [
      { k: 'Auth success', v: '96.3%' },
      { k: 'Recovery', v: '+18%' },
    ],
    lastAction: 'retried failed ACH on case_8412 via card_on_file · captured $4,200 · 8s ago',
    iconKey: 'flux',
  },
  {
    n: '07',
    code: 'ECHO',
    role: 'Attribution Agent',
    span: 12,
    status: 'ONLINE',
    description:
      'ECHO closes the loop. It holds pixel events until an applicant clears qualification, then fires weighted conversions back to Meta and Google via server-side CAPI. It uploads closed-won deals as offline conversions. The cleanest training signal your ad account will ever see.',
    stats: [],
    lastAction: 'uploaded 47 closed-won deals to Meta CAPI, weighted by ticket_value · 6m ago',
    iconKey: 'echo',
  },
];

const ECHO_STREAM: Array<{ event: string; route: string; muted?: boolean }> = [
  { event: 'applicant_qualified · T1', route: '→ Meta CAPI · weight 1.00' },
  { event: 'applicant_qualified · T2', route: '→ Google Offline · weight 0.65' },
  { event: 'deal_closed · $14,200', route: '→ Meta CAPI · weight 2.20' },
  { event: 'applicant_disqualified · T4', route: '→ suppressed · audience exclude', muted: true },
  { event: 'deal_closed · $8,900', route: '→ Google Offline · weight 1.40' },
];

const PILLARS: Array<{
  n: string;
  tag: string;
  title: string;
  body: string;
  bullets: string[];
  metric: string;
}> = [
  {
    n: '01',
    tag: 'ORCHESTRATION',
    title: 'The rail every vertical runs on.',
    body:
      'EazePay is the platform layer beneath MedPay, TradePay, CoachPay and every future vertical. One API for payments, financing, settlement and agents. Spin up a new vertical brand in days, not quarters — the rail underneath is already live, audited and in production.',
    bullets: [
      'Single SDK · embed at POS, in-app or hosted page',
      'Processor + financing under one MID structure',
      'Unified webhook bus · idempotent retries · DLQ inspection',
      'Single ledger across processing, financing, settlement and reconciliation',
      'OAuth + scoped API keys · per-environment promotion',
      'New vertical brand on the same rail in days · one contract, one onboarding',
    ],
    metric: 'One platform · every vertical',
  },
  {
    n: '02',
    tag: 'MARKETPLACE',
    title: '52 lenders. $3k–$50k. Soft pull. Merchant-direct payout.',
    body:
      'EazePay plugs into a curated marketplace of 52 lenders covering prime through near-prime. Every application waterfalls in parallel. The best offer wins by total cost of credit. The lender on the offer disburses merchant-direct in 48–72hr.',
    bullets: [
      'Loans $3,000 to $50,000 · soft pull · zero credit impact',
      'APR from 5.9% for qualifying applicants · terms up to 60 months',
      '0% interest plans available for qualifying programs · T&Cs apply',
      'Instant decision · three best-fit offers ranked by total cost',
      'Merchant-direct disbursement · 48–72hr settlement to your business account',
      'Lender carries the credit risk · no clawback on routine defaults',
    ],
    metric: '52 lenders · parallel quoting',
  },
  {
    n: '03',
    tag: 'AGENTIC LAYER',
    title: 'Seven agents bundled. No separate AI stack to buy.',
    body:
      'PRISM, VEGA, ORACLE, HELIX, NEXUS, FLUX and ECHO ship in the same signup as the financing marketplace. Every agent has a defined role, a defined scope, and a measurable output. Every action is logged and FCRA-aware.',
    bullets: [
      'PRISM · agentic intake reshapes apply flows in real time',
      'VEGA · enrichment across 12 providers with intelligent fallback',
      'ORACLE · calibrated propensity scoring trained on merchant outcomes',
      'HELIX · routing matches qualified applicants to the right rep',
      'NEXUS · lender marketplace selection with stip-rate awareness',
      'FLUX · payment orchestration with intelligent retry',
      'ECHO · server-side CAPI for closed-loop ad attribution',
    ],
    metric: '7 agents · one platform',
  },
  {
    n: '04',
    tag: 'SETTLEMENT + RECON',
    title: 'Daily close. Multi-party split. Ledger truth.',
    body:
      'EazePay holds a single canonical ledger across processor, lender, merchant and any platform fee. Daily close runs at 02:00 ET. Multi-party splits are computed and instructed; the merchant approves payouts in their banking surface. Every cent is reconciled back to the originating application and ad campaign.',
    bullets: [
      'Daily reconciliation close · 02:00 ET · CSV + JSON export',
      'Multi-party split engine · platform fee, lender, merchant',
      'Per-deal ledger trace · application → approval → settlement',
      'Closed-loop attribution back to ad spend via ECHO',
      'PCI-DSS Level 1 scope minimisation · tokenised by default',
      'SOC 2 Type II audited controls',
    ],
    metric: 'Daily close · audited',
  },
];

const INTEGRATIONS: string[] = [
  'CROSS RIVER BANK',
  'ENGINE.TECH',
  'HSP MEDICAL',
  'FINWISE',
  'EXPERIAN',
  'TRANSUNION',
  'PLAID',
  'PERSONA',
  'SIFT',
  'STRIPE',
  'META CAPI',
  'GOOGLE ADS',
  'TWILIO',
  'SEGMENT',
  'SNOWFLAKE',
];

const LENDERS: Array<{ name: string; tier: string; rate: string }> = [
  { name: 'Cross River Bank', tier: 'PRIME', rate: '5.9%' },
  { name: 'engine.tech', tier: 'PRIME', rate: '6.4%' },
  { name: 'HSP Medical', tier: 'NEAR-PRIME', rate: '8.9%' },
  { name: 'FinWise', tier: 'PRIME', rate: '6.9%' },
  { name: 'EazePay Direct', tier: 'NEAR-PRIME', rate: '9.4%' },
  { name: 'Alpine Credit', tier: 'PRIME', rate: '7.2%' },
  { name: 'Apex Lending', tier: 'NEAR-PRIME', rate: '10.4%' },
];

// Four enterprise-grade proof tiles replace the ROI calculator. The brief
// asked for a tighter "proof strip" — these read as audited, defensible
// numbers a CFO can quote upstream.
const PROOF: Array<{ value: string; unit: string; label: string; sub: string }> = [
  {
    value: '$240',
    unit: 'M+',
    label: 'Orchestrated through the platform',
    sub: 'Lifetime · audited GMV across processing + financing rails',
  },
  {
    value: '52',
    unit: '',
    label: 'Lenders in the marketplace',
    sub: 'Prime → near-prime · $3k–$50k tickets · parallel quoting',
  },
  {
    value: '<2',
    unit: 's',
    label: 'Average decision time',
    sub: 'p95 round-trip · soft-pull pre-qual · zero credit impact',
  },
  {
    value: '48–72',
    unit: 'hr',
    label: 'Merchant-direct settlement',
    sub: 'Lender disburses to the merchant business account · no intermediary float',
  },
];

const INDUSTRIES: Array<{
  name: string;
  href: string;
  desc: string;
  metric: string;
}> = [
  {
    name: 'MedPay',
    href: '/landing/medpay',
    desc: 'Patient financing for dental, med spa, derm, vet, vision.',
    metric: '$12k avg ticket',
  },
  {
    name: 'TradePay',
    href: '/landing/tradepay',
    desc: 'Homeowner financing for HVAC, solar, roofing, windows.',
    metric: '$18k avg ticket',
  },
  {
    name: 'CoachPay',
    href: '/landing/coachpay',
    desc: 'Tuition financing for coaching, certifications, bootcamps.',
    metric: '$8k avg ticket',
  },
];

const OBJECTIONS: Array<{ q: string; a: string }> = [
  {
    q: 'Are you a lender of record?',
    a: 'No. EazePay is the orchestration layer. The lender on the accepted offer is the lender of record and holds the loan. EazePay routes the application, computes the best offer by total cost, and runs the merchant-direct settlement rail. The bank partner / lender carries the credit risk, the regulatory obligation, and the consumer-facing loan agreement.',
  },
  {
    q: "What's your pricing model?",
    a: 'Percentage of funded volume only. No monthly platform fee, no annual minimum, no multi-year contract. The platform fee is taken at settlement against the lender disbursement, which means EazePay is only paid when the merchant is funded. You can leave with 30 days notice; we will help you migrate.',
  },
  {
    q: "What's the underwriting bar?",
    a: 'The marketplace covers prime through near-prime, roughly FICO 580+. The actual approval bar is set by each lender, not by EazePay. NEXUS observes which lenders approve which profiles in real time and routes accordingly. Sub-580 applicants are surfaced for offline handling rather than waterfalled into junk approvals.',
  },
  {
    q: 'How fast is integration?',
    a: 'Hosted page: a few hours. Standard SDK embed at POS or in-app: typically 1–3 weeks including UAT. Headless API + custom UI: 4–8 weeks. KYB (IRS TIN, Secretary of State, OFAC, PEP, FinCEN BOI) clears in 60 seconds for clean records. Sandbox is unlimited and free.',
  },
  {
    q: 'What about chargebacks and defaults?',
    a: 'On the financing side, the lender on the offer holds the credit risk. EazePay does not claw back routine defaults. On the processing side, chargebacks follow standard card-network rules and are surfaced in the same dashboard with the original transaction context, applicant identity, and lender attribution attached.',
  },
  {
    q: 'PCI / SOC 2 / FCRA?',
    a: 'PCI-DSS Level 1 scope-minimised — card data is tokenised at the edge and never traverses your servers. SOC 2 Type II audited annually. FCRA permissible-purpose enforced at the agent layer; every soft-pull and every adverse-action notice is logged to an immutable audit trail and exportable on request.',
  },
];

/* ----------------------------- inline SVG icons ---------------------------- */

const Icon = {
  Logo: () => (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none">
      <path
        d="M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z"
        stroke="#fff"
        strokeWidth="2.4"
      />
    </svg>
  ),
  Arrow: () => (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none">
      <path
        d="M5 12h14M13 6l6 6-6 6"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  ),
  Check: () => (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none">
      <path
        d="M5 12.5l4.5 4.5L19 7"
        stroke="currentColor"
        strokeWidth="2.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  ),
  Spark: () => (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none">
      <path
        d="M12 2v20M2 12h20M5 5l14 14M19 5L5 19"
        stroke="currentColor"
        strokeWidth="1.2"
        strokeLinecap="round"
      />
    </svg>
  ),
  Phone: () => (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none">
      <path
        d="M5 4h4l2 5-3 2a14 14 0 006 6l2-3 5 2v4a2 2 0 01-2 2A18 18 0 013 6a2 2 0 012-2z"
        stroke="currentColor"
        strokeWidth="1.6"
      />
    </svg>
  ),
  Card: () => (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none">
      <rect x="3" y="6" width="18" height="13" rx="2" stroke="currentColor" strokeWidth="1.6" />
      <path d="M3 11h18" stroke="currentColor" strokeWidth="1.6" />
    </svg>
  ),
  Bolt: () => (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none">
      <path
        d="M13 2L4 14h7l-1 8 9-12h-7l1-8z"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinejoin="round"
      />
    </svg>
  ),
  Shield: () => (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none">
      <path
        d="M12 3l8 3v6c0 5-3.5 8.5-8 9-4.5-.5-8-4-8-9V6l8-3z"
        stroke="currentColor"
        strokeWidth="1.6"
      />
    </svg>
  ),
  Stack: () => (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none">
      <path
        d="M12 3L2 8l10 5 10-5-10-5zM2 14l10 5 10-5M2 18l10 5 10-5"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinejoin="round"
      />
    </svg>
  ),
  Plus: () => (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none">
      <path d="M12 5v14M5 12h14" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
    </svg>
  ),
  Minus: () => (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none">
      <path d="M5 12h14" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
    </svg>
  ),
  Star: () => (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor">
      <path d="M12 2l3 7 7.5.6-5.7 5L18.4 22 12 18l-6.4 4L7.2 14.6 1.5 9.6 9 9z" />
    </svg>
  ),
  Hub: () => (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none">
      <path
        d="M12 2v4M12 18v4M2 12h4M18 12h4M5 5l3 3M16 16l3 3M5 19l3-3M16 8l3-3"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
      />
    </svg>
  ),
  // ============ AGENT ICONS (AUREAN 7) ============
  AgentPrism: () => (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none">
      <path d="M12 3L3 18h18L12 3z" stroke="#1E3A8A" strokeWidth="1.6" />
      <path d="M12 8v8M8 14h8" stroke="#1E3A8A" strokeWidth="1.2" />
    </svg>
  ),
  AgentVega: () => (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none">
      <circle cx="12" cy="12" r="4" stroke="#1E3A8A" strokeWidth="1.6" />
      <circle cx="12" cy="12" r="9" stroke="#1E3A8A" strokeWidth="1" strokeDasharray="2 3" />
    </svg>
  ),
  AgentOracle: () => (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none">
      <path
        d="M4 17l5-9 4 6 3-4 4 7"
        stroke="#1E3A8A"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  ),
  AgentHelix: () => (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none">
      <path
        d="M6 4c4 4 4 12 0 16M18 4c-4 4-4 12 0 16M6 8h12M6 16h12"
        stroke="#1E3A8A"
        strokeWidth="1.4"
        strokeLinecap="round"
      />
    </svg>
  ),
  AgentNexus: () => (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none">
      <circle cx="12" cy="12" r="2.2" fill="#1E3A8A" />
      <circle cx="4" cy="6" r="1.6" fill="#1E3A8A" />
      <circle cx="20" cy="6" r="1.6" fill="#1E3A8A" />
      <circle cx="4" cy="18" r="1.6" fill="#1E3A8A" />
      <circle cx="20" cy="18" r="1.6" fill="#1E3A8A" />
      <path d="M12 12L4 6M12 12L20 6M12 12L4 18M12 12L20 18" stroke="#1E3A8A" strokeWidth="0.8" />
    </svg>
  ),
  AgentFlux: () => (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none">
      <path
        d="M3 12c3-3 6-3 9 0s6 3 9 0"
        stroke="#1E3A8A"
        strokeWidth="1.6"
        strokeLinecap="round"
      />
      <path
        d="M3 7c3-3 6-3 9 0s6 3 9 0"
        stroke="#1E3A8A"
        strokeWidth="1"
        strokeLinecap="round"
        strokeOpacity="0.5"
      />
      <path
        d="M3 17c3-3 6-3 9 0s6 3 9 0"
        stroke="#1E3A8A"
        strokeWidth="1"
        strokeLinecap="round"
        strokeOpacity="0.5"
      />
    </svg>
  ),
  AgentEcho: () => (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none">
      <circle cx="12" cy="12" r="2" fill="#1E3A8A" />
      <circle cx="12" cy="12" r="6" stroke="#1E3A8A" strokeWidth="1.2" />
      <circle cx="12" cy="12" r="10" stroke="#1E3A8A" strokeWidth="0.8" strokeDasharray="2 3" />
    </svg>
  ),
};

const AGENT_ICON_MAP: Record<AgentIconKey, () => JSX.Element> = {
  prism: Icon.AgentPrism,
  vega: Icon.AgentVega,
  oracle: Icon.AgentOracle,
  helix: Icon.AgentHelix,
  nexus: Icon.AgentNexus,
  flux: Icon.AgentFlux,
  echo: Icon.AgentEcho,
};

/* ----------------------------- helpers ---------------------------- */

function useReveal(): void {
  useEffect(() => {
    if (typeof window === 'undefined' || !('IntersectionObserver' in window)) return;
    const els = document.querySelectorAll<HTMLElement>('.reveal');
    const io = new IntersectionObserver(
      (entries) => {
        entries.forEach((e) => {
          if (e.isIntersecting) {
            e.target.classList.add('in');
            io.unobserve(e.target);
          }
        });
      },
      { threshold: 0.12, rootMargin: '0px 0px -40px 0px' },
    );
    els.forEach((el) => io.observe(el));
    return () => io.disconnect();
  }, []);
}

function useScrolled(): boolean {
  const [scrolled, setScrolled] = useState(false);
  useEffect(() => {
    const onScroll = (): void => setScrolled(window.scrollY > 12);
    onScroll();
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, []);
  return scrolled;
}

// Parallax: write scrollY to a CSS custom property on the root so any
// element can react via transform: translate3d(0, calc(var(--scroll-y) * -0.15px), 0).
// rAF-throttled to avoid layout thrash. Only updates when the user is
// actually scrolling; honors prefers-reduced-motion.
function useParallax(rootRef: React.RefObject<HTMLDivElement>): void {
  useEffect(() => {
    if (typeof window === 'undefined') return;
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const root = rootRef.current;
    if (!root) return;

    let ticking = false;
    const update = (): void => {
      root.style.setProperty('--scroll-y', String(window.scrollY));
      ticking = false;
    };
    const onScroll = (): void => {
      if (!ticking) {
        window.requestAnimationFrame(update);
        ticking = true;
      }
    };
    update();
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, [rootRef]);
}

/* ----------------------------- main component ---------------------------- */

export default function EazePayLandingPage(): JSX.Element {
  const rootRef = useRef<HTMLDivElement>(null);
  useReveal();
  useParallax(rootRef);
  const scrolled = useScrolled();

  const [openIdx, setOpenIdx] = useState<number>(0);

  // Faux live decision-time counter for hero stat strip
  const [decisionMs, setDecisionMs] = useState<number>(1.4);
  useEffect(() => {
    const id = setInterval(() => {
      setDecisionMs((prev) => {
        const drift = (Math.random() - 0.5) * 0.3;
        const next = +(prev + drift).toFixed(1);
        if (next < 0.9) return 0.9;
        if (next > 2.4) return 2.4;
        return next;
      });
    }, 1800);
    return () => clearInterval(id);
  }, []);

  /* ----- Live lead funnel state ----- */
  // The "processed in last 60s" rolling counter and per-outcome tally are
  // ticked from a single interval to keep numbers in sync. We start at a
  // realistic baseline so the page never reads as cold-start. Tally keys
  // mirror the LeadPath union (high-call · low-slo · low-offer · low-call).
  const [processedCount, setProcessedCount] = useState<number>(173);
  const [outcomeTally, setOutcomeTally] = useState<Record<LeadPath, number>>({
    'high-call': 31,
    'low-slo': 64,
    'low-offer': 42,
    'low-call': 36,
  });

  // Track which pulsing element is currently highlighted. The pulse rotates
  // through: pipeline stage 0 → 1, then the two VSL branches (indexes 2 + 3),
  // then a small pause. We use a single integer index 0..3 and resolve the
  // visual mapping in the JSX. Total cycle ≈ 6.4s.
  const [activeStage, setActiveStage] = useState<number>(0);

  useEffect(() => {
    if (
      typeof window !== 'undefined' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches
    ) {
      return;
    }
    const tick = setInterval(() => {
      setProcessedCount((c) => c + 1);
      // Weighted random outcome: SLO + low-ticket offer + standard call win
      // most of the time. Premium book-a-call is rarer but high-value. This
      // mirrors a real routing tree — most inbound is low-ticket warm,
      // smaller share is high-intent premium.
      setOutcomeTally((t) => {
        const r = Math.random();
        if (r < 0.35) return { ...t, 'low-slo':   t['low-slo']   + 1 };
        if (r < 0.65) return { ...t, 'low-offer': t['low-offer'] + 1 };
        if (r < 0.85) return { ...t, 'low-call':  t['low-call']  + 1 };
        return { ...t, 'high-call': t['high-call'] + 1 };
      });
    }, 1200);
    const stagePulse = setInterval(() => {
      // 4-step pulse cycle: Lead In → Smart Check → High VSL → Low VSL
      setActiveStage((s) => (s + 1) % 4);
    }, 1600);
    return () => {
      clearInterval(tick);
      clearInterval(stagePulse);
    };
  }, []);

  return (
    <div className="eazepay-root" ref={rootRef}>
      <style dangerouslySetInnerHTML={{ __html: CSS }} />

      {/* ============================== NAV ============================== */}
      <header className={`ez-nav ${scrolled ? 'is-scrolled' : ''}`}>
        <div className="ez-nav-inner">
          <a href="#" className="ez-brand" aria-label="EazePay home">
            <span className="ez-brand-mark">
              <Icon.Logo />
            </span>
            <span className="ez-brand-word">
              EazePay<span className="ez-brand-sub">/Orchestration Platform</span>
            </span>
          </a>
          <nav className="ez-nav-links" aria-label="Primary">
            {NAV_LINKS.map((l) => (
              <a key={l.href} href={l.href}>
                {l.label}
              </a>
            ))}
          </nav>
          <div className="ez-nav-cta">
            <a href="/docs" className="btn-ghost-navy">
              Read the docs
            </a>
            <a href="/eazepay/start" className="btn-primary-navy">
              Book a walkthrough
            </a>
          </div>
        </div>
      </header>

      {/* ============================== HERO ============================== */}
      <section className="ez-hero noise">
        <div className="absolute inset-0 ambient-mesh parallax-slow" aria-hidden />
        <div className="absolute inset-0 ambient-grid-navy" aria-hidden />

        <div className="ez-container">
          <div className="ez-hero-grid">
            {/* LEFT: headline + ctas + live stat strip */}
            <div className="ez-hero-left">
              <div className="ez-eyebrow-pill">
                <span className="ez-pulse-dot" />
                THE PLATFORM LAYER BENEATH EVERY VERTICAL
              </div>

              <h1 className="ez-h1">
                <span className="grad-ink">Every brand.</span>
                <br />
                <span className="grad-ink">Every transaction.</span>{' '}
                <br />
                <span className="grad-navy">One platform.</span>
              </h1>

              <p className="ez-hero-sub">
                <strong>EazePay is the orchestration layer underneath MedPay, TradePay, CoachPay and every future vertical.</strong>{' '}
                One API for processing, financing, settlement and agents. Soft-pull pre-qual in under
                2 seconds. Parallel waterfall across 52 lenders. Funds settle merchant-direct in
                48–72 hours. The rail every vertical runs on.
              </p>

              <div className="ez-hero-ctas">
                <a href="/eazepay/start" className="btn-primary-navy lg">
                  Start orchestrating
                  <Icon.Arrow />
                </a>
                <a href="#how" className="btn-ghost-navy lg">
                  Book a 20-min walkthrough
                </a>
              </div>

              {/* POWERS credit strip — the three live vertical brands that
                  prove the platform works across categories. Inline SVG marks
                  per brand, NOT emojis. Kept compact so it sits under the CTAs
                  without crowding the trust line. */}
              <div className="ez-powers">
                <span className="ez-powers-label">Brands running on EazePay today</span>
                <div className="ez-powers-marks" aria-label="Brands running on EazePay">
                  <span className="ez-powers-mark">
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden>
                      <path d="M12 5v14M5 12h14" stroke="#0369A1" strokeWidth="2.4" strokeLinecap="round" />
                    </svg>
                    MedPay
                  </span>
                  <span className="ez-powers-dot" aria-hidden>·</span>
                  <span className="ez-powers-mark">
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden>
                      <path d="M4 14L9 6h6l5 8M7 14l5 6 5-6" stroke="#0369A1" strokeWidth="1.8" strokeLinejoin="round" strokeLinecap="round" />
                    </svg>
                    TradePay
                  </span>
                  <span className="ez-powers-dot" aria-hidden>·</span>
                  <span className="ez-powers-mark">
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden>
                      <path d="M3 9l9-5 9 5-9 5-9-5z" stroke="#0369A1" strokeWidth="1.6" strokeLinejoin="round" />
                      <path d="M7 12v4c0 1 2.2 2 5 2s5-1 5-2v-4" stroke="#0369A1" strokeWidth="1.6" strokeLinecap="round" />
                    </svg>
                    CoachPay
                  </span>
                </div>
              </div>

              {/* Trust + pricing micro-line */}
              <div className="ez-hero-trust">
                <span className="ez-hero-trust-item">
                  <Icon.Shield /> NMLS&nbsp;#2456701
                </span>
                <span className="ez-hero-trust-dot" aria-hidden>
                  ·
                </span>
                <span className="ez-hero-trust-item">SOC 2 Type II · PCI-DSS L1</span>
                <span className="ez-hero-trust-dot" aria-hidden>
                  ·
                </span>
                <span className="ez-hero-trust-item">% of funded volume only · no monthly fee</span>
              </div>

              {/* live financing strip */}
              <div className="ez-hero-strip">
                <div>
                  <div className="strip-val extrude">
                    $240<span className="strip-unit">M+</span>
                  </div>
                  <div className="strip-label">Orchestrated to date</div>
                </div>
                <div>
                  <div className="strip-val extrude">
                    52<span className="strip-unit"></span>
                  </div>
                  <div className="strip-label">Lenders in marketplace</div>
                </div>
                <div>
                  <div className="strip-val extrude">
                    {decisionMs.toFixed(1)}
                    <span className="strip-unit">s</span>
                  </div>
                  <div className="strip-label">
                    Avg decision time
                    <span className="strip-live">
                      <span className="strip-live-dot" /> live
                    </span>
                  </div>
                </div>
                <div>
                  <div className="strip-val extrude">
                    99.8<span className="strip-unit">%</span>
                  </div>
                  <div className="strip-label">Uptime SLA · audited</div>
                </div>
              </div>
            </div>

            {/* RIGHT: perspective card stack + chips + ambient particles */}
            <div className="ez-hero-right">
              <div className="ez-hero-stage">
                {/* halo */}
                <div className="ez-halo parallax-fast" aria-hidden />
                {/* pixel grid behind card */}
                <div className="ez-pixel-grid" aria-hidden>
                  {Array.from({ length: 192 }).map((_, i) => (
                    <span
                      key={i}
                      className={`px ${[7, 18, 33, 47, 62, 81, 102, 119, 138, 155, 171].includes(i) ? 'fired' : ''}`}
                    />
                  ))}
                </div>

                {/* 3D perspective stack: 2 ghost cards behind the primary */}
                <div className="ez-stack-perspective">
                  <div className="ez-stack-ghost ghost-2" aria-hidden>
                    <div className="ghost-line w70" />
                    <div className="ghost-line w50" />
                    <div className="ghost-line w90" />
                    <div className="ghost-line w40" />
                  </div>
                  <div className="ez-stack-ghost ghost-1" aria-hidden>
                    <div className="ghost-line w60" />
                    <div className="ghost-line w80" />
                    <div className="ghost-line w45" />
                    <div className="ghost-line w70" />
                  </div>

                  {/* primary offer card — perspective tilt */}
                  <div className="ez-offer-card glass-navy-hi reveal">
                    <div className="ez-offer-head">
                      <div className="ez-offer-tag">
                        <span className="ez-pulse-dot" />
                        TRANSACTION ACCEPTED
                      </div>
                      <div className="ez-offer-id">TX #84221-09</div>
                    </div>
                    <div className="ez-offer-title">Merchant · Atlas HVAC · TX</div>
                    <div className="ez-offer-amount">
                      $4,820
                      <span className="ez-offer-amount-sub">.00 USD</span>
                    </div>

                    <div className="ez-offer-row">
                      <div>
                        <div className="ez-offer-row-k">Decision</div>
                        <div className="ez-offer-row-v">
                          1.4<span className="dim">s</span>
                        </div>
                      </div>
                      <div>
                        <div className="ez-offer-row-k">Lender</div>
                        <div className="ez-offer-row-v sm">Cross River Bank</div>
                      </div>
                      <div>
                        <div className="ez-offer-row-k">Settlement</div>
                        <div className="ez-offer-row-v sm">T+2 · direct</div>
                      </div>
                    </div>

                    <div className="ez-offer-bar">
                      <div className="ez-offer-bar-track">
                        <div className="ez-offer-bar-fill" />
                      </div>
                      <div className="ez-offer-bar-stages">
                        <span className="on">Prequal</span>
                        <span className="on">Quote</span>
                        <span className="on">Offer</span>
                        <span className="on">Accept</span>
                        <span className="cur">Payout</span>
                      </div>
                    </div>

                    <button className="ez-offer-cta" type="button">
                      Approve $25,000 offer
                      <Icon.Arrow />
                    </button>

                    <div className="ez-offer-foot">
                      <span>
                        <Icon.Shield /> Soft pull · 0 credit impact
                      </span>
                      <span>
                        <Icon.Bolt /> Merchant-direct · 48–72hr
                      </span>
                    </div>
                  </div>
                </div>

                {/* floating data chips */}
                {HERO_CHIPS.map((c, i) => (
                  <div
                    key={i}
                    className="ez-chip"
                    style={{
                      top: c.top,
                      bottom: c.bottom,
                      left: c.left,
                      right: c.right,
                      animationDelay: c.delay,
                      ['--chip-rot' as string]: c.rotate,
                    } as React.CSSProperties}
                  >
                    <span className="ez-chip-k">{c.k}</span>
                    <span className="ez-chip-v">{c.v}</span>
                  </div>
                ))}
              </div>
            </div>
          </div>

          {/* ============================== TICKER ============================== */}
          <div className="ez-ticker reveal" id="ticker">
            {TICKER.map((t, i) => (
              <div key={i} className="ez-ticker-cell">
                <div className="ez-ticker-val extrude">{t.value}</div>
                <div className="ez-ticker-lab">{t.label}</div>
                <div className="ez-ticker-delta">
                  <span className="delta-dot" /> {t.delta}
                </div>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* ============================== PROBLEM ============================== */}
      <section className="ez-problem" id="problem">
        <div className="ez-container">
          <div className="ez-section-head reveal" style={{ maxWidth: '820px' }}>
            <div className="ez-section-tag dark">01 · THE STITCHED STACK</div>
            <h2 className="ez-h2 light">
              You're already running <em>four vendors at the seam:</em> a processor, a financing
              partner, an AI bolt-on, and an attribution patch.{' '}
              <span className="grad-text-warning">The seam is where revenue leaks.</span>
            </h2>
            <p className="ez-section-body light">
              Every contract negotiated separately. Every webhook reconciled by hand. Every soft-pull
              routed to a single lender that says no. Every funded loan held by an intermediary while
              your cash position waits. EazePay collapses the seam into one orchestration layer with
              one ledger of truth.
            </p>
          </div>

          <div className="ez-compare reveal">
            <div className="ez-compare-card ez-compare-quo">
              <div className="ez-compare-eyebrow muted">STATUS QUO · STITCHED STACK</div>
              <ul className="ez-compare-list">
                {STITCHED_STACK.map((row, i) => (
                  <li key={i}>
                    <span className="ez-compare-stat muted">{row.stat}</span>
                    <span className="ez-compare-label">{row.label}</span>
                  </li>
                ))}
              </ul>
              <div className="ez-compare-foot muted">4 vendors · 5–10 day reconciliation lag</div>
            </div>

            <div className="ez-compare-divider" aria-hidden>
              <span>vs</span>
            </div>

            <div className="ez-compare-card ez-compare-ez">
              <div className="ez-compare-eyebrow">WITH EAZEPAY · ONE PLATFORM</div>
              <ul className="ez-compare-list">
                {WITH_EAZEPAY.map((row, i) => (
                  <li key={i}>
                    <span className="ez-compare-stat">{row.stat}</span>
                    <span className="ez-compare-label light">{row.label}</span>
                  </li>
                ))}
              </ul>
              <div className="ez-compare-foot light">1 platform · daily close · audited</div>
            </div>
          </div>
        </div>
      </section>

      {/* ============================== WATERFALL ============================== */}
      <section className="ez-waterfall" id="how">
        <div className="ez-container">
          <div className="ez-section-head reveal" style={{ maxWidth: '820px' }}>
            <div className="ez-section-tag">02 · HOW IT WORKS</div>
            <h2 className="ez-h2">
              <span className="grad-ink">Smart routing.</span>
              <br />
              <span className="grad-navy">Every lead lands in the right funnel.</span>
            </h2>
            <p className="ez-section-body">
              EazePay&rsquo;s intake layer checks every lead in real time &mdash; intent, ticket
              size, traffic source &mdash; then routes into the funnel that&rsquo;s built to convert
              that profile. High-ticket gets a VSL into a sales-team call. Low-ticket gets a VSL
              into an SLO, an instant offer, or a warm-call path. You define the funnels; we route
              the leads.
            </p>
          </div>

          {/* ===== LIVE SMART-ROUTING TREE ===== */}
          {/* Real-time marketing routing visualization. Generic inbound leads
              flow through a 2-stage pipeline (LEAD IN → SMART CHECK), then
              branch BINARY into one of two VSL nodes (high-ticket vs
              low-ticket). The high-ticket VSL resolves into a single premium
              call leaf. The low-ticket VSL fans out TERNARY into SLO,
              low-ticket offer, or a standard book-a-call. Four leaves total.
              CSS keyframes drive the chip motion; React state drives the
              rolling counters. Tilted on X for 3D depth, chips translated on
              Z to float above the tree base. prefers-reduced-motion falls
              back to a static parked layout.

              Coordinate map (viewBox 1200 × 460):
                LEAD IN box        ≈ x  90,  y 230
                SMART CHECK box    ≈ x 290,  y 230
                HIGH-TICKET VSL    ≈ x 580,  y 110
                LOW-TICKET VSL     ≈ x 580,  y 350
                BOOK A CALL · PREM ≈ x 920,  y 110  (single leaf, upper)
                SLO leaf           ≈ x 920,  y 270
                LOW-TICKET OFFER   ≈ x 920,  y 350
                BOOK A CALL · STD  ≈ x 920,  y 430

              Upper branch uses thicker stroke (premium feel). Lower branch
              uses thinner multi-stroke fan (3 outcomes, more spread). */}
          <div className="ez-funnel-wrap reveal">
            <div className="ez-funnel-head">
              <div className="ez-funnel-eyebrow">
                <span className="ez-pulse-dot" />
                LIVE · ORCHESTRATION IN REAL TIME
              </div>
              <div className="ez-funnel-counter">
                <span className="ez-funnel-counter-k">Leads routed · last 60s</span>
                <span className="ez-funnel-counter-v">{processedCount}</span>
              </div>
            </div>

            <div className="ez-funnel-stage">
              <div className="ez-funnel-board">
                {/* SVG layer: tree edges connecting parents → children.
                    Upper branch (single premium path) gets a thicker stroke.
                    Lower branch fans into 3 thinner edges. */}
                <svg
                  className="ez-funnel-svg"
                  viewBox="0 0 1200 460"
                  preserveAspectRatio="none"
                  aria-hidden
                >
                  <defs>
                    <linearGradient id="funnelEdgePremium" x1="0" y1="0" x2="1" y2="0">
                      <stop offset="0%" stopColor="#BAE6FD" stopOpacity="0.55" />
                      <stop offset="55%" stopColor="#0EA5E9" stopOpacity="0.7" />
                      <stop offset="100%" stopColor="#0A1F44" stopOpacity="0.85" />
                    </linearGradient>
                    <linearGradient id="funnelEdgeStd" x1="0" y1="0" x2="1" y2="0">
                      <stop offset="0%" stopColor="#BAE6FD" stopOpacity="0.45" />
                      <stop offset="100%" stopColor="#1E3A8A" stopOpacity="0.65" />
                    </linearGradient>
                    <linearGradient id="funnelEdgeFan" x1="0" y1="0" x2="1" y2="0">
                      <stop offset="0%" stopColor="#38BDF8" stopOpacity="0.4" />
                      <stop offset="100%" stopColor="#0369A1" stopOpacity="0.55" />
                    </linearGradient>
                    <filter id="funnelGlow" x="-10%" y="-10%" width="120%" height="120%">
                      <feGaussianBlur stdDeviation="4" result="blur" />
                      <feMerge>
                        <feMergeNode in="blur" />
                        <feMergeNode in="SourceGraphic" />
                      </feMerge>
                    </filter>
                  </defs>

                  {/* Pipeline edge: LEAD IN → SMART CHECK (linear, on-center) */}
                  <path
                    d="M 160 230 L 220 230"
                    stroke="url(#funnelEdgeStd)"
                    strokeWidth="2.4"
                    fill="none"
                    strokeLinecap="round"
                    filter="url(#funnelGlow)"
                  />

                  {/* Binary fork from SMART CHECK → upper (HIGH-TICKET VSL) +
                      lower (LOW-TICKET VSL). Cubic beziers for the curve. */}
                  <path
                    d="M 360 230 C 460 230, 470 110, 520 110"
                    stroke="url(#funnelEdgePremium)"
                    strokeWidth="3.2"
                    fill="none"
                    strokeLinecap="round"
                    filter="url(#funnelGlow)"
                    className="ez-funnel-edge edge-premium"
                  />
                  <path
                    d="M 360 230 C 460 230, 470 350, 520 350"
                    stroke="url(#funnelEdgeStd)"
                    strokeWidth="2.2"
                    fill="none"
                    strokeLinecap="round"
                    filter="url(#funnelGlow)"
                    className="ez-funnel-edge edge-std"
                  />

                  {/* Upper branch single leaf: HIGH-TICKET VSL → BOOK A CALL · PREMIUM
                      Thick stroke, on-center, no fan — visually conveys "clean / premium". */}
                  <path
                    d="M 660 110 L 860 110"
                    stroke="url(#funnelEdgePremium)"
                    strokeWidth="3.2"
                    fill="none"
                    strokeLinecap="round"
                    filter="url(#funnelGlow)"
                    className="ez-funnel-edge edge-premium-leaf"
                  />

                  {/* Lower branch ternary fan: LOW-TICKET VSL → 3 leaves.
                      Thinner strokes, dashed, animated dash-flow — visually
                      conveys "fan of options, busy mid-funnel". */}
                  <path
                    d="M 660 350 C 740 350, 780 270, 860 270"
                    stroke="url(#funnelEdgeFan)"
                    strokeWidth="1.6"
                    fill="none"
                    strokeLinecap="round"
                    strokeDasharray="3 5"
                    className="ez-funnel-edge edge-fan ez-funnel-lane-path"
                  />
                  <path
                    d="M 660 350 L 860 350"
                    stroke="url(#funnelEdgeFan)"
                    strokeWidth="1.6"
                    fill="none"
                    strokeLinecap="round"
                    strokeDasharray="3 5"
                    className="ez-funnel-edge edge-fan ez-funnel-lane-path"
                  />
                  <path
                    d="M 660 350 C 740 350, 780 430, 860 430"
                    stroke="url(#funnelEdgeFan)"
                    strokeWidth="1.6"
                    fill="none"
                    strokeLinecap="round"
                    strokeDasharray="3 5"
                    className="ez-funnel-edge edge-fan ez-funnel-lane-path"
                  />
                </svg>

                {/* Pipeline stage boxes — LEAD IN + SMART CHECK */}
                <div className="ez-funnel-stages">
                  {FUNNEL_STAGES.map((s, idx) => (
                    <div
                      key={s.code}
                      className={`ez-funnel-stage-box ${idx === activeStage ? 'is-pulsing' : ''}`}
                      style={{
                        ['--stage-idx' as string]: String(idx),
                      } as React.CSSProperties}
                    >
                      <div className="ez-funnel-stage-code">{s.code}</div>
                      <div className="ez-funnel-stage-label">{s.label}</div>
                      <div className="ez-funnel-stage-sub">{s.sub}</div>
                    </div>
                  ))}
                </div>

                {/* Binary VSL branch nodes — upper (high-ticket) + lower (low-ticket) */}
                <div className="ez-funnel-vsls">
                  {FUNNEL_VSL.map((v, idx) => (
                    <div
                      key={v.key}
                      className={`ez-funnel-vsl-box vsl-${v.key} ${
                        activeStage === idx + 2 ? 'is-pulsing' : ''
                      }`}
                    >
                      <div className="ez-funnel-vsl-code">{v.code}</div>
                      <div className="ez-funnel-vsl-label">{v.label}</div>
                      <div className="ez-funnel-vsl-sub">{v.sub}</div>
                    </div>
                  ))}
                </div>

                {/* Outcome leaves on the right edge. Upper leaf (premium call)
                    is positioned aligned with HIGH-TICKET VSL; the 3 lower
                    leaves fan out from LOW-TICKET VSL. */}
                <div className="ez-funnel-outcomes">
                  {FUNNEL_OUTCOMES.map((o) => (
                    <div key={o.key} className={`ez-funnel-outcome outcome-${o.key}`}>
                      <div className="ez-funnel-outcome-head">
                        <span className="ez-funnel-outcome-dot" />
                        <span className="ez-funnel-outcome-label">{o.label}</span>
                      </div>
                      <div className="ez-funnel-outcome-row">
                        <span className="ez-funnel-outcome-sub">{o.sub}</span>
                        <span className="ez-funnel-outcome-count">{outcomeTally[o.key]}</span>
                      </div>
                    </div>
                  ))}
                </div>

                {/* Lead chips animating through the tree. The path-* class
                    drives the chip's branching trajectory via CSS keyframes —
                    high-call goes upper, low-* all go lower then fan to the
                    correct leaf. */}
                <div className="ez-funnel-chips" aria-hidden>
                  {LIVE_LEADS.map((lead) => (
                    <div
                      key={lead.id}
                      className={`ez-funnel-chip intent-${lead.intent} path-${lead.path}`}
                      style={{
                        animationDelay: lead.delay,
                      }}
                    >
                      <span className={`ez-funnel-chip-intent intent-dot-${lead.intent}`} aria-hidden />
                      <span className="ez-funnel-chip-id">{lead.id}</span>
                      <span className="ez-funnel-chip-amt">{lead.amount}</span>
                    </div>
                  ))}
                </div>
              </div>

              {/* Footer legend — intent signals + tagline */}
              <div className="ez-funnel-legend">
                <span className="ez-funnel-legend-item">
                  <span className="ez-funnel-legend-dot dot-hot" />
                  Hot
                </span>
                <span className="ez-funnel-legend-item">
                  <span className="ez-funnel-legend-dot dot-warm" />
                  Warm
                </span>
                <span className="ez-funnel-legend-item">
                  <span className="ez-funnel-legend-dot dot-cold" />
                  Cold
                </span>
                <span className="ez-funnel-legend-sep" aria-hidden>
                  ·
                </span>
                <span className="ez-funnel-legend-note">
                  Smart routing checks intent + ticket size, then drops every lead into the funnel
                  that converts them. EazePay runs the rail, your offers run on top.
                </span>
              </div>
            </div>
          </div>

          <div className="ez-waterfall-diagram reveal">
            {/* SVG flow with curved connectors */}
            <svg
              viewBox="0 0 1200 360"
              className="ez-waterfall-svg"
              preserveAspectRatio="xMidYMid meet"
              aria-hidden
            >
              <defs>
                <linearGradient id="flowline" x1="0" y1="0" x2="1" y2="0">
                  <stop offset="0%" stopColor="#38BDF8" stopOpacity="0.05" />
                  <stop offset="20%" stopColor="#38BDF8" stopOpacity="0.6" />
                  <stop offset="50%" stopColor="#1E3A8A" stopOpacity="0.85" />
                  <stop offset="80%" stopColor="#0EA5E9" stopOpacity="0.6" />
                  <stop offset="100%" stopColor="#38BDF8" stopOpacity="0.05" />
                </linearGradient>
                <linearGradient id="nodeFill" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor="#FFFFFF" />
                  <stop offset="100%" stopColor="#F0F9FF" />
                </linearGradient>
                <filter id="nodeshadow" x="-20%" y="-20%" width="140%" height="140%">
                  <feDropShadow
                    dx="0"
                    dy="6"
                    stdDeviation="10"
                    floodColor="#1E3A8A"
                    floodOpacity="0.18"
                  />
                </filter>
              </defs>

              {/* main flowline: curved */}
              <path
                d="M 80 200 C 220 60, 360 320, 500 180 S 780 60, 920 200 S 1100 320, 1180 200"
                fill="none"
                stroke="url(#flowline)"
                strokeWidth="3"
                strokeLinecap="round"
                className="ez-flowline"
              />
              <path
                d="M 80 200 C 220 60, 360 320, 500 180 S 780 60, 920 200 S 1100 320, 1180 200"
                fill="none"
                stroke="#38BDF8"
                strokeOpacity="0.0"
                strokeWidth="14"
                strokeLinecap="round"
                className="ez-flowline-glow"
              />
              {/* travelling pulse dot */}
              <circle r="6" fill="#1E3A8A" className="ez-flowpulse">
                <animateMotion
                  dur="6s"
                  repeatCount="indefinite"
                  path="M 80 200 C 220 60, 360 320, 500 180 S 780 60, 920 200 S 1100 320, 1180 200"
                />
              </circle>
            </svg>

            {/* the five stage nodes positioned over the SVG */}
            <div className="ez-stages-row">
              {STAGES.map((s, idx) => (
                <div
                  key={s.n}
                  className="ez-stage-node reveal stage-flip"
                  style={{ transitionDelay: `${idx * 80}ms` }}
                >
                  <div className="ez-stage-num">{s.n}</div>
                  <div className="ez-stage-card tilt-card">
                    <div className="ez-stage-stage">{s.stage}</div>
                    <div className="ez-stage-title">{s.title}</div>
                    <div className="ez-stage-metric">{s.metric}</div>
                    <div className="ez-stage-body">{s.body}</div>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      </section>

      {/* ============================== AGENTIC LAYER ============================== */}
      <section className="ez-agents" id="agents">
        <div className="absolute inset-0 ambient-grid-navy" aria-hidden />
        <div className="ez-container">
          <div className="ez-section-head reveal" style={{ maxWidth: '880px' }}>
            <div className="ez-section-tag">03 · THE AGENTIC LAYER</div>
            <h2 className="ez-h2">
              <span className="grad-ink">Seven agents running every transaction</span>
              <br />
              <span className="grad-navy">application to attribution · 24/7.</span>
            </h2>
            <p className="ez-section-body">
              Each agent has a defined role, a defined scope, and a measurable output. They work on
              the financial data, not on the phone. They don't replace your team; they replace the
              manual intake reviews, the enrichment vendor sprawl, the lender-routing back-and-forth,
              the failed-ACH chase, and the broken pixel feedback loop your ad account is starving
              on. Every action is logged, explainable, and FCRA-aware.
            </p>
          </div>

          <div className="ez-agents-grid reveal">
            {AGENTS.map((a) => {
              const AgentIco = AGENT_ICON_MAP[a.iconKey];
              const isEcho = a.iconKey === 'echo';
              const spanClass = `span-${a.span}`;
              return (
                <article
                  key={a.code}
                  className={`ez-agent-card glass-navy tilt-card ${spanClass} ${isEcho ? 'is-wide is-echo' : ''}`}
                >
                  {isEcho ? (
                    <div className="ez-agent-echo-grid">
                      <div className="ez-agent-echo-left">
                        <div className="ez-agent-head">
                          <div className="ez-agent-head-left">
                            <div className="ez-agent-icon glass-navy-hi">
                              <span className="ez-agent-pulse" />
                              <AgentIco />
                            </div>
                            <div className="ez-agent-titlewrap">
                              <div className="ez-agent-eyebrow">Agent {a.n}</div>
                              <h3 className="ez-agent-titlerow">
                                <span className="ez-agent-code">{a.code}</span>
                                <span className="ez-agent-role"> · {a.role}</span>
                              </h3>
                            </div>
                          </div>
                          <div className={`ez-agent-status status-${a.status.toLowerCase()}`}>
                            <span className="ez-agent-status-dot" />
                            {a.status}
                          </div>
                        </div>
                        <p className="ez-agent-desc">{a.description}</p>
                        <div className="ez-agent-lastaction">
                          <span className="ez-agent-lastaction-k">last action:</span> {a.lastAction}
                        </div>
                      </div>
                      <div className="ez-agent-echo-right">
                        <div className="ez-agents-stream glass-navy-hi">
                          <div className="ez-agents-stream-head">
                            <span className="ez-agents-stream-eyebrow">
                              ECHO · live event stream
                            </span>
                            <span className="ez-agents-stream-meta">events/min · 142</span>
                          </div>
                          <div className="ez-agents-stream-list">
                            {ECHO_STREAM.map((e, i) => (
                              <div
                                key={i}
                                className={`ez-agents-stream-row ${e.muted ? 'is-muted' : ''} ${
                                  i === ECHO_STREAM.length - 1 ? 'is-last' : ''
                                }`}
                              >
                                <span className="ez-agents-stream-event">{e.event}</span>
                                <span className="ez-agents-stream-route">{e.route}</span>
                              </div>
                            ))}
                          </div>
                        </div>
                      </div>
                    </div>
                  ) : (
                    <>
                      <div className="ez-agent-head">
                        <div className="ez-agent-head-left">
                          <div className="ez-agent-icon glass-navy-hi">
                            <span className="ez-agent-pulse" />
                            <AgentIco />
                          </div>
                          <div className="ez-agent-titlewrap">
                            <div className="ez-agent-eyebrow">Agent {a.n}</div>
                            <h3 className="ez-agent-titlerow">
                              <span className="ez-agent-code">{a.code}</span>
                              <span className="ez-agent-role"> · {a.role}</span>
                            </h3>
                          </div>
                        </div>
                        <div className={`ez-agent-status status-${a.status.toLowerCase()}`}>
                          <span className="ez-agent-status-dot" />
                          {a.status}
                        </div>
                      </div>

                      <p className="ez-agent-desc">{a.description}</p>

                      {a.stats.length > 0 && (
                        <div
                          className="ez-agent-stats"
                          style={{ gridTemplateColumns: `repeat(${a.stats.length}, 1fr)` }}
                        >
                          {a.stats.map((s) => (
                            <div key={s.k} className="ez-agent-stat">
                              <div className="ez-agent-stat-label">{s.k}</div>
                              <div className="ez-agent-stat-value">{s.v}</div>
                            </div>
                          ))}
                        </div>
                      )}

                      <div className="ez-agent-lastaction">
                        <span className="ez-agent-lastaction-k">last action:</span> {a.lastAction}
                      </div>
                    </>
                  )}
                </article>
              );
            })}
          </div>

          <div className="ez-agents-coord reveal">
            <div className="ez-agents-coord-left">
              <div className="ez-agents-coord-icon">
                <Icon.Hub />
              </div>
              <div>
                <div className="ez-agents-coord-eyebrow">Coordination layer</div>
                <div className="ez-agents-coord-title">
                  All seven agents share a common event bus, a shared memory store, and a unified
                  observability plane.
                </div>
              </div>
            </div>
            <a href="#cta" className="btn-ghost-navy ez-agents-coord-cta">
              See agents in action
              <Icon.Arrow />
            </a>
          </div>

          <div className="ez-agent-foot reveal">
            <Icon.Shield />
            <span>
              Every agent action is FCRA permissible-purpose-aware and logged to an immutable audit
              trail.
            </span>
          </div>
        </div>
      </section>

      {/* ============================== PILLARS ============================== */}
      <section className="ez-pillars" id="platform">
        <div className="ez-container">
          <div className="ez-section-head reveal" style={{ maxWidth: '880px' }}>
            <div className="ez-section-tag">04 · THE PLATFORM</div>
            <h2 className="ez-h2">
              <span className="grad-ink">Four pillars.</span>{' '}
              <span className="grad-navy">One orchestration platform.</span>
            </h2>
            <p className="ez-section-body">
              EazePay is the platform underneath MedPay, TradePay and CoachPay. Same orchestration,
              same agentic layer, same 52-lender marketplace, same settlement rail. The vertical
              brands are skinned go-to-market surfaces; EazePay is the enterprise contract.
            </p>
          </div>

          <div className="ez-pillars-grid">
            {PILLARS.map((p, idx) => (
              <article
                key={p.n}
                className={`ez-pillar-card tilt-card reveal ${idx === 1 ? 'is-marketplace' : ''}`}
                style={{ transitionDelay: `${idx * 70}ms` }}
              >
                <div className="ez-pillar-head">
                  <div className="ez-pillar-num">{p.n}</div>
                  <div className="ez-pillar-tag">{p.tag}</div>
                </div>
                <h3 className="ez-pillar-title">{p.title}</h3>
                <p className="ez-pillar-body">{p.body}</p>

                {/* Pillar 02 (MARKETPLACE) gets the lender fan-stack 3D effect */}
                {idx === 1 && (
                  <div className="ez-lender-fan" aria-hidden>
                    {LENDERS.map((l, i) => {
                      const mid = (LENDERS.length - 1) / 2;
                      const rot = ((i - mid) / mid) * 14; // -14deg to +14deg
                      const xOff = (i - mid) * 22;
                      const yOff = Math.abs(i - mid) * 6;
                      const z = -Math.abs(i - mid) * 8;
                      return (
                        <div
                          key={l.name}
                          className="ez-lender-card"
                          style={{
                            transform: `translate3d(${xOff}px, ${yOff}px, ${z}px) rotateZ(${rot}deg)`,
                            zIndex: 10 - Math.abs(i - mid),
                          }}
                        >
                          <div className="ez-lender-card-tier">{l.tier}</div>
                          <div className="ez-lender-card-name">{l.name}</div>
                          <div className="ez-lender-card-rate">from {l.rate} APR</div>
                        </div>
                      );
                    })}
                  </div>
                )}

                <ul className="ez-pillar-bullets">
                  {p.bullets.map((b, i) => (
                    <li key={i}>
                      <span className="ez-bullet-tick">
                        <Icon.Check />
                      </span>
                      {b}
                    </li>
                  ))}
                </ul>

                <div className="ez-pillar-metric">
                  <Icon.Bolt />
                  <span>{p.metric}</span>
                </div>
              </article>
            ))}
          </div>
        </div>
      </section>

      {/* ============================== INDUSTRIES STRIP ============================== */}
      <section className="ez-industries" id="industries">
        <div className="ez-container">
          <div className="ez-section-head reveal" style={{ maxWidth: '780px' }}>
            <div className="ez-section-tag">05 · PROOF · VERTICALS ON THE RAIL</div>
            <h2 className="ez-h2">
              <span className="grad-ink">Three live verticals.</span>{' '}
              <span className="grad-navy">All built on EazePay.</span>
            </h2>
            <p className="ez-section-body">
              MedPay, TradePay and CoachPay are proof the platform works across categories. Same
              orchestration, same agentic layer, same 52-lender marketplace, same merchant-direct
              settlement rail. The vertical brand is what the merchant sees; EazePay is the platform
              underneath. Plug in a new vertical and the rail is already live.
            </p>
          </div>

          <div className="ez-industries-grid reveal">
            {INDUSTRIES.map((ind) => (
              <a key={ind.name} href={ind.href} className="ez-industry-card tilt-card">
                <div className="ez-industry-head">
                  <div className="ez-industry-name">{ind.name}</div>
                  <div className="ez-industry-arrow" aria-hidden>
                    <Icon.Arrow />
                  </div>
                </div>
                <div className="ez-industry-desc">{ind.desc}</div>
                <div className="ez-industry-meta">
                  <span className="ez-industry-metric">{ind.metric}</span>
                  <span className="ez-industry-by">
                    <span className="ez-industry-by-dot" aria-hidden />
                    Built on EazePay
                  </span>
                </div>
              </a>
            ))}
          </div>
        </div>
      </section>

      {/* ============================== SYNERGY CALLOUT ============================== */}
      <section className="ez-synergy-band" id="marketplace">
        <div className="ez-container">
          <div className="ez-synergy reveal">
            <div className="ez-synergy-grid">
              <div className="ez-synergy-side">
                <div className="ez-synergy-eyebrow">
                  <Icon.Hub />
                  THE ORCHESTRATION × MARKETPLACE FLYWHEEL
                </div>
                <h3 className="ez-synergy-h">
                  <span className="grad-ink">Your processor.</span>{' '}
                  <span className="grad-navy">Your marketplace.</span>
                </h3>
                <div className="ez-synergy-pair">
                  <div className="ez-synergy-half">
                    <div className="ez-synergy-half-k">Processing</div>
                    <div className="ez-synergy-half-v">The card MID</div>
                  </div>
                  <div className="ez-synergy-x">&times;</div>
                  <div className="ez-synergy-half">
                    <div className="ez-synergy-half-k">Financing</div>
                    <div className="ez-synergy-half-v">52-lender marketplace</div>
                  </div>
                </div>
              </div>
              <div className="ez-synergy-body">
                <p>
                  EazePay holds the MID and the financing marketplace under one orchestration layer.
                  That means a soft-pull pre-qual at the POS can flow into a parallel 52-lender
                  waterfall in under 2 seconds, the consumer accepts the best offer, the lender
                  underwrites and disburses merchant-direct, and the platform reconciles the deal
                  back to the originating ad campaign — all on a single ledger of truth. The seam
                  between processing and financing is gone.
                </p>
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* ============================== PROOF STRIP ============================== */}
      {/* Four audited proof tiles replace the medpay-style ROI calculator. The
          parent-brand reader is a CFO / head of platform; they want defensible
          numbers, not a configurator. Each tile is dual-layer (foreground card
          translated on Z over a soft ghost) so the strip reads as a 3D row. */}
      <section className="ez-proof" id="proof">
        <div className="ez-container">
          <div className="ez-section-head reveal" style={{ maxWidth: '760px' }}>
            <div className="ez-section-tag">06 · THE NUMBERS</div>
            <h2 className="ez-h2">
              <span className="grad-ink">Audited platform metrics.</span>{' '}
              <span className="grad-navy">No marketing math.</span>
            </h2>
            <p className="ez-section-body">
              EazePay reports volume and decision metrics out of a single ledger. SOC 2 Type II
              audited annually. Every figure below is sourced from the platform&rsquo;s production
              audit log, not a slide deck.
            </p>
          </div>

          <div className="ez-proof-grid reveal">
            {PROOF.map((p, i) => (
              <div
                key={p.label}
                className="ez-proof-tile tilt-card"
                style={{ transitionDelay: `${i * 70}ms` }}
              >
                <div className="ez-proof-ghost" aria-hidden />
                <div className="ez-proof-body">
                  <div className="ez-proof-value extrude">
                    {p.value}
                    <span className="ez-proof-unit">{p.unit}</span>
                  </div>
                  <div className="ez-proof-label">{p.label}</div>
                  <div className="ez-proof-sub">{p.sub}</div>
                </div>
              </div>
            ))}
          </div>

          <div className="ez-proof-foot reveal">
            <Icon.Shield />
            <span>
              SOC 2 Type II audited. PCI-DSS Level 1. FCRA permissible-purpose enforced at the
              agent layer. Every soft-pull and every adverse-action notice logged to an immutable
              audit trail, exportable on request.
            </span>
          </div>
        </div>
      </section>

      {/* ============================== INTEGRATIONS MARQUEE ============================== */}
      <section className="ez-integrations">
        <div className="ez-container">
          <div className="ez-integrations-head reveal">
            <span className="ez-section-tag muted-tag">07 · BUILT ON RAILS YOU TRUST</span>
            <span className="ez-integrations-sub">
              Bank-grade partners. Direct integrations. No reseller mark-up.
            </span>
          </div>
          <div className="ez-marquee">
            <div className="ez-marquee-track">
              {INTEGRATIONS.concat(INTEGRATIONS).map((logo, i) => (
                <span key={i} className="ez-marquee-cell">
                  {logo}
                  <span className="ez-marquee-dot" aria-hidden>
                    ·
                  </span>
                </span>
              ))}
            </div>
          </div>
        </div>
      </section>

      {/* ============================== FAQ ============================== */}
      <section className="ez-faq" id="faq">
        <div className="ez-container">
          <div className="ez-faq-grid reveal">
            <div className="ez-faq-left">
              <div className="ez-section-tag">08 · ENTERPRISE FAQ</div>
              <h2 className="ez-h2 left">
                <span className="grad-ink">The six questions</span>
                <br />
                <span className="grad-navy">every CFO asks first.</span>
              </h2>
              <p className="ez-section-body" style={{ marginTop: '20px' }}>
                EazePay is the orchestration platform behind MedPay, TradePay and CoachPay. Here are
                the questions an enterprise buyer's CFO, head of finance or head of platform asks
                before they sign. Answered straight.
              </p>
              <a href="/eazepay/start" className="btn-primary-navy" style={{ marginTop: '28px' }}>
                Book a walkthrough
                <Icon.Arrow />
              </a>
            </div>
            <div className="ez-faq-list">
              {OBJECTIONS.map((o, i) => {
                const isOpen = openIdx === i;
                return (
                  <div key={i} className={`ez-faq-item ${isOpen ? 'is-open' : ''}`}>
                    <button
                      type="button"
                      className="ez-faq-q"
                      onClick={() => setOpenIdx(isOpen ? -1 : i)}
                      aria-expanded={isOpen}
                    >
                      <span>{o.q}</span>
                      <span className="ez-faq-toggle" aria-hidden>
                        {isOpen ? <Icon.Minus /> : <Icon.Plus />}
                      </span>
                    </button>
                    {isOpen && <div className="ez-faq-a">{o.a}</div>}
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      </section>

      {/* ============================== FINAL CTA ============================== */}
      <section className="ez-final" id="cta">
        <div className="absolute inset-0 ambient-mesh-final parallax-slow" aria-hidden />
        <div className="absolute inset-0 ambient-grid-navy" aria-hidden />
        <div className="ez-container relative">
          <div className="ez-final-inner reveal">
            <div className="ez-final-eyebrow">
              <span className="ez-pulse-dot" />
              READY · SANDBOX IS FREE · KYB CLEARS IN 60 SECONDS
            </div>
            <h2 className="ez-final-h">
              <span className="grad-ink">Start orchestrating.</span>
              <br />
              <span className="grad-navy">One platform. Every transaction.</span>
            </h2>
            <p className="ez-final-body">
              Book a 20-minute walkthrough or open a sandbox today. KYB clears in 60 seconds. First
              transaction routed in under <strong>2 seconds</strong>. Funds settle merchant-direct
              within <strong>48 to 72 hours</strong> of approval.
            </p>
            <div className="ez-final-ctas">
              <a href="/eazepay/start" className="btn-primary-navy xl">
                Start orchestrating
                <Icon.Arrow />
              </a>
              <a href="/eazepay/walkthrough" className="btn-ghost-navy xl">
                Book a 20-min walkthrough
              </a>
            </div>
            <div className="ez-final-foot">
              No credit card · sandbox is unlimited · hands-on migration if you have a current
              processor or financing partner.
            </div>
          </div>
        </div>
      </section>

      {/* ============================== FOOTER ============================== */}
      <footer className="ez-footer">
        <div className="ez-container">
          <div className="ez-footer-inner">
            <div className="ez-footer-brand">
              <span className="ez-brand-mark sm">
                <Icon.Logo />
              </span>
              <span className="ez-footer-word">EazePay</span>
              <span className="ez-footer-by">orchestration platform</span>
            </div>
            <div className="ez-footer-badges" aria-label="Compliance badges">
              <span className="ez-footer-badge">
                <Icon.Shield /> SOC 2 Type II
              </span>
              <span className="ez-footer-badge">
                <Icon.Shield /> PCI-DSS Level 1
              </span>
              <span className="ez-footer-badge">
                <Icon.Shield /> FCRA-aware
              </span>
              <a
                className="ez-footer-badge link"
                href="https://nmlsconsumeraccess.org/"
                target="_blank"
                rel="noreferrer noopener"
              >
                NMLS #2456701
              </a>
            </div>
            <div className="ez-footer-links">
              <a href="/legal/privacy">Privacy</a>
              <a href="/legal/terms">Terms</a>
              <a href="/legal/disclosures">Disclosures</a>
              <a href="/legal/licenses">Licenses</a>
            </div>
            <div className="ez-footer-copy">© 2026 EazePay</div>
          </div>
        </div>
      </footer>
    </div>
  );
}

/* ----------------------------- styles ---------------------------- */

const CSS = `
:root {
  --ez-deep:      #0A1F44;
  --ez-navy:      #1E3A8A;
  --ez-navy-2:    #0369A1;
  --ez-blue:      #0EA5E9;
  --ez-blue-2:    #38BDF8;
  --ez-sky:       #BAE6FD;
  --ez-ice:       #F0F9FF;
  --ez-paper:     #F8FAFC;
  --ez-white:     #FFFFFF;
  --ez-ink:       #0F172A;
  --ez-ink-2:     #1E293B;
  --ez-mute:      #475569;
  --ez-mute-2:    #64748B;
  --ez-faint:     #94A3B8;
  --ez-line:        rgba(14, 165, 233, 0.12);
  --ez-line-strong: rgba(14, 165, 233, 0.20);
}

.eazepay-root {
  background: linear-gradient(180deg, #F0F9FF 0%, #FFFFFF 28%, #F8FAFC 62%, #FFFFFF 100%);
  color: var(--ez-ink);
  font-family: inherit;
  -webkit-font-smoothing: antialiased;
  overflow-x: hidden;
  min-height: 100vh;
}
.eazepay-root * { box-sizing: border-box; }
.eazepay-root a { color: inherit; text-decoration: none; }
.eazepay-root button { font-family: inherit; cursor: pointer; }

.ez-container {
  max-width: 1280px;
  margin: 0 auto;
  padding: 0 32px;
  width: 100%;
  position: relative;
}

/* ============== AMBIENT BACKGROUNDS ============== */
.ambient-mesh {
  background:
    radial-gradient(ellipse 80% 60% at 50% 0%, rgba(14, 165, 233, 0.32), transparent 60%),
    radial-gradient(ellipse 60% 50% at 80% 70%, rgba(30, 58, 138, 0.22), transparent 60%),
    radial-gradient(ellipse 50% 40% at 15% 60%, rgba(186, 230, 253, 0.65), transparent 60%);
  pointer-events: none;
}
.ambient-mesh-final {
  background:
    radial-gradient(ellipse 70% 70% at 50% 0%, rgba(30, 58, 138, 0.28), transparent 60%),
    radial-gradient(ellipse 50% 60% at 80% 80%, rgba(56, 189, 248, 0.22), transparent 60%);
  pointer-events: none;
}
.ambient-grid-navy {
  background-image:
    linear-gradient(rgba(30, 58, 138, 0.05) 1px, transparent 1px),
    linear-gradient(90deg, rgba(30, 58, 138, 0.05) 1px, transparent 1px);
  background-size: 56px 56px;
  mask-image: radial-gradient(ellipse at center, black 40%, transparent 80%);
  pointer-events: none;
}
.noise { position: relative; }
.noise::before {
  content: "";
  position: absolute; inset: 0;
  background-image: url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='160' height='160'><filter id='n'><feTurbulence type='fractalNoise' baseFrequency='0.9' numOctaves='2'/><feColorMatrix values='0 0 0 0 0.06  0 0 0 0 0.12  0 0 0 0 0.28  0 0 0 0.03 0'/></filter><rect width='100%' height='100%' filter='url(%23n)'/></svg>");
  opacity: 0.55; pointer-events: none; mix-blend-mode: multiply;
}

/* parallax — bound via --scroll-y custom property written by useParallax */
.parallax-slow {
  transform: translate3d(0, calc(var(--scroll-y, 0) * -0.06px), 0);
  will-change: transform;
}
.parallax-fast {
  transform: translate3d(0, calc(var(--scroll-y, 0) * -0.18px), 0);
  will-change: transform;
}

/* ============== GLASS (multi-layer 3D elevation) ============== */
.glass-navy {
  background: linear-gradient(180deg, rgba(255,255,255,0.88) 0%, rgba(240,249,255,0.78) 100%);
  border: 1px solid var(--ez-line);
  backdrop-filter: blur(14px);
  -webkit-backdrop-filter: blur(14px);
  box-shadow:
    0 20px 60px -20px rgba(30, 58, 138, 0.18),
    0 8px 18px -10px rgba(14, 165, 233, 0.12),
    inset 0 1px 0 rgba(255,255,255,0.7);
}
.glass-navy-hi {
  background: linear-gradient(180deg, rgba(255,255,255,0.96) 0%, rgba(248,250,252,0.92) 100%);
  border: 1px solid var(--ez-line-strong);
  backdrop-filter: blur(20px);
  -webkit-backdrop-filter: blur(20px);
  box-shadow:
    0 30px 80px -30px rgba(30, 58, 138, 0.32),
    0 12px 28px -12px rgba(14, 165, 233, 0.18),
    inset 0 1px 0 rgba(255,255,255,0.85);
}

/* tilt-on-hover, enterprise-restrained (perspective-based) */
.tilt-card {
  transform-style: preserve-3d;
  transition: transform .35s cubic-bezier(.2,.7,.2,1), box-shadow .35s ease, border-color .35s ease;
  will-change: transform;
}
.tilt-card:hover {
  transform: perspective(1000px) rotateY(2deg) rotateX(-2deg) translateZ(8px) translateY(-2px);
  box-shadow:
    0 38px 90px -30px rgba(30, 58, 138, 0.38),
    0 16px 36px -16px rgba(14, 165, 233, 0.24),
    inset 0 1px 0 rgba(255,255,255,0.9);
}
@media (prefers-reduced-motion: reduce) {
  .tilt-card:hover { transform: translateY(-2px); }
}

/* 3D extruded numbers (subtle multi-layer text-shadow) */
.extrude {
  text-shadow:
    0 1px 0 #c8dff0,
    0 2px 0 #b8d4ea,
    0 3px 0 #a8c9e4,
    0 4px 0 #98bedd,
    0 5px 0 #88b3d7,
    0 8px 24px rgba(30, 58, 138, 0.15);
}

/* ============== BUTTONS ============== */
.btn-primary-navy {
  display: inline-flex; align-items: center; gap: 8px;
  padding: 10px 18px;
  border-radius: 12px;
  font-weight: 600;
  font-size: 14px;
  color: #fff;
  background: linear-gradient(180deg, var(--ez-navy-2) 0%, var(--ez-navy) 100%);
  box-shadow:
    0 10px 30px -10px rgba(30, 58, 138, 0.55),
    inset 0 -2px 0 rgba(0,0,0,0.10),
    inset 0 1px 0 rgba(255,255,255,0.22);
  transition: transform .15s ease, box-shadow .15s ease;
  border: none;
}
.btn-primary-navy:hover {
  transform: translateY(-1px);
  box-shadow:
    0 18px 44px -12px rgba(30, 58, 138, 0.65),
    inset 0 -2px 0 rgba(0,0,0,0.12),
    inset 0 1px 0 rgba(255,255,255,0.28);
}
.btn-primary-navy.lg { padding: 14px 22px; font-size: 15px; border-radius: 14px; }
.btn-primary-navy.xl { padding: 16px 26px; font-size: 16px; border-radius: 14px; }
.btn-primary-navy.full { width: 100%; justify-content: center; }

.btn-ghost-navy {
  display: inline-flex; align-items: center; gap: 8px;
  padding: 10px 18px;
  border-radius: 12px;
  font-weight: 600;
  font-size: 14px;
  color: var(--ez-navy);
  background: rgba(255,255,255,0.62);
  border: 1px solid var(--ez-line-strong);
  transition: border-color .15s ease, background .15s ease, transform .15s ease;
}
.btn-ghost-navy:hover {
  border-color: var(--ez-navy);
  background: rgba(255,255,255,0.92);
  transform: translateY(-1px);
}
.btn-ghost-navy.lg { padding: 14px 22px; font-size: 15px; border-radius: 14px; }
.btn-ghost-navy.xl { padding: 16px 26px; font-size: 16px; border-radius: 14px; }

/* ============== NAV ============== */
.ez-nav {
  position: fixed; top: 0; left: 0; right: 0; z-index: 50;
  transition: padding 0.25s ease;
  padding: 16px 0;
}
.ez-nav.is-scrolled { padding: 8px 0; }
.ez-nav-inner {
  max-width: 1280px; margin: 0 auto;
  padding: 12px 20px;
  background: linear-gradient(180deg, rgba(255,255,255,0.92) 0%, rgba(240,249,255,0.78) 100%);
  backdrop-filter: blur(16px); -webkit-backdrop-filter: blur(16px);
  border: 1px solid var(--ez-line);
  border-radius: 18px;
  display: flex; align-items: center; justify-content: space-between;
  box-shadow:
    0 20px 40px -20px rgba(30, 58, 138, 0.22),
    0 6px 14px -8px rgba(14, 165, 233, 0.16);
  margin-left: 24px; margin-right: 24px;
  transition: padding 0.25s ease, border-radius 0.25s ease, box-shadow 0.25s ease;
}
.ez-nav.is-scrolled .ez-nav-inner {
  padding: 8px 16px;
  border-radius: 14px;
  box-shadow: 0 16px 32px -16px rgba(30, 58, 138, 0.32);
}
.ez-brand { display: flex; align-items: center; gap: 10px; }
.ez-brand-mark {
  width: 32px; height: 32px; border-radius: 10px;
  background: linear-gradient(135deg, var(--ez-navy-2), var(--ez-navy));
  display: inline-flex; align-items: center; justify-content: center;
  box-shadow:
    0 6px 20px -6px rgba(30, 58, 138, 0.50),
    inset 0 1px 0 rgba(255,255,255,0.22);
}
.ez-brand-mark.sm { width: 24px; height: 24px; border-radius: 7px; }
.ez-brand-word { font-weight: 700; font-size: 15px; letter-spacing: -0.01em; color: var(--ez-ink); }
.ez-brand-sub { color: var(--ez-mute); font-weight: 400; }
.ez-nav-links { display: flex; align-items: center; gap: 28px; font-size: 14px; color: var(--ez-mute); }
.ez-nav-links a { transition: color .15s ease; }
.ez-nav-links a:hover { color: var(--ez-navy); }
.ez-nav-cta { display: flex; align-items: center; gap: 8px; }
@media (max-width: 1023px) {
  .ez-nav-links { display: none; }
}
@media (max-width: 640px) {
  .ez-nav-inner { margin-left: 12px; margin-right: 12px; padding: 10px 12px; }
  .ez-nav-cta .btn-ghost-navy { display: none; }
  .ez-brand-sub { display: none; }
}

/* ============== HERO ============== */
.ez-hero { position: relative; padding: 140px 0 64px; }
.ez-hero-grid {
  display: grid;
  grid-template-columns: 1.05fr 1fr;
  gap: 48px;
  align-items: center;
  position: relative;
}
.ez-eyebrow-pill {
  display: inline-flex; align-items: center; gap: 8px;
  padding: 5px 12px;
  border-radius: 999px;
  font-size: 10px; letter-spacing: 0.14em; font-weight: 600;
  color: var(--ez-navy);
  background: rgba(255,255,255,0.72);
  border: 1px solid var(--ez-line-strong);
  backdrop-filter: blur(8px);
}
.ez-pulse-dot {
  width: 7px; height: 7px; border-radius: 999px;
  background: var(--ez-blue);
  box-shadow: 0 0 0 4px rgba(14, 165, 233, 0.18);
  animation: ezPulse 2s ease-in-out infinite;
}
@keyframes ezPulse {
  0%, 100% { box-shadow: 0 0 0 4px rgba(14, 165, 233, 0.18); }
  50% { box-shadow: 0 0 0 8px rgba(14, 165, 233, 0.06); }
}
.ez-h1 {
  margin-top: 20px;
  font-size: 64px;
  line-height: 1.04;
  letter-spacing: -0.025em;
  font-weight: 700;
}
.grad-ink {
  background: linear-gradient(180deg, var(--ez-ink) 0%, var(--ez-ink-2) 100%);
  -webkit-background-clip: text; background-clip: text; color: transparent;
}
.grad-navy {
  background: linear-gradient(135deg, var(--ez-navy) 0%, var(--ez-navy-2) 50%, var(--ez-blue) 100%);
  -webkit-background-clip: text; background-clip: text; color: transparent;
}
.grad-text-warning {
  background: linear-gradient(135deg, #475569 0%, #1E3A8A 100%);
  -webkit-background-clip: text; background-clip: text; color: transparent;
}
.ez-hero-sub {
  margin-top: 18px;
  font-size: 15px;
  line-height: 1.6;
  color: var(--ez-ink-2);
  max-width: 560px;
}
.ez-hero-sub strong { color: var(--ez-navy); font-weight: 700; }
.ez-hero-sub em { color: var(--ez-ink); font-style: italic; }
.ez-hero-ctas {
  margin-top: 24px;
  display: flex; flex-wrap: wrap; gap: 10px;
}
.ez-hero-trust {
  margin-top: 14px;
  display: flex; flex-wrap: wrap; align-items: center;
  gap: 8px;
  font-size: 11px; letter-spacing: 0.06em;
  color: var(--ez-mute);
  text-transform: uppercase;
  font-weight: 600;
}
.ez-hero-trust-item {
  display: inline-flex; align-items: center; gap: 5px;
}
.ez-hero-trust-item svg { color: var(--ez-navy); }
.ez-hero-trust-dot { color: var(--ez-line-strong); }
.ez-hero-strip {
  margin-top: 28px;
  display: grid; grid-template-columns: repeat(4, 1fr);
  gap: 1px;
  background: var(--ez-line);
  border-radius: 12px;
  overflow: hidden;
  border: 1px solid var(--ez-line);
  box-shadow:
    0 12px 32px -16px rgba(30, 58, 138, 0.22),
    inset 0 1px 0 rgba(255,255,255,0.6);
}
.ez-hero-strip > div {
  background: rgba(255,255,255,0.88);
  padding: 14px 14px;
}
.strip-val {
  font-size: 22px; font-weight: 700; letter-spacing: -0.02em;
  font-variant-numeric: tabular-nums;
  color: var(--ez-ink);
}
.strip-unit { color: var(--ez-mute); font-size: 0.7em; margin-left: 2px; }
.strip-label {
  margin-top: 3px;
  font-size: 10px; letter-spacing: 0.10em;
  text-transform: uppercase;
  color: var(--ez-mute);
  display: flex; align-items: center; gap: 8px;
}
.strip-live { display: inline-flex; align-items: center; gap: 4px; color: var(--ez-navy); }
.strip-live-dot {
  width: 5px; height: 5px; border-radius: 999px; background: var(--ez-blue);
  animation: ezPulse 1.4s ease-in-out infinite;
}

/* HERO RIGHT */
.ez-hero-right { position: relative; min-height: 580px; }
.ez-hero-stage {
  position: relative;
  height: 100%; min-height: 580px;
  perspective: 1600px;
}
.ez-halo {
  position: absolute;
  inset: 10% 5% 10% 5%;
  background:
    radial-gradient(ellipse at center, rgba(14, 165, 233, 0.32) 0%, transparent 60%),
    radial-gradient(ellipse at 30% 70%, rgba(30, 58, 138, 0.18) 0%, transparent 60%);
  filter: blur(28px);
}
.ez-pixel-grid {
  position: absolute; inset: 8% 8% 14% 8%;
  display: grid; grid-template-columns: repeat(16, 1fr); gap: 6px;
  opacity: 0.7;
  pointer-events: none;
}
.ez-pixel-grid .px {
  aspect-ratio: 1; border-radius: 3px;
  background: rgba(30, 58, 138, 0.06);
  border: 1px solid rgba(30, 58, 138, 0.08);
}
.ez-pixel-grid .px.fired {
  background: rgba(14, 165, 233, 0.55);
  border-color: rgba(14, 165, 233, 0.55);
  box-shadow: 0 0 10px rgba(14, 165, 233, 0.45);
  animation: ezBlink 2.6s ease-in-out infinite;
}
@keyframes ezBlink { 0%,100% { opacity:1;} 50% {opacity:0.45;} }

/* ====== 3D perspective stack ====== */
.ez-stack-perspective {
  position: absolute;
  top: 4%; left: 2%; right: 32%;
  z-index: 5;
  transform-style: preserve-3d;
}
.ez-stack-ghost {
  position: absolute;
  inset: 0;
  border-radius: 20px;
  background: linear-gradient(180deg, rgba(255,255,255,0.85) 0%, rgba(240,249,255,0.72) 100%);
  border: 1px solid var(--ez-line-strong);
  box-shadow: 0 24px 60px -28px rgba(30, 58, 138, 0.25);
  padding: 22px;
  display: flex; flex-direction: column; gap: 10px;
  backdrop-filter: blur(10px);
}
.ez-stack-ghost .ghost-line {
  height: 10px;
  border-radius: 999px;
  background: linear-gradient(90deg, rgba(30, 58, 138, 0.18), rgba(56, 189, 248, 0.10));
}
.ghost-line.w40 { width: 40%; }
.ghost-line.w45 { width: 45%; }
.ghost-line.w50 { width: 50%; }
.ghost-line.w60 { width: 60%; }
.ghost-line.w70 { width: 70%; }
.ghost-line.w80 { width: 80%; }
.ghost-line.w90 { width: 90%; }
.ez-stack-ghost.ghost-1 {
  transform: perspective(1400px) rotateY(-10deg) rotateX(5deg) translate3d(36px, -22px, -60px);
  opacity: 0.42;
  filter: blur(0.4px);
  z-index: 1;
}
.ez-stack-ghost.ghost-2 {
  transform: perspective(1400px) rotateY(-14deg) rotateX(7deg) translate3d(64px, -42px, -120px);
  opacity: 0.22;
  filter: blur(0.8px);
  z-index: 0;
}

.ez-offer-card {
  position: relative;
  z-index: 5;
  border-radius: 20px;
  padding: 20px;
  transform: perspective(1200px) rotateY(-7deg) rotateX(4deg);
  transform-origin: 60% 50%;
  transition: transform .5s cubic-bezier(.2,.7,.2,1), box-shadow .35s ease;
}
.ez-offer-card:hover {
  transform: perspective(1200px) rotateY(-4deg) rotateX(2deg) translateZ(12px);
}
@media (prefers-reduced-motion: reduce) {
  .ez-offer-card { transform: none; }
  .ez-stack-ghost.ghost-1,
  .ez-stack-ghost.ghost-2 { transform: none; }
}
.ez-offer-head { display: flex; align-items: center; justify-content: space-between; }
.ez-offer-tag {
  display: inline-flex; align-items: center; gap: 8px;
  font-size: 10px; letter-spacing: 0.16em; font-weight: 700;
  color: var(--ez-navy);
  padding: 5px 10px; border-radius: 999px;
  background: rgba(14, 165, 233, 0.10);
  border: 1px solid rgba(14, 165, 233, 0.25);
}
.ez-offer-id {
  font-size: 10px; letter-spacing: 0.14em; font-weight: 500;
  color: var(--ez-mute);
  font-variant-numeric: tabular-nums;
}
.ez-offer-title {
  margin-top: 12px;
  font-size: 13px; font-weight: 600; color: var(--ez-mute);
  letter-spacing: -0.01em;
}
.ez-offer-amount {
  margin-top: 4px;
  font-size: 44px; font-weight: 700;
  letter-spacing: -0.03em;
  color: var(--ez-ink);
  font-variant-numeric: tabular-nums;
  line-height: 1;
  display: flex; align-items: baseline; gap: 10px; flex-wrap: wrap;
}
.ez-offer-amount-sub {
  font-size: 13px; font-weight: 600; letter-spacing: 0.10em;
  color: var(--ez-navy);
  text-transform: uppercase;
}
.ez-offer-row {
  margin-top: 18px;
  display: grid; grid-template-columns: repeat(3, 1fr);
  gap: 12px;
  padding-top: 14px;
  border-top: 1px solid var(--ez-line);
}
.ez-offer-row-k {
  font-size: 10px; letter-spacing: 0.14em; font-weight: 600;
  text-transform: uppercase; color: var(--ez-mute);
}
.ez-offer-row-v {
  margin-top: 3px;
  font-size: 16px; font-weight: 700; color: var(--ez-ink);
  font-variant-numeric: tabular-nums;
}
.ez-offer-row-v.sm { font-size: 12px; font-weight: 600; }
.ez-offer-row-v .dim { color: var(--ez-mute); font-weight: 500; font-size: 0.7em; margin-left: 4px; }

.ez-offer-bar { margin-top: 18px; }
.ez-offer-bar-track {
  height: 6px; border-radius: 999px;
  background: rgba(30, 58, 138, 0.08);
  overflow: hidden;
  position: relative;
}
.ez-offer-bar-fill {
  height: 100%; width: 80%;
  background: linear-gradient(90deg, var(--ez-blue-2), var(--ez-navy));
  border-radius: 999px;
  position: relative;
  animation: ezFill 4s ease-in-out infinite;
}
@keyframes ezFill {
  0%, 100% { width: 80%; }
  50% { width: 95%; }
}
.ez-offer-bar-stages {
  margin-top: 10px;
  display: flex; justify-content: space-between;
  gap: 8px;
  font-size: 9px; letter-spacing: 0.08em; font-weight: 600;
  text-transform: uppercase;
}
.ez-offer-bar-stages span {
  color: var(--ez-mute);
  white-space: nowrap;
  flex: 0 1 auto;
  min-width: 0;
}
.ez-offer-bar-stages span.on { color: var(--ez-navy); }
.ez-offer-bar-stages span.cur {
  color: var(--ez-navy);
  position: relative;
}
.ez-offer-bar-stages span.cur::before {
  content: ""; position: absolute; left: -8px; top: 50%;
  width: 5px; height: 5px; border-radius: 999px;
  background: var(--ez-blue);
  animation: ezPulse 1.4s ease-in-out infinite;
  transform: translateY(-50%);
}
.ez-offer-cta {
  margin-top: 18px;
  width: 100%;
  display: inline-flex; align-items: center; justify-content: center; gap: 8px;
  padding: 12px;
  border-radius: 12px;
  background: linear-gradient(180deg, var(--ez-navy-2) 0%, var(--ez-navy) 100%);
  color: #fff;
  font-weight: 600; font-size: 13px;
  border: none;
  box-shadow:
    0 10px 30px -10px rgba(30, 58, 138, 0.55),
    inset 0 -2px 0 rgba(0,0,0,0.10),
    inset 0 1px 0 rgba(255,255,255,0.22);
}
.ez-offer-foot {
  margin-top: 12px;
  display: flex; justify-content: space-between;
  font-size: 10px; color: var(--ez-mute);
}
.ez-offer-foot span { display: inline-flex; align-items: center; gap: 6px; }

/* HERO CHIPS (floating, with subtle z-rotation for physical weight) */
.ez-chip {
  position: absolute;
  z-index: 8;
  padding: 8px 13px;
  border-radius: 10px;
  background: rgba(255,255,255,0.96);
  border: 1px solid var(--ez-line-strong);
  box-shadow:
    0 12px 30px -10px rgba(30, 58, 138, 0.28),
    0 4px 10px -4px rgba(14, 165, 233, 0.18),
    inset 0 1px 0 rgba(255,255,255,0.85);
  font-size: 11px;
  white-space: nowrap;
  display: inline-flex; align-items: center; gap: 8px;
  animation: ezChipFloat 8s ease-in-out infinite;
  backdrop-filter: blur(8px);
  transform: rotateZ(var(--chip-rot, 0deg));
  transform-origin: center;
}
.ez-chip-k { color: var(--ez-mute); font-weight: 600; letter-spacing: 0.06em; }
.ez-chip-v { color: var(--ez-ink); font-weight: 700; }
@keyframes ezChipFloat {
  0%, 100% { transform: rotateZ(var(--chip-rot, 0deg)) translateY(0); }
  50%      { transform: rotateZ(var(--chip-rot, 0deg)) translateY(-7px); }
}

/* ============== TICKER ============== */
.ez-ticker {
  margin-top: 56px;
  display: grid; grid-template-columns: repeat(4, 1fr);
  gap: 1px;
  background: var(--ez-line);
  border-radius: 16px;
  overflow: hidden;
  border: 1px solid var(--ez-line);
  box-shadow:
    0 28px 70px -32px rgba(30, 58, 138, 0.30),
    0 10px 24px -12px rgba(14, 165, 233, 0.18),
    inset 0 1px 0 rgba(255,255,255,0.6);
}
.ez-ticker-cell {
  background: rgba(255,255,255,0.94);
  padding: 22px 22px;
}
.ez-ticker-val {
  font-size: 32px; font-weight: 800;
  letter-spacing: -0.025em;
  color: var(--ez-ink);
  font-variant-numeric: tabular-nums;
  line-height: 1;
}
.ez-ticker-lab {
  margin-top: 10px;
  font-size: 11px; letter-spacing: 0.10em; font-weight: 600;
  text-transform: uppercase; color: var(--ez-mute);
}
.ez-ticker-delta {
  margin-top: 8px;
  display: inline-flex; align-items: center; gap: 6px;
  font-size: 10px; color: var(--ez-navy);
}
.delta-dot {
  width: 5px; height: 5px; border-radius: 999px;
  background: var(--ez-blue);
}

/* ============== SECTION HEAD ============== */
.ez-section-head { margin-bottom: 36px; }
.ez-section-tag {
  font-size: 10px; letter-spacing: 0.18em; font-weight: 700;
  color: var(--ez-navy);
  text-transform: uppercase;
  margin-bottom: 12px;
}
.ez-section-tag.dark { color: var(--ez-blue-2); }
.ez-section-tag.muted-tag { color: var(--ez-mute); }
.ez-h2 {
  font-size: 44px; line-height: 1.12;
  letter-spacing: -0.025em; font-weight: 700;
}
.ez-h2.light { color: #fff; }
.ez-h2.left { text-align: left; }
.ez-h2.light em { font-style: italic; color: #BAE6FD; font-weight: 600; }
.ez-section-body {
  margin-top: 14px;
  font-size: 14px; line-height: 1.6;
  color: var(--ez-ink-2);
  max-width: 760px;
}
.ez-section-body.light { color: #BAE6FD; max-width: 760px; }

/* ============== PROBLEM (DARK BAND) ============== */
.ez-problem {
  background: var(--ez-deep);
  color: #fff;
  padding: 80px 0;
  position: relative;
  overflow: hidden;
}
.ez-problem::before {
  content: ""; position: absolute; inset: 0;
  background-image:
    linear-gradient(rgba(255,255,255,0.025) 1px, transparent 1px),
    linear-gradient(90deg, rgba(255,255,255,0.025) 1px, transparent 1px);
  background-size: 56px 56px;
  mask-image: radial-gradient(ellipse at center, black 30%, transparent 80%);
  pointer-events: none;
}
.ez-problem::after {
  content: ""; position: absolute; inset: 0;
  background:
    radial-gradient(ellipse 50% 50% at 50% 0%, rgba(14, 165, 233, 0.15), transparent 70%),
    radial-gradient(ellipse 40% 40% at 100% 100%, rgba(56, 189, 248, 0.10), transparent 70%);
  pointer-events: none;
}
.ez-compare {
  margin-top: 36px;
  display: grid; grid-template-columns: 1fr auto 1fr;
  gap: 20px;
  align-items: stretch;
  position: relative;
}
.ez-compare-card {
  border-radius: 18px;
  padding: 26px;
  background: rgba(255,255,255,0.04);
  border: 1px solid rgba(255,255,255,0.08);
  display: flex; flex-direction: column;
  min-width: 0;
  overflow: hidden;
  box-shadow: inset 0 1px 0 rgba(255,255,255,0.06);
}
.ez-compare-card.ez-compare-ez {
  background:
    radial-gradient(ellipse 60% 80% at 100% 0%, rgba(14, 165, 233, 0.18), transparent 70%),
    linear-gradient(180deg, rgba(14,165,233,0.14) 0%, rgba(30,58,138,0.10) 100%);
  border-color: rgba(56, 189, 248, 0.42);
  box-shadow:
    0 30px 80px -30px rgba(14, 165, 233, 0.45),
    inset 0 1px 0 rgba(255,255,255,0.10);
}
.ez-compare-eyebrow {
  font-size: 10px; letter-spacing: 0.18em; font-weight: 700;
  color: var(--ez-blue-2);
  text-transform: uppercase;
  margin-bottom: 16px;
}
.ez-compare-eyebrow.muted { color: rgba(255,255,255,0.45); }
.ez-compare-list {
  list-style: none; padding: 0; margin: 0;
  display: flex; flex-direction: column; gap: 10px;
}
.ez-compare-list li {
  display: grid;
  grid-template-columns: 130px minmax(0, 1fr);
  gap: 14px;
  align-items: baseline;
  padding: 12px 0;
  border-bottom: 1px solid rgba(255,255,255,0.06);
}
.ez-compare-list li > * { min-width: 0; }
.ez-compare-list li:last-child { border-bottom: none; padding-bottom: 4px; }
.ez-compare-stat {
  font-size: 20px; font-weight: 700; letter-spacing: -0.018em;
  color: #fff;
  font-variant-numeric: tabular-nums;
  line-height: 1.15;
  text-align: left;
  word-break: keep-all;
  hyphens: none;
}
.ez-compare-stat.muted { color: rgba(255,255,255,0.55); }
.ez-compare-label {
  font-size: 12px; line-height: 1.5;
  color: rgba(255,255,255,0.68);
  overflow-wrap: anywhere;
  word-break: break-word;
}
.ez-compare-label.light { color: #E0F2FE; }
.ez-compare-foot {
  margin-top: 14px;
  padding-top: 12px;
  border-top: 1px solid rgba(255,255,255,0.10);
  font-size: 10px; letter-spacing: 0.12em; font-weight: 600;
  text-transform: uppercase;
  color: rgba(255,255,255,0.55);
}
.ez-compare-foot.muted { color: rgba(255,255,255,0.40); }
.ez-compare-foot.light { color: var(--ez-blue-2); }
.ez-compare-divider {
  display: flex; align-items: center; justify-content: center;
  font-size: 10px; letter-spacing: 0.20em; font-weight: 700;
  text-transform: uppercase;
  color: rgba(255,255,255,0.4);
}
.ez-compare-divider span {
  width: 36px; height: 36px;
  border-radius: 999px;
  background: rgba(255,255,255,0.06);
  border: 1px solid rgba(255,255,255,0.10);
  display: inline-flex; align-items: center; justify-content: center;
}

@media (max-width: 960px) {
  .ez-compare { grid-template-columns: 1fr; gap: 14px; }
  .ez-compare-divider span { transform: rotate(90deg); }
}

/* ============== WATERFALL ============== */
.ez-waterfall { padding: 96px 0; position: relative; }
.ez-waterfall-diagram { position: relative; min-height: 340px; }
.ez-waterfall-svg {
  position: absolute; inset: 0;
  width: 100%; height: 100%;
  pointer-events: none;
  opacity: 0.9;
}
.ez-flowline {
  stroke-dasharray: 4 6;
  animation: ezDash 6s linear infinite;
}
@keyframes ezDash { to { stroke-dashoffset: -200; } }
.ez-flowpulse {
  filter: drop-shadow(0 0 8px rgba(30, 58, 138, 0.6));
}

.ez-stages-row {
  position: relative;
  display: grid; grid-template-columns: repeat(5, 1fr);
  gap: 16px;
  padding-top: 28px;
}
.ez-stage-node {
  display: flex; flex-direction: column; align-items: center;
  /* card-flip morph reveal */
  transform-origin: 50% 50%;
}
.ez-stage-node.stage-flip {
  opacity: 0;
  transform: perspective(900px) rotateY(-15deg) translateY(18px);
  transition: opacity .6s ease, transform .6s cubic-bezier(.2,.7,.2,1);
}
.ez-stage-node.stage-flip.in {
  opacity: 1;
  transform: perspective(900px) rotateY(0deg) translateY(0);
}
@media (prefers-reduced-motion: reduce) {
  .ez-stage-node.stage-flip { transform: translateY(0); opacity: 1; }
}
.ez-stage-num {
  width: 42px; height: 42px; border-radius: 12px;
  background: linear-gradient(135deg, var(--ez-navy-2), var(--ez-navy));
  color: #fff;
  display: flex; align-items: center; justify-content: center;
  font-weight: 700; font-size: 14px;
  letter-spacing: -0.01em;
  box-shadow:
    0 12px 30px -8px rgba(30, 58, 138, 0.55),
    inset 0 -2px 0 rgba(0,0,0,0.12),
    inset 0 1px 0 rgba(255,255,255,0.22);
  margin-bottom: 14px;
  z-index: 2;
}
.ez-stage-card {
  background: rgba(255,255,255,0.94);
  border: 1px solid var(--ez-line);
  border-radius: 14px;
  padding: 16px;
  text-align: center;
  width: 100%;
  box-shadow:
    0 14px 36px -16px rgba(30, 58, 138, 0.25),
    0 4px 10px -4px rgba(14, 165, 233, 0.14),
    inset 0 1px 0 rgba(255,255,255,0.85);
  backdrop-filter: blur(8px);
}
.ez-stage-stage {
  font-size: 10px; letter-spacing: 0.16em; font-weight: 700;
  color: var(--ez-navy);
  text-transform: uppercase;
}
.ez-stage-title {
  margin-top: 4px;
  font-size: 13px; font-weight: 700;
  color: var(--ez-ink);
  letter-spacing: -0.01em;
  line-height: 1.25;
}
.ez-stage-metric {
  margin-top: 8px;
  font-size: 10px; letter-spacing: 0.14em; font-weight: 700;
  color: var(--ez-navy);
  text-transform: uppercase;
  padding: 3px 8px;
  background: rgba(14, 165, 233, 0.10);
  border-radius: 999px;
  display: inline-block;
}
.ez-stage-body {
  margin-top: 10px;
  font-size: 11px; line-height: 1.5;
  color: var(--ez-mute);
  text-align: left;
}

@media (max-width: 1100px) {
  .ez-stages-row { grid-template-columns: repeat(2, 1fr); }
  .ez-waterfall-svg { display: none; }
}
@media (max-width: 640px) {
  .ez-stages-row { grid-template-columns: 1fr; }
}

/* ============== AGENTIC LAYER ============== */
.ez-agents {
  position: relative;
  padding: 110px 0;
  overflow: hidden;
}
.ez-agents .ambient-grid-navy {
  position: absolute;
  inset: 0;
  opacity: 0.45;
}

.ez-agents-grid {
  display: grid;
  grid-template-columns: repeat(12, 1fr);
  gap: 18px;
  margin-top: 48px;
  position: relative;
}

.ez-agent-card {
  position: relative;
  padding: 28px 28px 24px;
  border-radius: 22px;
  background: linear-gradient(180deg, rgba(255,255,255,0.94) 0%, rgba(248,250,252,0.86) 100%);
  border: 1px solid var(--ez-line-strong);
  box-shadow:
    0 24px 60px -28px rgba(30, 58, 138, 0.30),
    0 10px 22px -10px rgba(14, 165, 233, 0.18),
    inset 0 1px 0 rgba(255,255,255,0.85);
  overflow: hidden;
}
.ez-agent-card::before {
  content: "";
  position: absolute; inset: 0;
  background: radial-gradient(ellipse 60% 50% at 100% 0%, rgba(14, 165, 233, 0.12), transparent 65%);
  pointer-events: none;
}
.ez-agent-card.span-7 { grid-column: span 7; }
.ez-agent-card.span-5 { grid-column: span 5; }
.ez-agent-card.span-12 { grid-column: span 12; }
.ez-agent-card.is-wide .ez-agent-desc { max-width: 760px; }

.ez-agent-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
}
.ez-agent-head-left {
  display: flex;
  align-items: center;
  gap: 14px;
  min-width: 0;
}

.ez-agent-icon {
  width: 48px; height: 48px;
  border-radius: 14px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  position: relative;
  background: linear-gradient(180deg, rgba(255,255,255,0.98) 0%, rgba(240,249,255,0.88) 100%);
  border: 1px solid var(--ez-line-strong);
  flex: 0 0 auto;
  box-shadow: inset 0 1px 0 rgba(255,255,255,0.7), 0 6px 18px -8px rgba(30, 58, 138, 0.40);
}
.ez-agent-pulse {
  position: absolute;
  top: -2px; right: -2px;
  width: 10px; height: 10px;
  border-radius: 999px;
  background: var(--ez-blue);
  box-shadow: 0 0 0 3px rgba(14, 165, 233, 0.18);
  animation: ez-pulse 1.8s ease-in-out infinite;
}
@keyframes ez-pulse {
  0%, 100% { opacity: 1; transform: scale(1); }
  50%      { opacity: 0.55; transform: scale(0.82); }
}

.ez-agent-titlewrap { min-width: 0; }
.ez-agent-eyebrow {
  font-family: inherit;
  font-size: 10.5px;
  letter-spacing: 0.16em;
  text-transform: uppercase;
  color: var(--ez-mute);
}
.ez-agent-titlerow {
  margin-top: 2px;
  font-size: 22px;
  font-weight: 600;
  letter-spacing: -0.01em;
  color: var(--ez-ink);
  line-height: 1.15;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.ez-agent-code { color: var(--ez-navy); }
.ez-agent-role {
  color: var(--ez-mute);
  font-weight: 400;
  font-size: 15px;
}

.ez-agent-status {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex: 0 0 auto;
  font-family: inherit;
  font-size: 10.5px;
  letter-spacing: 0.18em;
  text-transform: uppercase;
  color: var(--ez-navy);
  padding: 4px 10px;
  border-radius: 999px;
  background: rgba(14, 165, 233, 0.10);
  border: 1px solid var(--ez-line-strong);
}
.ez-agent-status.status-learning {
  color: #4338CA;
  background: rgba(99, 102, 241, 0.14);
  border-color: rgba(67, 56, 202, 0.28);
}
.ez-agent-status-dot {
  width: 6px; height: 6px;
  border-radius: 999px;
  background: var(--ez-blue);
  box-shadow: 0 0 0 3px rgba(14, 165, 233, 0.20);
  animation: ez-pulse 1.8s ease-in-out infinite;
}
.ez-agent-status.status-learning .ez-agent-status-dot {
  background: #6366F1;
  box-shadow: 0 0 0 3px rgba(99, 102, 241, 0.22);
}

.ez-agent-desc {
  margin-top: 18px;
  font-size: 14px;
  line-height: 1.65;
  color: var(--ez-ink-2);
}

.ez-agent-stats {
  display: grid;
  gap: 10px;
  margin-top: 18px;
}
.ez-agent-stat {
  padding: 12px 14px;
  border-radius: 12px;
  background: linear-gradient(180deg, rgba(240,249,255,0.65) 0%, rgba(255,255,255,0.75) 100%);
  border: 1px solid var(--ez-line);
  box-shadow: inset 0 1px 0 rgba(255,255,255,0.7);
}
.ez-agent-stat-label {
  font-family: inherit;
  font-size: 10.5px;
  letter-spacing: 0.12em;
  text-transform: uppercase;
  color: var(--ez-mute);
}
.ez-agent-stat-value {
  margin-top: 2px;
  font-size: 15px;
  font-weight: 600;
  color: var(--ez-ink);
  letter-spacing: -0.01em;
}

.ez-agent-lastaction {
  margin-top: 18px;
  padding-top: 14px;
  border-top: 1px solid var(--ez-line);
  font-size: 12px;
  color: var(--ez-mute);
  line-height: 1.55;
}
.ez-agent-lastaction-k {
  color: var(--ez-navy);
  font-weight: 600;
  letter-spacing: 0.02em;
}

.ez-agent-foot {
  margin-top: 24px;
  padding: 16px 22px;
  border-radius: 999px;
  border: 1px solid var(--ez-line);
  background: linear-gradient(180deg, rgba(255,255,255,0.88) 0%, rgba(240,249,255,0.72) 100%);
  color: var(--ez-mute);
  font-size: 13px;
  display: inline-flex;
  align-items: center;
  gap: 10px;
  position: relative;
}
.ez-agent-foot svg { color: var(--ez-navy); flex: 0 0 auto; }

/* ECHO split */
.ez-agent-card.is-echo { padding: 30px; }
.ez-agent-echo-grid {
  display: grid;
  grid-template-columns: 5fr 7fr;
  gap: 28px;
  align-items: stretch;
}
.ez-agent-echo-left {
  display: flex;
  flex-direction: column;
}
.ez-agent-echo-left .ez-agent-desc { max-width: 460px; }
.ez-agent-echo-left .ez-agent-lastaction { margin-top: auto; }
.ez-agent-echo-right {
  display: flex;
  align-items: stretch;
}

.ez-agents-stream {
  width: 100%;
  border-radius: 18px;
  padding: 20px 22px;
  background: linear-gradient(180deg, rgba(255,255,255,0.96) 0%, rgba(240,249,255,0.86) 100%);
  border: 1px solid var(--ez-line-strong);
  display: flex;
  flex-direction: column;
}
.ez-agents-stream-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 14px;
}
.ez-agents-stream-eyebrow {
  font-family: inherit;
  font-size: 10.5px;
  letter-spacing: 0.16em;
  text-transform: uppercase;
  color: var(--ez-navy);
  font-weight: 600;
}
.ez-agents-stream-meta {
  font-family: inherit;
  font-size: 11px;
  color: var(--ez-mute);
}
.ez-agents-stream-list {
  display: flex;
  flex-direction: column;
}
.ez-agents-stream-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 9px 0;
  border-bottom: 1px solid var(--ez-line);
  font-size: 12.5px;
  font-family: inherit;
}
.ez-agents-stream-row.is-last { border-bottom: none; padding-bottom: 4px; }
.ez-agents-stream-event { color: var(--ez-ink-2); }
.ez-agents-stream-route { color: var(--ez-navy); font-weight: 600; }
.ez-agents-stream-row.is-muted .ez-agents-stream-route { color: var(--ez-mute); font-weight: 500; }

/* Coordination pill */
.ez-agents-coord {
  margin-top: 32px;
  padding: 22px 26px;
  border-radius: 22px;
  border: 1px solid var(--ez-line-strong);
  background: linear-gradient(180deg, rgba(255,255,255,0.96) 0%, rgba(240,249,255,0.88) 100%);
  box-shadow:
    0 24px 60px -32px rgba(30, 58, 138, 0.32),
    inset 0 1px 0 rgba(255,255,255,0.8);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 18px;
  flex-wrap: wrap;
}
.ez-agents-coord-left {
  display: flex;
  align-items: center;
  gap: 16px;
  min-width: 0;
  flex: 1 1 480px;
}
.ez-agents-coord-icon {
  width: 42px; height: 42px;
  flex: 0 0 auto;
  border-radius: 12px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--ez-navy);
  background: linear-gradient(180deg, rgba(255,255,255,1) 0%, rgba(240,249,255,0.9) 100%);
  border: 1px solid var(--ez-line-strong);
  box-shadow: inset 0 1px 0 rgba(255,255,255,0.7), 0 6px 18px -8px rgba(30, 58, 138, 0.40);
}
.ez-agents-coord-eyebrow {
  font-family: inherit;
  font-size: 10.5px;
  letter-spacing: 0.16em;
  text-transform: uppercase;
  color: var(--ez-mute);
}
.ez-agents-coord-title {
  margin-top: 3px;
  font-size: 15px;
  font-weight: 600;
  color: var(--ez-ink);
  line-height: 1.45;
}
.ez-agents-coord-cta {
  flex: 0 0 auto;
}

/* ============== PILLARS ============== */
.ez-pillars { padding: 110px 0; position: relative; }
.ez-pillars-grid {
  display: grid;
  grid-template-columns: repeat(2, 1fr);
  gap: 22px;
  margin-top: 40px;
}
@media (max-width: 960px) {
  .ez-pillars-grid { grid-template-columns: 1fr; }
}
.ez-pillar-card {
  position: relative;
  padding: 32px;
  border-radius: 22px;
  background: linear-gradient(180deg, rgba(255,255,255,0.94) 0%, rgba(248,250,252,0.86) 100%);
  border: 1px solid var(--ez-line-strong);
  box-shadow:
    0 24px 60px -28px rgba(30, 58, 138, 0.30),
    0 10px 22px -10px rgba(14, 165, 233, 0.16),
    inset 0 1px 0 rgba(255,255,255,0.85);
  overflow: hidden;
  display: flex; flex-direction: column;
}
.ez-pillar-card.is-marketplace {
  background:
    radial-gradient(ellipse 60% 70% at 100% 0%, rgba(14, 165, 233, 0.16), transparent 70%),
    linear-gradient(180deg, rgba(255,255,255,0.96) 0%, rgba(240,249,255,0.92) 100%);
  border-color: rgba(14, 165, 233, 0.35);
}
.ez-pillar-head {
  display: flex; align-items: center; gap: 12px;
  margin-bottom: 16px;
}
.ez-pillar-num {
  background: linear-gradient(135deg, var(--ez-navy-2), var(--ez-navy));
  color: #fff;
  padding: 4px 10px; border-radius: 8px;
  font-weight: 800; font-size: 13px;
  box-shadow:
    0 6px 14px -6px rgba(30, 58, 138, 0.50),
    inset 0 -1px 0 rgba(0,0,0,0.12),
    inset 0 1px 0 rgba(255,255,255,0.22);
}
.ez-pillar-tag {
  font-size: 10px; letter-spacing: 0.18em; font-weight: 700;
  color: var(--ez-navy);
  text-transform: uppercase;
}
.ez-pillar-title {
  font-size: 24px; font-weight: 700;
  letter-spacing: -0.022em; line-height: 1.22;
  color: var(--ez-ink);
}
.ez-pillar-body {
  margin-top: 12px;
  font-size: 14px; line-height: 1.6;
  color: var(--ez-ink-2);
}
.ez-pillar-bullets {
  margin-top: 18px;
  list-style: none; padding: 0;
  display: flex; flex-direction: column; gap: 9px;
}
.ez-pillar-bullets li {
  display: flex; align-items: flex-start; gap: 10px;
  font-size: 13px; line-height: 1.5; color: var(--ez-ink-2);
}
.ez-bullet-tick {
  flex-shrink: 0;
  width: 20px; height: 20px; border-radius: 999px;
  background: rgba(30, 58, 138, 0.12);
  color: var(--ez-navy);
  display: inline-flex; align-items: center; justify-content: center;
  margin-top: 1px;
}
.ez-pillar-metric {
  margin-top: 22px;
  display: inline-flex; align-items: center; gap: 10px;
  padding: 10px 16px;
  border-radius: 10px;
  background: linear-gradient(180deg, rgba(14, 165, 233, 0.10) 0%, rgba(30, 58, 138, 0.06) 100%);
  border: 1px solid rgba(14, 165, 233, 0.32);
  color: var(--ez-navy);
  font-weight: 700; font-size: 12px;
  letter-spacing: 0.01em;
  align-self: flex-start;
  box-shadow: inset 0 1px 0 rgba(255,255,255,0.6);
}

/* ====== Lender fan-stack (3D physical-cards) ====== */
.ez-lender-fan {
  position: relative;
  margin: 28px auto 26px;
  width: 100%;
  height: 180px;
  display: flex; align-items: center; justify-content: center;
  perspective: 1400px;
  transform-style: preserve-3d;
  pointer-events: none;
}
.ez-lender-card {
  position: absolute;
  top: 50%; left: 50%;
  margin-top: -56px; margin-left: -100px;
  width: 200px; height: 112px;
  border-radius: 14px;
  background: linear-gradient(180deg, #FFFFFF 0%, #F0F9FF 100%);
  border: 1px solid var(--ez-line-strong);
  box-shadow:
    0 22px 50px -22px rgba(30, 58, 138, 0.40),
    0 8px 18px -8px rgba(14, 165, 233, 0.18),
    inset 0 1px 0 rgba(255,255,255,0.85);
  padding: 14px 16px;
  display: flex; flex-direction: column; gap: 4px;
  transition: transform .5s cubic-bezier(.2,.7,.2,1);
  transform-origin: center;
}
.ez-lender-card-tier {
  font-size: 9px; letter-spacing: 0.18em; font-weight: 700;
  color: var(--ez-navy);
  text-transform: uppercase;
}
.ez-lender-card-name {
  margin-top: 4px;
  font-size: 14px; font-weight: 700; letter-spacing: -0.01em;
  color: var(--ez-ink);
}
.ez-lender-card-rate {
  margin-top: auto;
  font-size: 11px; color: var(--ez-mute);
  font-variant-numeric: tabular-nums;
}

/* ============== INDUSTRIES STRIP ============== */
.ez-industries { padding: 96px 0; position: relative; }
.ez-industries-grid {
  display: grid; grid-template-columns: repeat(3, 1fr);
  gap: 18px;
  margin-top: 32px;
}
@media (max-width: 960px) {
  .ez-industries-grid { grid-template-columns: 1fr; }
}
.ez-industry-card {
  display: block;
  padding: 26px;
  border-radius: 18px;
  background: linear-gradient(180deg, rgba(255,255,255,0.94) 0%, rgba(248,250,252,0.86) 100%);
  border: 1px solid var(--ez-line-strong);
  box-shadow:
    0 18px 48px -24px rgba(30, 58, 138, 0.28),
    0 6px 14px -6px rgba(14, 165, 233, 0.16),
    inset 0 1px 0 rgba(255,255,255,0.85);
  transition: transform .3s ease, box-shadow .3s ease, border-color .3s ease;
  text-decoration: none;
}
.ez-industry-card:hover {
  border-color: var(--ez-blue);
}
.ez-industry-head {
  display: flex; align-items: center; justify-content: space-between;
  margin-bottom: 10px;
}
.ez-industry-name {
  font-size: 22px; font-weight: 700; letter-spacing: -0.022em;
  color: var(--ez-navy);
}
.ez-industry-arrow {
  width: 32px; height: 32px; border-radius: 999px;
  background: rgba(14, 165, 233, 0.10);
  color: var(--ez-navy);
  display: inline-flex; align-items: center; justify-content: center;
  border: 1px solid var(--ez-line-strong);
}
.ez-industry-desc {
  font-size: 13px; line-height: 1.55; color: var(--ez-ink-2);
}
.ez-industry-meta {
  margin-top: 16px;
  padding-top: 14px;
  border-top: 1px solid var(--ez-line);
  display: flex; align-items: baseline; justify-content: space-between;
}
.ez-industry-metric {
  font-size: 13px; font-weight: 700; color: var(--ez-ink);
  letter-spacing: -0.01em;
  font-variant-numeric: tabular-nums;
}
.ez-industry-by {
  font-size: 10px; letter-spacing: 0.14em; font-weight: 600;
  text-transform: uppercase;
  color: var(--ez-mute);
}

/* ============== SYNERGY BAND ============== */
.ez-synergy-band { padding: 80px 0; position: relative; }
.ez-synergy {
  background:
    radial-gradient(ellipse 60% 80% at 0% 50%, rgba(14, 165, 233, 0.14), transparent 60%),
    linear-gradient(180deg, rgba(255,255,255,0.94) 0%, rgba(240,249,255,0.88) 100%);
  border: 1px solid var(--ez-line-strong);
  border-radius: 24px;
  padding: 36px 38px;
  box-shadow:
    0 28px 70px -32px rgba(30, 58, 138, 0.30),
    0 10px 22px -10px rgba(14, 165, 233, 0.16),
    inset 0 1px 0 rgba(255,255,255,0.85);
  position: relative;
  overflow: hidden;
}
.ez-synergy::before {
  content: ""; position: absolute; inset: 0;
  background-image:
    linear-gradient(rgba(30, 58, 138, 0.04) 1px, transparent 1px),
    linear-gradient(90deg, rgba(30, 58, 138, 0.04) 1px, transparent 1px);
  background-size: 32px 32px;
  mask-image: radial-gradient(ellipse at 0% 50%, black 0%, transparent 70%);
  pointer-events: none;
}
.ez-synergy-grid {
  position: relative;
  display: grid;
  grid-template-columns: minmax(280px, 360px) 1fr;
  gap: 40px;
  align-items: center;
}
@media (max-width: 960px) {
  .ez-synergy-grid { grid-template-columns: 1fr; gap: 24px; }
}
.ez-synergy-side {
  display: flex; flex-direction: column; gap: 18px;
}
.ez-synergy-eyebrow {
  display: inline-flex; align-items: center; gap: 8px;
  font-size: 11px; letter-spacing: 0.16em; font-weight: 700;
  color: var(--ez-navy);
  text-transform: uppercase;
}
.ez-synergy-h {
  font-size: 28px; font-weight: 700;
  letter-spacing: -0.022em; line-height: 1.18;
  margin: 0;
}
.ez-synergy-pair {
  display: flex; align-items: center; gap: 14px;
}
.ez-synergy-half {
  flex: 1;
  padding: 14px 16px;
  border-radius: 12px;
  background: rgba(255,255,255,0.92);
  border: 1px solid var(--ez-line-strong);
  box-shadow: inset 0 1px 0 rgba(255,255,255,0.85);
}
.ez-synergy-half-k {
  font-size: 10px; letter-spacing: 0.12em; font-weight: 700;
  color: var(--ez-navy); text-transform: uppercase;
}
.ez-synergy-half-v {
  margin-top: 4px;
  font-size: 16px; font-weight: 700; color: var(--ez-ink);
  letter-spacing: -0.01em;
}
.ez-synergy-x {
  font-size: 22px; font-weight: 700; color: var(--ez-navy);
  flex-shrink: 0;
}
.ez-synergy-body {
  font-size: 15px; line-height: 1.65; color: var(--ez-ink-2);
}
.ez-synergy-body p { margin: 0 0 12px 0; }
.ez-synergy-body p:last-child { margin-bottom: 0; }
.ez-synergy-body strong { color: var(--ez-ink); }

/* ============== PROOF STRIP (dual-layer 3D tiles) ============== */
.ez-proof { padding: 96px 0; position: relative; }
.ez-proof-grid {
  display: grid; grid-template-columns: repeat(4, 1fr);
  gap: 20px;
  margin-top: 8px;
  perspective: 1600px;
}
.ez-proof-tile {
  position: relative;
  border-radius: 22px;
  padding: 28px 24px 24px;
  background: linear-gradient(180deg, rgba(255,255,255,0.96) 0%, rgba(248,250,252,0.88) 100%);
  border: 1px solid var(--ez-line-strong);
  box-shadow:
    0 24px 60px -28px rgba(30, 58, 138, 0.32),
    0 10px 22px -10px rgba(14, 165, 233, 0.18),
    inset 0 1px 0 rgba(255,255,255,0.9);
  transform-style: preserve-3d;
  min-height: 220px;
  overflow: visible;
}
/* Ghost backdrop: a second card pushed back on Z + translated down/right.
   Gives the foreground tile real depth instead of just a drop shadow. */
.ez-proof-tile .ez-proof-ghost {
  position: absolute;
  inset: 10px;
  border-radius: 18px;
  background: linear-gradient(180deg, rgba(186, 230, 253, 0.55) 0%, rgba(240, 249, 255, 0.35) 100%);
  border: 1px solid var(--ez-line);
  transform: translate3d(10px, 14px, -28px);
  opacity: 0.55;
  pointer-events: none;
  z-index: 0;
}
.ez-proof-tile .ez-proof-body {
  position: relative;
  z-index: 1;
}
.ez-proof-value {
  font-size: 56px; font-weight: 800;
  letter-spacing: -0.035em;
  color: var(--ez-ink);
  font-variant-numeric: tabular-nums;
  line-height: 1;
  display: flex; align-items: baseline; gap: 4px;
}
.ez-proof-unit {
  font-size: 0.46em;
  font-weight: 700;
  color: var(--ez-navy);
  letter-spacing: 0.02em;
}
.ez-proof-label {
  margin-top: 16px;
  font-size: 12px; letter-spacing: 0.14em; font-weight: 700;
  text-transform: uppercase;
  color: var(--ez-navy);
}
.ez-proof-sub {
  margin-top: 8px;
  font-size: 13px; line-height: 1.55;
  color: var(--ez-mute);
}
.ez-proof-foot {
  margin-top: 32px;
  padding: 18px 22px;
  border-radius: 16px;
  border: 1px solid var(--ez-line);
  background: linear-gradient(180deg, rgba(255,255,255,0.9) 0%, rgba(240,249,255,0.74) 100%);
  color: var(--ez-mute);
  font-size: 13px;
  line-height: 1.5;
  display: flex; align-items: flex-start; gap: 12px;
  box-shadow: inset 0 1px 0 rgba(255,255,255,0.7);
}
.ez-proof-foot svg { color: var(--ez-navy); flex: 0 0 auto; margin-top: 2px; }
@media (prefers-reduced-motion: reduce) {
  .ez-proof-tile .ez-proof-ghost { transform: translate3d(6px, 8px, 0); }
}
@media (max-width: 1023px) {
  .ez-proof-grid { grid-template-columns: repeat(2, 1fr); }
}
@media (max-width: 540px) {
  .ez-proof-grid { grid-template-columns: 1fr; }
  .ez-proof-value { font-size: 48px; }
}

/* ============== FINAL CTA ============== */
.ez-final {
  position: relative;
  padding: 130px 0;
  overflow: hidden;
  border-top: 1px solid var(--ez-line);
}
.ez-final-inner {
  text-align: center;
  max-width: 860px;
  margin: 0 auto;
  position: relative;
  z-index: 1;
}
.ez-final-eyebrow {
  display: inline-flex; align-items: center; gap: 8px;
  padding: 8px 18px;
  border-radius: 999px;
  font-size: 11px; letter-spacing: 0.16em; font-weight: 700;
  color: var(--ez-navy);
  background: rgba(255,255,255,0.94);
  border: 1px solid var(--ez-line-strong);
  margin-bottom: 24px;
  box-shadow:
    0 10px 24px -10px rgba(30, 58, 138, 0.25),
    inset 0 1px 0 rgba(255,255,255,0.85);
}
.ez-final-h {
  font-size: 72px; line-height: 1.04;
  letter-spacing: -0.03em; font-weight: 700;
}
.ez-final-body {
  margin-top: 24px;
  font-size: 18px; line-height: 1.65;
  color: var(--ez-ink-2);
  max-width: 720px;
  margin-left: auto; margin-right: auto;
}
.ez-final-body strong { color: var(--ez-navy); font-weight: 700; }
.ez-final-ctas {
  margin-top: 36px;
  display: flex; gap: 14px; justify-content: center; flex-wrap: wrap;
}
.ez-final-foot {
  margin-top: 22px;
  font-size: 12px; color: var(--ez-mute);
  letter-spacing: 0.02em;
}

/* ============== FOOTER ============== */
.ez-footer {
  padding: 40px 0;
  border-top: 1px solid var(--ez-line);
  background: linear-gradient(180deg, rgba(255,255,255,0.6) 0%, rgba(240,249,255,0.5) 100%);
}
.ez-footer-inner {
  display: flex; align-items: center; justify-content: space-between;
  gap: 24px; flex-wrap: wrap;
}
.ez-footer-brand { display: flex; align-items: center; gap: 8px; }
.ez-footer-word { font-weight: 700; color: var(--ez-ink); font-size: 14px; }
.ez-footer-by {
  font-size: 11px; letter-spacing: 0.06em; color: var(--ez-mute);
  text-transform: uppercase;
}
.ez-footer-badges { display: flex; flex-wrap: wrap; gap: 8px; }
.ez-footer-badge {
  display: inline-flex; align-items: center; gap: 6px;
  padding: 6px 10px;
  border-radius: 999px;
  background: rgba(255,255,255,0.85);
  border: 1px solid var(--ez-line);
  color: var(--ez-mute);
  font-size: 11px; font-weight: 600; letter-spacing: 0.04em;
}
.ez-footer-badge svg { color: var(--ez-navy); }
.ez-footer-badge.link {
  color: var(--ez-navy);
  border-color: var(--ez-line-strong);
}
.ez-footer-badge.link:hover { background: rgba(255,255,255,1); }
.ez-footer-links { display: flex; gap: 22px; font-size: 13px; color: var(--ez-mute); }
.ez-footer-links a { transition: color .15s ease; }
.ez-footer-links a:hover { color: var(--ez-navy); }
.ez-footer-copy { font-size: 12px; color: var(--ez-mute); }

/* ============== REVEAL ============== */
.reveal {
  opacity: 0; transform: translateY(20px);
  transition: opacity .8s ease, transform .8s ease;
}
.reveal.in { opacity: 1; transform: none; }
@media (prefers-reduced-motion: reduce) {
  .reveal { opacity: 1; transform: none; transition: none; }
}

/* ============== RESPONSIVE FIXES ============== */

@media (max-width: 1280px) {
  .ez-h1 { font-size: 60px; }
  .ez-h2 { font-size: 38px; }
  .ez-final-h { font-size: 62px; }
}

@media (max-width: 1023px) {
  .ez-hero { padding: 130px 0 60px; }
  .ez-hero-grid { grid-template-columns: 1fr; gap: 60px; }
  .ez-hero-right { min-height: 540px; }
  .ez-pillar-title { font-size: 22px; }
  .ez-h1 { font-size: 52px; }
  .ez-h2 { font-size: 34px; }
  .ez-final-h { font-size: 54px; }
  .ez-final { padding: 100px 0; }
}

@media (max-width: 960px) {
  .ez-agents { padding: 80px 0; }
  .ez-agents-grid { grid-template-columns: 1fr; gap: 14px; }
  .ez-agent-card.span-7,
  .ez-agent-card.span-5,
  .ez-agent-card.span-12 { grid-column: span 1; }
  .ez-agent-card { padding: 22px; border-radius: 18px; }
  .ez-agent-card.is-echo { padding: 22px; }
  .ez-agent-titlerow { white-space: normal; font-size: 19px; }
  .ez-agent-role { font-size: 13px; display: block; }
  .ez-agent-stats { grid-template-columns: 1fr 1fr !important; }
  .ez-agent-foot { width: 100%; border-radius: 16px; }
  .ez-agent-echo-grid { grid-template-columns: 1fr; gap: 18px; }
  .ez-agents-coord { flex-direction: column; align-items: flex-start; }
  .ez-pillars-grid { grid-template-columns: 1fr; }
}

@media (max-width: 768px) {
  .ez-container { padding: 0 20px; }
  .ez-h1 { font-size: 42px; }
  .ez-h2 { font-size: 28px; }
  .ez-final-h { font-size: 42px; }
  .ez-hero-sub { font-size: 15px; }
  .ez-hero { padding: 110px 0 50px; }
  .ez-problem, .ez-waterfall, .ez-pillars, .ez-industries, .ez-synergy-band,
  .ez-proof, .ez-faq { padding: 70px 0; }
  .ez-final { padding: 80px 0; }

  .ez-hero-strip,
  .ez-ticker { grid-template-columns: repeat(2, 1fr); }
  .ez-ticker { margin-top: 60px; }

  .ez-hero-right { min-height: 580px; }
  .ez-stack-perspective { right: 4%; left: 4%; top: 0; }
  .ez-offer-card { padding: 20px; transform: none; }
  .ez-offer-card:hover { transform: translateY(-2px); }
  .ez-stack-ghost.ghost-1,
  .ez-stack-ghost.ghost-2 { display: none; }
  .ez-offer-amount { font-size: 38px; }
  .ez-pixel-grid { grid-template-columns: repeat(12, 1fr); }

  .ez-chip { font-size: 10px; padding: 6px 10px; }

  .ez-compare-list li {
    grid-template-columns: 110px 1fr;
    gap: 12px;
  }
  .ez-compare-stat { font-size: 18px; }
  .ez-compare-card { padding: 22px; }

  .ez-pillar-card { padding: 24px; }
  .ez-pillar-title { font-size: 20px; }

  .ez-lender-fan { height: 150px; }
  .ez-lender-card { width: 160px; height: 96px; margin-left: -80px; margin-top: -48px; }

  .ez-synergy { padding: 24px; }
  .ez-synergy-pair { flex-direction: column; align-items: stretch; gap: 10px; }
  .ez-synergy-x { text-align: center; }

  .ez-proof { padding: 70px 0; }
  .ez-proof-value { font-size: 44px; }
  .ez-proof-tile { min-height: 200px; padding: 22px 20px; }

  .ez-footer-inner { flex-direction: column; align-items: flex-start; gap: 14px; }

  .ez-stage-card { text-align: left; }
}

@media (max-width: 480px) {
  .ez-h1 { font-size: 34px; }
  .ez-h2 { font-size: 24px; }
  .ez-final-h { font-size: 34px; }
  .strip-val { font-size: 18px; }
  .ez-ticker-val { font-size: 24px; }
  .ez-offer-amount { font-size: 30px; }
  .ez-pixel-grid { grid-template-columns: repeat(10, 1fr); }
  /* On phones the rotation feels heavy; flatten it. */
  .ez-chip { transform: none !important; }
  .ez-chip:nth-child(3),
  .ez-chip:nth-child(4) { display: none; }
  .ez-compare-list li {
    grid-template-columns: 1fr;
    gap: 2px;
    padding: 12px 0;
  }
  .ez-compare-stat { font-size: 20px; }
  .ez-compare-card { padding: 20px; }
  .ez-compare-eyebrow { font-size: 9px; }
  .ez-lender-card { width: 140px; height: 88px; margin-left: -70px; margin-top: -44px; }
}

/* ============== INTEGRATIONS ============== */
.ez-integrations {
  padding: 80px 0;
  position: relative;
  background:
    linear-gradient(180deg, rgba(240, 249, 255, 0.5) 0%, transparent 100%);
  border-top: 1px solid var(--ez-line);
  border-bottom: 1px solid var(--ez-line);
}
.ez-integrations-head {
  display: flex; align-items: center; justify-content: space-between;
  margin-bottom: 30px;
  flex-wrap: wrap; gap: 12px;
}
.ez-integrations-sub {
  font-size: 13px; color: var(--ez-mute);
  letter-spacing: 0.02em;
}
.ez-marquee {
  overflow: hidden;
  mask-image: linear-gradient(90deg, transparent, black 8%, black 92%, transparent);
  -webkit-mask-image: linear-gradient(90deg, transparent, black 8%, black 92%, transparent);
}
.ez-marquee-track {
  display: flex; gap: 0;
  width: max-content;
  animation: ezMarquee 36s linear infinite;
}
@keyframes ezMarquee { from { transform: translateX(0); } to { transform: translateX(-50%); } }
.ez-marquee-cell {
  display: inline-flex; align-items: center; gap: 18px;
  font-size: 16px; letter-spacing: 0.12em; font-weight: 700;
  color: var(--ez-ink-2);
  padding: 0 30px;
  white-space: nowrap;
}
.ez-marquee-dot { color: var(--ez-navy); }

/* ============== FAQ ============== */
.ez-faq { padding: 110px 0; }
.ez-faq-grid {
  display: grid;
  grid-template-columns: 0.9fr 1.4fr;
  gap: 60px;
  align-items: flex-start;
}
@media (max-width: 960px) {
  .ez-faq-grid { grid-template-columns: 1fr; gap: 32px; }
}
.ez-faq-list { display: flex; flex-direction: column; gap: 12px; }
.ez-faq-item {
  background: rgba(255,255,255,0.88);
  border: 1px solid var(--ez-line);
  border-radius: 16px;
  transition: all .2s ease;
  overflow: hidden;
  box-shadow: inset 0 1px 0 rgba(255,255,255,0.7);
}
.ez-faq-item.is-open {
  border-color: var(--ez-line-strong);
  box-shadow:
    0 14px 30px -16px rgba(30, 58, 138, 0.26),
    inset 0 1px 0 rgba(255,255,255,0.85);
}
.ez-faq-q {
  width: 100%;
  display: flex; align-items: center; justify-content: space-between;
  padding: 20px 24px;
  background: transparent;
  border: none;
  text-align: left;
  font-size: 15px; font-weight: 600; color: var(--ez-ink);
  gap: 16px;
}
.ez-faq-toggle {
  width: 28px; height: 28px; border-radius: 8px;
  background: rgba(30, 58, 138, 0.08);
  color: var(--ez-navy);
  display: inline-flex; align-items: center; justify-content: center;
  flex-shrink: 0;
}
.ez-faq-a {
  padding: 0 24px 22px 24px;
  font-size: 14px; line-height: 1.65;
  color: var(--ez-ink-2);
}

/* ============== POWERS CREDIT STRIP (under hero CTAs) ============== */
/* Compact credit line that proves three real brands run on the platform.
   Sits under the CTAs, above the trust micro-line. Inline SVG marks per
   brand — NOT emojis — kept small so the strip never out-shouts the H1. */
.ez-powers {
  margin-top: 22px;
  padding: 14px 18px;
  border-radius: 12px;
  display: inline-flex;
  align-items: center;
  gap: 18px;
  flex-wrap: wrap;
  background: linear-gradient(180deg, rgba(255,255,255,0.78) 0%, rgba(240, 249, 255, 0.64) 100%);
  border: 1px solid var(--ez-line-strong);
  box-shadow:
    0 8px 22px -10px rgba(14, 165, 233, 0.20),
    inset 0 1px 0 rgba(255,255,255,0.7);
}
.ez-powers-label {
  font-size: 10.5px;
  letter-spacing: 0.16em;
  font-weight: 700;
  text-transform: uppercase;
  color: var(--ez-mute);
}
.ez-powers-marks {
  display: inline-flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
}
.ez-powers-mark {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 13px;
  font-weight: 700;
  letter-spacing: -0.005em;
  color: var(--ez-navy);
  font-variant-numeric: tabular-nums;
}
.ez-powers-dot {
  color: var(--ez-faint);
  font-weight: 700;
}

/* ============== INDUSTRY CARD · "Built on EazePay" foot ============== */
.ez-industry-by {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 10px;
  letter-spacing: 0.14em;
  font-weight: 700;
  text-transform: uppercase;
  color: var(--ez-navy);
}
.ez-industry-by-dot {
  width: 6px; height: 6px;
  border-radius: 999px;
  background: var(--ez-blue);
  box-shadow: 0 0 0 3px rgba(14, 165, 233, 0.18);
}

/* ============================================================================
   LIVE LEAD FUNNEL — the centerpiece visualization
   ----------------------------------------------------------------------------
   Horizontal funnel (left = wide intake, right = narrowed routing) that forks
   into four outcome lanes after HELIX. Multiple lead chips travel through on
   a staggered CSS timeline. Tilted on X for 3D depth; chips floated on Z so
   they read as above the funnel base. Respects prefers-reduced-motion by
   parking chips at their final outcome lanes (static diagram, no movement).
   ========================================================================== */
.ez-funnel-wrap {
  margin: 0 0 56px 0;
  border-radius: 24px;
  border: 1px solid var(--ez-line-strong);
  background:
    radial-gradient(ellipse 60% 60% at 0% 50%, rgba(14, 165, 233, 0.10), transparent 60%),
    radial-gradient(ellipse 50% 60% at 100% 50%, rgba(30, 58, 138, 0.10), transparent 60%),
    linear-gradient(180deg, rgba(255,255,255,0.96) 0%, rgba(240, 249, 255, 0.86) 100%);
  box-shadow:
    0 32px 80px -36px rgba(30, 58, 138, 0.30),
    0 12px 28px -12px rgba(14, 165, 233, 0.16),
    inset 0 1px 0 rgba(255,255,255,0.85);
  padding: 24px 24px 18px;
  overflow: hidden;
  position: relative;
}
.ez-funnel-wrap::before {
  content: "";
  position: absolute; inset: 0;
  background-image:
    linear-gradient(rgba(14, 165, 233, 0.05) 1px, transparent 1px),
    linear-gradient(90deg, rgba(14, 165, 233, 0.05) 1px, transparent 1px);
  background-size: 32px 32px;
  mask-image: radial-gradient(ellipse at center, black 30%, transparent 80%);
  -webkit-mask-image: radial-gradient(ellipse at center, black 30%, transparent 80%);
  pointer-events: none;
}

.ez-funnel-head {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  flex-wrap: wrap;
  margin-bottom: 16px;
  padding: 0 4px;
}
.ez-funnel-eyebrow {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 6px 12px;
  border-radius: 999px;
  font-size: 10.5px;
  letter-spacing: 0.16em;
  font-weight: 700;
  text-transform: uppercase;
  color: var(--ez-navy);
  background: rgba(255,255,255,0.88);
  border: 1px solid var(--ez-line-strong);
  box-shadow: inset 0 1px 0 rgba(255,255,255,0.85);
}
.ez-funnel-counter {
  display: inline-flex;
  align-items: baseline;
  gap: 10px;
  font-variant-numeric: tabular-nums;
}
.ez-funnel-counter-k {
  font-size: 10.5px;
  letter-spacing: 0.16em;
  font-weight: 700;
  text-transform: uppercase;
  color: var(--ez-mute);
}
.ez-funnel-counter-v {
  font-size: 22px;
  font-weight: 800;
  color: var(--ez-ink);
  letter-spacing: -0.02em;
}

.ez-funnel-stage {
  position: relative;
  perspective: 1400px;
  perspective-origin: 50% 60%;
}
.ez-funnel-board {
  position: relative;
  height: 460px;
  transform: rotateX(2deg);
  transform-style: preserve-3d;
  margin: 0 auto;
}
@media (prefers-reduced-motion: reduce) {
  .ez-funnel-board { transform: none; }
}
.ez-funnel-svg {
  position: absolute;
  inset: 0;
  width: 100%; height: 100%;
  pointer-events: none;
  z-index: 1;
}
.ez-funnel-lane-path {
  animation: ezLaneDash 4s linear infinite;
}
@keyframes ezLaneDash { to { stroke-dashoffset: -200; } }

/* Pipeline stage boxes — only 2 boxes (LEAD IN + SMART CHECK). They sit
   on the horizontal center line (y=50%) on the left half of the board.
   LEAD IN at left: 8%, SMART CHECK at left: 24%. */
.ez-funnel-stages {
  position: absolute;
  inset: 0;
  pointer-events: none;
  z-index: 3;
}
.ez-funnel-stage-box {
  position: absolute;
  top: 50%;
  width: 140px;
  padding: 12px 12px;
  border-radius: 12px;
  background: linear-gradient(180deg, #FFFFFF 0%, #F0F9FF 100%);
  border: 1px solid var(--ez-line-strong);
  text-align: center;
  /* multi-layer extrusion to simulate depth on a tilted plane */
  box-shadow:
    0 -2px 0 -1px rgba(186, 230, 253, 0.6),
    0 -4px 0 -2px rgba(186, 230, 253, 0.4),
    0 16px 32px -16px rgba(14, 165, 233, 0.42),
    0 8px 18px -8px rgba(30, 58, 138, 0.20),
    inset 0 1px 0 rgba(255,255,255,0.9);
  transition: transform .4s cubic-bezier(.2,.7,.2,1), box-shadow .4s ease, border-color .4s ease;
  transform: translate(-50%, -50%) translateZ(0);
  left: calc(8% + var(--stage-idx, 0) * 16%);
}
.ez-funnel-stage-box.is-pulsing {
  border-color: var(--ez-blue);
  transform: translate(-50%, -50%) translateZ(18px);
  box-shadow:
    0 -2px 0 -1px rgba(186, 230, 253, 0.6),
    0 -4px 0 -2px rgba(186, 230, 253, 0.4),
    0 0 0 4px rgba(14, 165, 233, 0.18),
    0 22px 44px -16px rgba(14, 165, 233, 0.55),
    0 10px 24px -8px rgba(30, 58, 138, 0.28),
    inset 0 1px 0 rgba(255,255,255,0.9);
}
@media (prefers-reduced-motion: reduce) {
  .ez-funnel-stage-box,
  .ez-funnel-stage-box.is-pulsing {
    transform: translate(-50%, -50%);
    transition: none;
  }
}
.ez-funnel-stage-code {
  font-size: 12px;
  font-weight: 800;
  letter-spacing: 0.1em;
  color: var(--ez-navy);
  text-transform: uppercase;
}
.ez-funnel-stage-label {
  margin-top: 4px;
  font-size: 10.5px;
  letter-spacing: 0.02em;
  font-weight: 600;
  color: var(--ez-ink);
  line-height: 1.25;
}
.ez-funnel-stage-sub {
  margin-top: 3px;
  font-size: 9.5px;
  letter-spacing: 0.06em;
  color: var(--ez-mute);
  text-transform: uppercase;
  font-weight: 600;
}

/* VSL branch nodes — the binary fork off Smart Check. Upper (high-ticket)
   sits at y≈24%, lower (low-ticket) at y≈76%, both at left: 48%. The
   upper box has a deeper navy accent (premium); the lower box has a
   lighter sky accent (volume). */
.ez-funnel-vsls {
  position: absolute;
  inset: 0;
  pointer-events: none;
  z-index: 3;
}
.ez-funnel-vsl-box {
  position: absolute;
  width: 150px;
  padding: 12px 12px;
  border-radius: 12px;
  background: linear-gradient(180deg, #FFFFFF 0%, #F0F9FF 100%);
  border: 1px solid var(--ez-line-strong);
  text-align: center;
  box-shadow:
    0 -2px 0 -1px rgba(186, 230, 253, 0.6),
    0 -4px 0 -2px rgba(186, 230, 253, 0.4),
    0 16px 32px -16px rgba(14, 165, 233, 0.42),
    0 8px 18px -8px rgba(30, 58, 138, 0.20),
    inset 0 1px 0 rgba(255,255,255,0.9);
  transition: transform .4s cubic-bezier(.2,.7,.2,1), box-shadow .4s ease, border-color .4s ease;
  transform: translate(-50%, -50%) translateZ(0);
  left: 48%;
}
.ez-funnel-vsl-box.vsl-high-vsl {
  top: 24%;
  border-color: rgba(10, 31, 68, 0.32);
  background: linear-gradient(180deg, #FFFFFF 0%, #F0F4FA 100%);
}
.ez-funnel-vsl-box.vsl-low-vsl {
  top: 76%;
  border-color: rgba(14, 165, 233, 0.32);
}
.ez-funnel-vsl-box.is-pulsing {
  border-color: var(--ez-blue);
  transform: translate(-50%, -50%) translateZ(18px);
  box-shadow:
    0 -2px 0 -1px rgba(186, 230, 253, 0.6),
    0 -4px 0 -2px rgba(186, 230, 253, 0.4),
    0 0 0 4px rgba(14, 165, 233, 0.18),
    0 22px 44px -16px rgba(14, 165, 233, 0.55),
    0 10px 24px -8px rgba(30, 58, 138, 0.28),
    inset 0 1px 0 rgba(255,255,255,0.9);
}
@media (prefers-reduced-motion: reduce) {
  .ez-funnel-vsl-box,
  .ez-funnel-vsl-box.is-pulsing {
    transform: translate(-50%, -50%);
    transition: none;
  }
}
.ez-funnel-vsl-code {
  font-size: 11.5px;
  font-weight: 800;
  letter-spacing: 0.1em;
  color: var(--ez-navy);
  text-transform: uppercase;
}
.ez-funnel-vsl-box.vsl-high-vsl .ez-funnel-vsl-code {
  color: var(--ez-deep);
}
.ez-funnel-vsl-label {
  margin-top: 4px;
  font-size: 11px;
  font-weight: 700;
  color: var(--ez-ink);
  letter-spacing: -0.01em;
}
.ez-funnel-vsl-sub {
  margin-top: 3px;
  font-size: 9.5px;
  letter-spacing: 0.06em;
  color: var(--ez-mute);
  text-transform: uppercase;
  font-weight: 600;
}

/* SVG edge dash-flow animation — only the fan paths animate. */
.ez-funnel-edge.edge-fan {
  animation: ezLaneDash 4s linear infinite;
}

/* Outcome leaves on the right. The 4 leaves are absolutely positioned at
   leaf coordinates that match the SVG edge end-points:
     - high-call (premium) at top: 24% (aligned with HIGH-TICKET VSL)
     - low-slo               at top: 59%
     - low-offer             at top: 76%
     - low-call              at top: 93%
   This deliberately gives the upper leaf breathing room (single premium
   path) and packs the lower 3 closer to convey the fan/volume. */
.ez-funnel-outcomes {
  position: absolute;
  top: 0;
  bottom: 0;
  right: 0;
  width: 210px;
  z-index: 3;
  pointer-events: none;
}
.ez-funnel-outcome {
  position: absolute;
  right: 8px;
  left: 8px;
  padding: 9px 12px;
  border-radius: 10px;
  background: linear-gradient(180deg, rgba(255,255,255,0.96) 0%, rgba(240, 249, 255, 0.86) 100%);
  border: 1px solid var(--ez-line-strong);
  box-shadow:
    0 12px 28px -14px rgba(14, 165, 233, 0.32),
    inset 0 1px 0 rgba(255,255,255,0.9);
  transform: translateY(-50%) translateZ(8px);
}
/* leaf vertical placement */
.ez-funnel-outcome.outcome-high-call { top: 24%; }
.ez-funnel-outcome.outcome-low-slo   { top: 59%; }
.ez-funnel-outcome.outcome-low-offer { top: 76%; }
.ez-funnel-outcome.outcome-low-call  { top: 93%; }

/* Premium outcome leaf gets a slightly heavier border + deep navy accent
   to mirror the "clean / premium" upper-branch styling. */
.ez-funnel-outcome.outcome-high-call {
  border-color: rgba(10, 31, 68, 0.40);
  box-shadow:
    0 16px 36px -14px rgba(10, 31, 68, 0.32),
    inset 0 1px 0 rgba(255,255,255,0.9);
}

.ez-funnel-outcome-head {
  display: flex;
  align-items: center;
  gap: 7px;
  margin-bottom: 3px;
}
.ez-funnel-outcome-dot {
  width: 8px; height: 8px;
  border-radius: 999px;
  flex: 0 0 auto;
}
.ez-funnel-outcome.outcome-high-call .ez-funnel-outcome-dot { background: #0A1F44; box-shadow: 0 0 0 3px rgba(10, 31, 68, 0.22); }
.ez-funnel-outcome.outcome-low-slo   .ez-funnel-outcome-dot { background: #0EA5E9; box-shadow: 0 0 0 3px rgba(14, 165, 233, 0.22); }
.ez-funnel-outcome.outcome-low-offer .ez-funnel-outcome-dot { background: #38BDF8; box-shadow: 0 0 0 3px rgba(56, 189, 248, 0.22); }
.ez-funnel-outcome.outcome-low-call  .ez-funnel-outcome-dot { background: #6366F1; box-shadow: 0 0 0 3px rgba(99, 102, 241, 0.22); }

.ez-funnel-outcome-label {
  font-size: 9.5px;
  letter-spacing: 0.10em;
  font-weight: 800;
  text-transform: uppercase;
  color: var(--ez-ink);
}
.ez-funnel-outcome-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.ez-funnel-outcome-sub {
  font-size: 10px;
  color: var(--ez-mute);
  letter-spacing: 0.02em;
  font-variant-numeric: tabular-nums;
}
.ez-funnel-outcome-count {
  font-size: 16px;
  font-weight: 800;
  color: var(--ez-navy);
  letter-spacing: -0.01em;
  font-variant-numeric: tabular-nums;
}
.ez-funnel-outcome.outcome-high-call .ez-funnel-outcome-count { color: var(--ez-deep); }

/* Chip layer + the travelling chips themselves */
.ez-funnel-chips {
  position: absolute;
  inset: 0;
  pointer-events: none;
  z-index: 4;
}
.ez-funnel-chip {
  position: absolute;
  top: 50%;
  left: -120px;
  padding: 6px 10px;
  border-radius: 10px;
  background: linear-gradient(180deg, #FFFFFF 0%, #F0F9FF 100%);
  border: 1px solid var(--ez-line-strong);
  box-shadow:
    0 10px 22px -10px rgba(14, 165, 233, 0.45),
    0 4px 10px -4px rgba(30, 58, 138, 0.20),
    inset 0 1px 0 rgba(255,255,255,0.9);
  display: inline-flex;
  align-items: center;
  gap: 7px;
  white-space: nowrap;
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  transform-origin: center;
  animation-name: ezFunnelChip;
  animation-duration: 12s;
  animation-iteration-count: infinite;
  animation-timing-function: cubic-bezier(.55, .05, .35, .95);
  animation-fill-mode: both;
  will-change: left, top, transform, opacity;
}
.ez-funnel-chip-intent {
  width: 7px; height: 7px;
  border-radius: 999px;
  flex: 0 0 auto;
}
.ez-funnel-chip-intent.intent-dot-hot  { background: #DC2626; box-shadow: 0 0 0 3px rgba(220, 38, 38, 0.18); }
.ez-funnel-chip-intent.intent-dot-warm { background: #F59E0B; box-shadow: 0 0 0 3px rgba(245, 158, 11, 0.18); }
.ez-funnel-chip-intent.intent-dot-cold { background: #38BDF8; box-shadow: 0 0 0 3px rgba(56, 189, 248, 0.18); }
.ez-funnel-chip-id {
  color: var(--ez-mute);
  font-weight: 600;
  letter-spacing: 0.04em;
}
.ez-funnel-chip-amt {
  color: var(--ez-ink);
  font-weight: 700;
  letter-spacing: -0.01em;
}

/* Chip motion — multi-stage keyframe representing the tree traversal:
     0–6%    spawn off-board
     6–18%   LEAD IN box        (left ≈ 8%, top 50%)
     18–32%  SMART CHECK box    (left ≈ 24%, top 50%)
     32–48%  branch UP or DOWN to the VSL lane (Y diverges; X glides to ~48%)
     48–62%  VSL box            (left ≈ 48%, top = upper 24% / lower 76%)
     62–84%  ride to leaf       (X glides to ~88%, Y diverges per leaf)
     84–100% sit then fade
   Per-path classes set --chip-vsl-top (the VSL lane Y) and
   --chip-end-top (the leaf Y) so a single keyframe drives all 4 paths. */
@keyframes ezFunnelChip {
  0% {
    left: -8%;
    top: 50%;
    transform: translate(-50%, -50%) translateZ(20px) scale(0.85);
    opacity: 0;
  }
  6% {
    left: 8%;
    top: 50%;
    transform: translate(-50%, -50%) translateZ(20px) scale(1);
    opacity: 1;
  }
  18% {
    left: 8%;
    top: 50%;
    transform: translate(-50%, -50%) translateZ(20px) scale(1);
    opacity: 1;
  }
  32% {
    /* SMART CHECK — branching pivot */
    left: 24%;
    top: 50%;
    transform: translate(-50%, -50%) translateZ(20px) scale(1);
    opacity: 1;
  }
  48% {
    /* arriving at VSL lane */
    left: 48%;
    top: var(--chip-vsl-top, 50%);
    transform: translate(-50%, -50%) translateZ(20px) scale(1);
    opacity: 1;
  }
  62% {
    /* dwelling on the VSL box */
    left: 48%;
    top: var(--chip-vsl-top, 50%);
    transform: translate(-50%, -50%) translateZ(20px) scale(1);
    opacity: 1;
  }
  84% {
    /* arriving at leaf */
    left: 86%;
    top: var(--chip-end-top, 50%);
    transform: translate(-50%, -50%) translateZ(18px) scale(0.95);
    opacity: 1;
  }
  100% {
    left: 90%;
    top: var(--chip-end-top, 50%);
    transform: translate(-50%, -50%) translateZ(18px) scale(0.85);
    opacity: 0;
  }
}

/* Per-path Y coordinates. The VSL lane Y is shared within branch:
     - high-call uses upper VSL lane (24%) and lands at upper leaf (24%)
     - low-slo   uses lower VSL lane (76%) and lands at SLO leaf  (59%)
     - low-offer uses lower VSL lane (76%) and lands at offer leaf (76%)
     - low-call  uses lower VSL lane (76%) and lands at call leaf  (93%)
   Matches the SVG edge end-points and the outcome leaf top: values. */
.ez-funnel-chip.path-high-call { --chip-vsl-top: 24%; --chip-end-top: 24%; }
.ez-funnel-chip.path-low-slo   { --chip-vsl-top: 76%; --chip-end-top: 59%; }
.ez-funnel-chip.path-low-offer { --chip-vsl-top: 76%; --chip-end-top: 76%; }
.ez-funnel-chip.path-low-call  { --chip-vsl-top: 76%; --chip-end-top: 93%; }

@media (prefers-reduced-motion: reduce) {
  /* Park chips at their destination leaves for a static diagram. */
  .ez-funnel-chip {
    animation: none;
    opacity: 1;
    left: 86%;
    top: var(--chip-end-top, 50%);
    transform: translate(-50%, -50%);
  }
}

/* Funnel footer — intent legend + tagline */
.ez-funnel-legend {
  display: flex;
  align-items: center;
  gap: 14px;
  flex-wrap: wrap;
  margin-top: 14px;
  padding: 10px 14px;
  border-radius: 10px;
  background: rgba(255,255,255,0.72);
  border: 1px solid var(--ez-line);
  font-size: 11px;
  color: var(--ez-mute);
}
.ez-funnel-legend-item {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-weight: 600;
  letter-spacing: 0.04em;
  color: var(--ez-ink-2);
}
.ez-funnel-legend-dot {
  width: 8px; height: 8px;
  border-radius: 999px;
}
.ez-funnel-legend-dot.dot-hot  { background: #DC2626; }
.ez-funnel-legend-dot.dot-warm { background: #F59E0B; }
.ez-funnel-legend-dot.dot-cold { background: #38BDF8; }
.ez-funnel-legend-sep { color: var(--ez-faint); }
.ez-funnel-legend-note {
  font-size: 11px;
  color: var(--ez-mute);
  letter-spacing: 0.01em;
  line-height: 1.4;
  flex: 1 1 280px;
  min-width: 0;
}

/* Responsive — compress nodes on narrow viewports; fall back to a
   vertical stacked diagram on mobile so the routing logic is still
   readable without a scrollbar. */
@media (max-width: 1100px) {
  .ez-funnel-board { height: 500px; }
  .ez-funnel-stage-box { width: 120px; padding: 10px; }
  .ez-funnel-vsl-box { width: 130px; padding: 10px; }
  .ez-funnel-outcomes { width: 180px; }
  .ez-funnel-stage-label { font-size: 10px; }
}
@media (max-width: 860px) {
  .ez-funnel-board {
    height: auto;
    min-height: 640px;
    transform: none;
    display: grid;
    grid-template-columns: 1fr;
    gap: 10px;
    padding: 8px;
  }
  .ez-funnel-svg { display: none; }
  .ez-funnel-stages,
  .ez-funnel-vsls {
    position: relative;
    inset: auto;
    display: grid;
    gap: 8px;
  }
  .ez-funnel-stages {
    grid-template-columns: repeat(2, 1fr);
  }
  .ez-funnel-vsls {
    grid-template-columns: repeat(2, 1fr);
  }
  .ez-funnel-stage-box,
  .ez-funnel-vsl-box {
    position: relative;
    top: auto; left: auto;
    width: auto;
    transform: none !important;
  }
  .ez-funnel-outcomes {
    position: relative;
    width: auto;
    top: auto; bottom: auto; right: auto;
    display: grid;
    grid-template-columns: repeat(2, 1fr);
    gap: 8px;
    margin-top: 6px;
  }
  .ez-funnel-outcome {
    position: relative;
    top: auto !important;
    right: auto; left: auto;
    transform: none;
  }
  .ez-funnel-chips { display: none; }
}
`;
