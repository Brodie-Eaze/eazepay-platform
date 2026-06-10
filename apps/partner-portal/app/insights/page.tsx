import Link from 'next/link';
import { Panel, PanelHeader, PanelBody } from '../../components/ae-panel';
import { applications, partners } from '../../lib/master-data';

/**
 * Master Insights — the daily-driver intelligence page, A&E command-center
 * anatomy (navy hero band → funnel + decline → vertical + top partners →
 * Commentary).
 *
 * ONE honesty rule governs this page: every number is derived at render
 * from the application records the platform actually has
 * (lib/master-data.ts applications[]). No latency metrics, no control
 * cohorts, no STIP / override / adverse-action ops metrics, no synthetic
 * sparkline series. The page has no period state, so there is no period
 * selector and no fake "last 30 days" window — the eyebrow states the
 * actual record window computed from the data. With no prior-period data
 * there are NO deltas anywhere.
 */

/* ----------------------------------------------------------------------- */
/*  Formatting helpers                                                      */
/* ----------------------------------------------------------------------- */

const fmtUsd = (cents: number) => `$${Math.round(cents / 100).toLocaleString('en-US')}`;
const fmtPct = (n: number, decimals = 1) => `${(n * 100).toFixed(decimals)}%`;

const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
function fmtDay(iso: string | undefined): string {
  if (!iso) return '—';
  const [y, m, d] = iso.split('-');
  if (!y || !m || !d) return iso;
  return `${MONTHS[Number(m) - 1] ?? ''} ${Number(d)}, ${y}`;
}

/* ----------------------------------------------------------------------- */
/*  Derivations — every figure on this page traces to applications[]        */
/* ----------------------------------------------------------------------- */

const totalApps = applications.length;
const fundedApps = applications.filter((a) => a.status === 'funded');
const fundedCount = fundedApps.length;
const fundedCents = fundedApps.reduce((s, a) => s + a.amountCents, 0);

const approvedPlus = applications.filter(
  (a) => a.status === 'approved' || a.status === 'funded',
).length;
const declinedCount = applications.filter((a) => a.status === 'declined').length;
const decidedCount = approvedPlus + declinedCount;
const inReviewPlus = applications.filter((a) => a.status !== 'submitted').length;

const approvalRate = decidedCount > 0 ? approvedPlus / decidedCount : null;
const declineRate = decidedCount > 0 ? declinedCount / decidedCount : null;
const avgDealCents = fundedCount > 0 ? Math.round(fundedCents / fundedCount) : null;
const pullThrough = totalApps > 0 ? fundedCount / totalApps : null;

/* Actual record window — derived from the data, never an invented period. */
const sortedDates = applications.map((a) => a.date).sort();
const recordWindow = `${fmtDay(sortedDates[0])} – ${fmtDay(sortedDates[sortedDates.length - 1])}`;

/* Funnel — cumulative "reached at least this stage" from status counts. */
const funnelStages = [
  { label: 'Submitted', count: totalApps, sub: 'all application records' },
  { label: 'In review or beyond', count: inReviewPlus, sub: 'in_review + decided' },
  { label: 'Approved', count: approvedPlus, sub: 'approved + funded' },
  { label: 'Funded', count: fundedCount, sub: 'status = funded' },
];

/* By vertical — grouped on the application product field. */
const VERTICALS = [
  { key: 'med-pay', label: 'MedPay' },
  { key: 'trade-pay', label: 'TradePay' },
  { key: 'coach-pay', label: 'CoachPay' },
] as const;

const verticalRows = VERTICALS.map((v) => {
  const rows = applications.filter((a) => a.product === v.key);
  const funded = rows.filter((a) => a.status === 'funded');
  const approved = rows.filter((a) => a.status === 'approved').length + funded.length;
  const declined = rows.filter((a) => a.status === 'declined').length;
  const decided = approved + declined;
  return {
    label: v.label,
    apps: rows.length,
    fundedCount: funded.length,
    fundedCents: funded.reduce((s, a) => s + a.amountCents, 0),
    approvalRate: decided > 0 ? approved / decided : null,
  };
});

/* Top partners — grouped on funded applications' partner field; links
 * resolve through the partner roster so each row lands on its control
 * panel. All-time, because the records carry no period dimension. */
const partnerAgg = new Map<string, { name: string; cents: number; count: number }>();
for (const a of fundedApps) {
  const cur = partnerAgg.get(a.partner) ?? { name: a.partner, cents: 0, count: 0 };
  cur.cents += a.amountCents;
  cur.count += 1;
  partnerAgg.set(a.partner, cur);
}
const topPartners = [...partnerAgg.values()]
  .sort((a, b) => b.cents - a.cents)
  .slice(0, 5)
  .map((p) => ({
    ...p,
    id: partners.find((row) => row.legalName === p.name)?.id ?? null,
  }));

/* Strongest vertical for the Commentary — computed, not asserted. */
const strongestVertical = [...verticalRows].sort((a, b) => b.fundedCents - a.fundedCents)[0];
const topPartner = topPartners[0];

/* Commentary — template strings from the SAME aggregates rendered above.
 * No LLM, no narrative invention: every clause cites a number on this page. */
const commentary: string[] = [
  `${fmtUsd(fundedCents)} funded across ${fundedCount} loan${fundedCount === 1 ? '' : 's'} from ${totalApps} applications on record (${recordWindow}).`,
  approvalRate !== null
    ? `Approval rate ${fmtPct(approvalRate)} — ${approvedPlus} of ${decidedCount} decided applications approved or funded; ${declinedCount} declined.`
    : 'No decided applications yet — approval rate not computable.',
  strongestVertical
    ? `${strongestVertical.label} is the strongest vertical (${fmtUsd(strongestVertical.fundedCents)} funded across ${strongestVertical.fundedCount} loan${strongestVertical.fundedCount === 1 ? '' : 's'}); ${verticalRows
        .filter((v) => v !== strongestVertical)
        .map((v) => `${v.label} ${fmtUsd(v.fundedCents)}`)
        .join(' · ')}.`
    : 'No vertical activity on record.',
  topPartner
    ? `Top partner: ${topPartner.name} (${fmtUsd(topPartner.cents)} funded · ${topPartner.count} loan${topPartner.count === 1 ? '' : 's'}).`
    : 'No funded partner activity on record.',
];

/* ----------------------------------------------------------------------- */
/*  Decline-reason taxonomy — brand-level mix.                              */
/*                                                                          */
/*  The application records carry no decline-reason field, so reasons       */
/*  cannot be derived per-application. This is the brand-level taxonomy     */
/*  ({code,label,pct}) mirrored from the brand insights PROFILES            */
/*  (app/v/[brand]/insights/page.tsx) — top 3 per brand, pct = share of     */
/*  that brand's declines. Labeled as brand-level mix in the panel so the   */
/*  provenance is explicit.                                                 */
/*                                                                          */
/*  Reason LABELS use the standard vertical-agnostic decline set — credit  */
/*  score · DTI · income · credit lines · delinquencies — so the same      */
/*  taxonomy reads across every vertical. The mix (which reasons rank, and  */
/*  the pct shares) stays brand-level; only the label vocabulary is shared. */
/* ----------------------------------------------------------------------- */

const BRAND_DECLINE_MIX: Array<{
  brand: string;
  reasons: Array<{ code: string; label: string; pct: number }>;
}> = [
  {
    brand: 'MedPay',
    reasons: [
      { code: 'credit_score', label: 'Credit score', pct: 24 },
      { code: 'income', label: 'Income', pct: 19 },
      { code: 'dti', label: 'DTI', pct: 17 },
    ],
  },
  {
    brand: 'TradePay',
    reasons: [
      { code: 'dti', label: 'DTI', pct: 26 },
      { code: 'credit_lines', label: 'Credit lines', pct: 18 },
      { code: 'credit_score', label: 'Credit score', pct: 17 },
    ],
  },
  {
    brand: 'CoachPay',
    reasons: [
      { code: 'income', label: 'Income', pct: 23 },
      { code: 'credit_score', label: 'Credit score', pct: 19 },
      { code: 'delinquencies', label: 'Delinquencies', pct: 16 },
    ],
  },
];

const MAX_REASON_PCT = Math.max(
  ...BRAND_DECLINE_MIX.flatMap((b) => b.reasons.map((r) => r.pct)),
  1,
);

/* ----------------------------------------------------------------------- */
/*  A&E table chrome — same grid pattern as the partner control panel.      */
/* ----------------------------------------------------------------------- */

const TBL_HEAD =
  'grid grid-cols-12 px-5 py-3 text-[11px] uppercase tracking-[0.08em] font-medium text-muted border-b border-line2';
const TBL_ROW = 'grid grid-cols-12 items-center px-5 py-3 text-[12px] border-b border-line2 last:border-b-0 hover:bg-paper/70';

function HeroKpi({ label, value, hint }: { label: string; value: React.ReactNode; hint?: string }) {
  return (
    <div>
      <p className="text-[10px] font-medium uppercase tracking-[0.12em] text-white/45">{label}</p>
      <p className="numeric mt-0.5 text-[15px] font-semibold tracking-tight">{value}</p>
      {hint && <p className="text-[10px] leading-tight text-white/40">{hint}</p>}
    </div>
  );
}

/* ----------------------------------------------------------------------- */
/*  Page                                                                    */
/* ----------------------------------------------------------------------- */

export default function InsightsPage() {
  return (
    <div className="px-4 sm:px-7 pt-5 pb-8 space-y-4">
      {/* Breadcrumbs */}
      <nav
        aria-label="Breadcrumb"
        className="flex items-center gap-1.5 text-[10px] uppercase tracking-[0.1em] text-muted font-semibold flex-wrap"
      >
        <span>Master</span>
        <span className="text-soft" aria-hidden>
          /
        </span>
        <span aria-current="page">Insights</span>
      </nav>

      {/* Navy hero band — the A&E mission-control signature. */}
      <section className="relative overflow-hidden rounded-xl border border-ink2 bg-gradient-to-br from-[#0B1220] via-[#111d34] to-[#0F172A] p-4 text-white lg:p-5">
        {/* ambient grid */}
        <div
          aria-hidden
          className="pointer-events-none absolute inset-0 opacity-[0.06]"
          style={{
            backgroundImage:
              'linear-gradient(rgba(255,255,255,0.4) 1px, transparent 1px), linear-gradient(90deg, rgba(255,255,255,0.4) 1px, transparent 1px)',
            backgroundSize: '32px 32px',
          }}
        />
        {/* glow blob */}
        <div
          aria-hidden
          className="pointer-events-none absolute -right-24 -top-24 h-[300px] w-[300px] rounded-full opacity-25"
          style={{
            background: 'radial-gradient(circle, rgba(96,165,250,0.7) 0%, rgba(96,165,250,0) 70%)',
          }}
        />
        <div className="relative">
          <p className="text-[10px] font-semibold uppercase tracking-[0.16em] text-white/45">
            INSIGHTS · PIPELINE &amp; FUNDING · RECORDS {recordWindow}
          </p>
          <h1 className="mt-1.5 text-[15px] font-semibold tracking-tight">Pipeline &amp; funding</h1>
          <p className="numeric mt-2 text-[30px] font-bold leading-none tracking-tight">
            {fmtUsd(fundedCents)}
          </p>
          <p className="mt-1.5 text-[11px] text-white/40">
            total funded · sum of funded applications&apos; amounts · {fundedCount} loans
          </p>

          {/* KPI rail — five numbers, each with its derivation. */}
          <div className="mt-4 grid grid-cols-2 gap-x-6 gap-y-3 border-t border-white/10 pt-3 md:grid-cols-3 lg:grid-cols-5">
            <HeroKpi
              label="Applications received"
              value={String(totalApps)}
              hint="all application records"
            />
            <HeroKpi
              label="Approval rate"
              value={approvalRate !== null ? fmtPct(approvalRate) : '—'}
              hint={
                decidedCount > 0
                  ? `${approvedPlus} of ${decidedCount} decided`
                  : 'no decided applications'
              }
            />
            <HeroKpi label="Funded loans" value={String(fundedCount)} hint="status = funded" />
            <HeroKpi
              label="Avg deal"
              value={avgDealCents !== null ? fmtUsd(avgDealCents) : '—'}
              hint="per funded loan"
            />
            <HeroKpi
              label="Pull-through"
              value={pullThrough !== null ? fmtPct(pullThrough) : '—'}
              hint={`${fundedCount} funded of ${totalApps} received`}
            />
          </div>
        </div>
      </section>

      {/* Row 1 — funnel + decline insight. items-start so the shorter
          funnel panel sizes to its own content instead of stretching to
          match the taller decline panel (kills the big white gap). */}
      <div className="grid grid-cols-1 items-start gap-4 xl:grid-cols-2">
        <Panel>
          <PanelHeader
            title="Pipeline funnel"
            description="Each stage counts applications that reached at least that status"
            action={
              <span className="numeric text-[11px] text-soft">
                {pullThrough !== null ? `${fmtPct(pullThrough)} end-to-end` : '—'}
              </span>
            }
          />
          <PanelBody className="space-y-1">
            {funnelStages.map((s, i) => {
              const widthPct = totalApps > 0 ? (s.count / totalApps) * 100 : 0;
              const prev = funnelStages[i - 1];
              const drop = prev ? prev.count - s.count : null;
              return (
                <div key={s.label}>
                  {drop !== null && prev && (
                    <p className="numeric py-1 pl-1 text-[10.5px] text-soft">
                      − {drop} between {prev.label.toLowerCase()} → {s.label.toLowerCase()} (−
                      {fmtPct(prev.count > 0 ? drop / prev.count : 0)})
                    </p>
                  )}
                  <div className="grid grid-cols-[150px_1fr_88px] items-center gap-3">
                    <div className="min-w-0">
                      <p className="text-[12px] font-medium text-ink truncate">{s.label}</p>
                      <p className="text-[10px] text-soft truncate">{s.sub}</p>
                    </div>
                    <div className="relative h-5 overflow-hidden rounded bg-line2">
                      {/* same softer A&E light blue (#93C5FD) as the decline
                          bars — consistent across the Insights page per Brodie. */}
                      <div
                        className="absolute inset-y-0 left-0 rounded"
                        style={{ width: `${Math.max(widthPct, 2)}%`, background: '#93C5FD' }}
                      />
                    </div>
                    <p className="numeric text-right text-[12px] text-ink2">
                      <span className="font-semibold text-ink">{s.count}</span>
                      <span className="text-muted">
                        {' '}
                        · {fmtPct(totalApps > 0 ? s.count / totalApps : 0, 0)}
                      </span>
                    </p>
                  </div>
                </div>
              );
            })}
            <p className="pt-3 text-[10.5px] text-soft">
              % of submitted · pure status counts from application records — no stage timing data
              exists, so none is shown.
            </p>
          </PanelBody>
        </Panel>

        <Panel>
          <PanelHeader
            title="Decline insight"
            description="Decline reasons · brand-level mix"
            action={
              <span className="numeric text-[11px] text-soft">
                {declineRate !== null ? `${fmtPct(declineRate)} of decided` : '—'}
              </span>
            }
          />
          <PanelBody>
            <div className="flex items-baseline gap-4 border-b border-line2 pb-3">
              <div>
                <p className="eyebrow">Declined</p>
                <p className="numeric text-[22px] font-semibold tracking-tight text-ink">
                  {declinedCount}
                </p>
              </div>
              <div>
                <p className="eyebrow">Decline rate</p>
                <p className="numeric text-[22px] font-semibold tracking-tight text-ink">
                  {declineRate !== null ? fmtPct(declineRate) : '—'}
                </p>
                <p className="text-[10px] text-soft">of {decidedCount} decided</p>
              </div>
            </div>
            <div className="mt-3 space-y-3">
              {BRAND_DECLINE_MIX.map((b) => (
                <div key={b.brand}>
                  <p className="eyebrow mb-1.5">{b.brand}</p>
                  <div className="space-y-1.5">
                    {b.reasons.map((r) => (
                      <div
                        key={r.code}
                        className="grid grid-cols-[180px_1fr_40px] items-center gap-3"
                      >
                        <p className="truncate text-[11.5px] text-ink2">{r.label}</p>
                        <div className="bar-track">
                          {/* softer A&E tint (blue-300 #93C5FD) for the decline
                              bars — overrides bar-fill's bright #3b82f6 here only,
                              the shared theme class is untouched. */}
                          <div
                            className="bar-fill"
                            style={{
                              width: `${(r.pct / MAX_REASON_PCT) * 100}%`,
                              background: '#93C5FD',
                            }}
                          />
                        </div>
                        <p className="numeric text-right text-[11px] text-muted">{r.pct}%</p>
                      </div>
                    ))}
                  </div>
                </div>
              ))}
            </div>
            <p className="mt-3 text-[10.5px] text-soft">
              pct = share of that brand&apos;s declines (brand-level taxonomy — application
              records carry no per-application decline reason).
            </p>
          </PanelBody>
        </Panel>
      </div>

      {/* Row 2 — by vertical + top partners */}
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
        <Panel>
          <PanelHeader
            title="By vertical"
            description="Grouped on the application product field"
          />
          <PanelBody padded={false}>
            <div className={TBL_HEAD}>
              <div className="col-span-3">Vertical</div>
              <div className="col-span-2 text-right">Apps</div>
              <div className="col-span-2 text-right">Funded</div>
              <div className="col-span-3 text-right">Net funded $</div>
              <div className="col-span-2 text-right">Approval</div>
            </div>
            {verticalRows.map((v) => (
              <div key={v.label} className={TBL_ROW}>
                <div className="col-span-3 font-medium text-ink">{v.label}</div>
                <div className="numeric col-span-2 text-right text-ink2">{v.apps}</div>
                <div className="numeric col-span-2 text-right text-ink2">{v.fundedCount}</div>
                <div className="numeric col-span-3 text-right font-semibold text-ink">
                  {fmtUsd(v.fundedCents)}
                </div>
                <div className="numeric col-span-2 text-right text-ink2">
                  {v.approvalRate !== null ? fmtPct(v.approvalRate, 0) : '—'}
                </div>
              </div>
            ))}
            <div className="px-5 py-2.5 text-[10.5px] text-soft border-t border-line2">
              approval = (approved + funded) ÷ decided, within each vertical.
            </div>
          </PanelBody>
        </Panel>

        <Panel>
          <PanelHeader
            title="Top partners"
            description="By funded $ · all-time — records carry no period dimension"
            action={
              <Link href="/control-panel" className="text-xs text-blue-500 hover:underline">
                Control panel →
              </Link>
            }
          />
          <PanelBody padded={false}>
            {topPartners.length === 0 ? (
              <p className="px-5 py-4 text-sm text-soft">No funded applications on record.</p>
            ) : (
              topPartners.map((p) => (
                <div
                  key={p.name}
                  className="flex items-center justify-between gap-3 border-b border-line2 px-5 py-3 last:border-b-0 hover:bg-paper/70"
                >
                  {p.id ? (
                    <Link
                      href={`/control-panel/${p.id}`}
                      className="truncate text-[12.5px] font-medium text-ink hover:text-blue-500 hover:underline"
                    >
                      {p.name}
                    </Link>
                  ) : (
                    <span className="truncate text-[12.5px] font-medium text-ink">{p.name}</span>
                  )}
                  <p className="numeric shrink-0 text-right text-[12px] text-ink2">
                    <span className="font-semibold text-ink">{fmtUsd(p.cents)}</span>
                    <span className="text-muted">
                      {' '}
                      · {p.count} loan{p.count === 1 ? '' : 's'}
                    </span>
                  </p>
                </div>
              ))
            )}
          </PanelBody>
        </Panel>
      </div>

      {/* Commentary — the A&E signature. Quiet, derived, cites its own page. */}
      <Panel>
        <PanelHeader
          title="Commentary"
          description="Auto-derived from application records"
          action={
            <span className="inline-flex items-center rounded-md bg-blue-100 px-2 py-0.5 text-[11px] font-medium tracking-tight text-ink">
              derived
            </span>
          }
        />
        <PanelBody>
          <div className="space-y-2 text-sm text-ink2">
            {commentary.map((s, i) => (
              <p key={i}>{s}</p>
            ))}
          </div>
          <div className="mt-4 flex flex-wrap items-center gap-1.5">
            {[
              'derived',
              'all figures computed from application records',
              `records ${recordWindow}`,
              'no prior period on record — no deltas shown',
            ].map((chip) => (
              <span
                key={chip}
                className="inline-flex items-center rounded border border-line bg-paper px-1.5 py-0.5 text-[10px] text-muted"
              >
                {chip}
              </span>
            ))}
          </div>
        </PanelBody>
      </Panel>
    </div>
  );
}
