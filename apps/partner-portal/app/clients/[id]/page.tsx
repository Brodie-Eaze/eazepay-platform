'use client';
import { useMemo } from 'react';
import { useParams, notFound } from 'next/navigation';
import {
  PageBody,
  Money,
  InfoIcon,
  DocIcon,
  ClockIcon,
} from '@eazepay/ui/web';
import { Panel, PanelHeader, PanelBody } from '../../../components/ae-panel';
import {
  findClientProfile,
  profileToCsv,
  STATUS_LABEL,
  type ClientProfile,
} from '../../../lib/client-data';

/**
 * /clients/[id] — the full client profile: the Highsale JSON, mapped.
 *
 * The "100+ data points" laid out as dense A&E sections (label/value
 * grids). REAL fields (name, email, FICO, amount, status, vertical,
 * merchant, date) render as real; everything Highsale would enrich
 * (income, DTI, lines, delinquency, …) is deterministic-sample, derived
 * purely from the client's real FICO + amount and labelled as such.
 *
 * Export = a real CSV download (blob) of this client's profile, with a
 * Source column tagging every field real vs sample. "Re-pull from
 * Highsale" is an honest disabled TODO until the integration lands.
 */

export default function ClientProfilePage() {
  const params = useParams();
  const id = typeof params.id === 'string' ? params.id : Array.isArray(params.id) ? params.id[0] : '';
  const profile = useMemo(() => (id ? findClientProfile(id) : null), [id]);

  if (!profile) {
    notFound();
  }
  const p = profile as ClientProfile;

  function exportCsv() {
    const csv = profileToCsv(p);
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `client-${p.id}-${p.name.replace(/\s+/g, '-').toLowerCase()}.csv`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }

  return (
    <>
      <PageBody>
        {/* Navy hero band — name + the headline (score · status · vertical ·
            amount requested). The A&E mission-control signature. */}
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
                  Client profile · {p.vertical} · {p.merchant}
                </p>
                <p className="mt-1.5 flex items-center gap-2.5 flex-wrap">
                  <span className="text-[18px] font-semibold tracking-tight">{p.name}</span>
                  <span className="inline-flex items-center px-2 py-0.5 rounded-md text-[11px] font-medium tracking-tight bg-white/10 text-white">
                    {STATUS_LABEL[p.status]}
                  </span>
                  <span className="inline-flex items-center px-2 py-0.5 rounded-md text-[11px] font-medium tracking-tight bg-white/10 text-white/75">
                    {p.band.label}
                  </span>
                </p>
                <p className="numeric mt-3 text-[30px] font-bold leading-none tracking-tight">
                  {p.fico}
                  <span className="ml-2 align-middle text-[12px] font-medium text-white/45">
                    FICO score
                  </span>
                </p>
                <p className="mt-2 text-[11px] text-white/45">
                  {p.email} · requested <Money cents={p.amountCents} noFractions /> · applied{' '}
                  {p.date} · client id {p.id}
                </p>
              </div>

              {/* Hero actions — real CSV export + honest disabled re-pull. */}
              <div className="shrink-0 flex items-center gap-2 flex-wrap justify-end">
                <button
                  type="button"
                  onClick={exportCsv}
                  className="inline-flex items-center gap-1.5 text-xs px-3 py-1.5 rounded-md border border-white/15 text-white transition hover:bg-white/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/60"
                >
                  <DocIcon size={13} aria-hidden /> Export profile (CSV)
                </button>
                <button
                  type="button"
                  disabled
                  title="Highsale API integration pending"
                  aria-disabled="true"
                  className="inline-flex items-center gap-1.5 text-xs px-3 py-1.5 rounded-md border border-white/10 text-white/40 cursor-not-allowed"
                >
                  <ClockIcon size={13} aria-hidden /> Re-pull from Highsale
                </button>
              </div>
            </div>
          </div>
        </section>

        {/* Honest banner — same contract as the list page. */}
        <div
          className="mt-4 mb-5 flex items-start gap-2 rounded-lg border border-line bg-paper px-3.5 py-2.5 text-[12px] leading-snug text-muted"
          role="note"
        >
          <InfoIcon size={14} className="mt-0.5 shrink-0 text-soft" aria-hidden />
          <p>
            <span className="font-medium text-ink2">Sample profile · pending Highsale API.</span>{' '}
            Fields tagged <SampleTag inline /> are deterministic samples derived from this client's
            real FICO + amount — stable and self-consistent, but not live. Fields tagged{' '}
            <RealTag inline /> are the actual application data.
          </p>
        </div>

        {/* Dense data sections — the mapped "100+ data points". */}
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <Section title="Identity" hint="real + sample">
            <Row label="Full name" value={p.name} source="real" />
            <Row label="Email" value={p.email} source="real" />
            <Row label="Phone" value={p.phone} source="sample" />
            <Row label="Date of birth" value={p.dobMasked} source="sample" />
            <Row label="State" value={p.addressState} source="sample" />
            <Row label="Vertical" value={p.vertical} source="real" />
            <Row label="Merchant" value={p.merchant} source="real" />
            <Row label="Application date" value={p.date} source="real" />
          </Section>

          <Section title="Credit profile" hint="FICO real · depth sample">
            <Row label="FICO score" value={String(p.fico)} source="real" numeric />
            <Row label="Score band" value={p.scoreBandLabel} source="real" />
            <Row label="Hard inquiries (12mo)" value={String(p.inquiries12mo)} source="sample" numeric />
            <Row
              label="Oldest account"
              value={`${p.oldestAccountMonths} mo`}
              source="sample"
              numeric
            />
            <Row label="Open accounts" value={String(p.openAccounts)} source="sample" numeric />
          </Section>

          <Section title="Income & capacity" hint="sample">
            <Row
              label="Annual income"
              value={<Money cents={p.annualIncomeCents} noFractions />}
              source="sample"
              numeric
            />
            <Row
              label="Monthly income"
              value={<Money cents={p.monthlyIncomeCents} noFractions />}
              source="sample"
              numeric
            />
            <Row label="Employment status" value={p.employmentStatus} source="sample" />
            <Row label="DTI ratio" value={`${p.dti}%`} source="sample" numeric />
            <Row
              label="Available credit"
              value={<Money cents={p.availableCreditCents} noFractions />}
              source="sample"
              numeric
            />
            <Row label="Credit utilisation" value={`${p.utilizationPct}%`} source="sample" numeric />
          </Section>

          <Section title="Lines of credit" hint="sample">
            <Row label="Revolving lines" value={String(p.revolvingLines)} source="sample" numeric />
            <Row
              label="Installment lines"
              value={String(p.installmentLines)}
              source="sample"
              numeric
            />
            <Row
              label="Total credit limit"
              value={<Money cents={p.totalCreditLimitCents} noFractions />}
              source="sample"
              numeric
            />
            <Row
              label="Total balance"
              value={<Money cents={p.totalBalanceCents} noFractions />}
              source="sample"
              numeric
            />
          </Section>

          <Section title="Risk markers" hint="sample">
            <Row label="Delinquencies · 30d" value={String(p.delinquencies30)} source="sample" numeric caution={p.delinquencies30 > 0} />
            <Row label="Delinquencies · 60d" value={String(p.delinquencies60)} source="sample" numeric caution={p.delinquencies60 > 0} />
            <Row label="Delinquencies · 90d" value={String(p.delinquencies90)} source="sample" numeric caution={p.delinquencies90 > 0} />
            <Row label="Collections" value={String(p.collections)} source="sample" numeric caution={p.collections > 0} />
            <Row label="Public records" value={String(p.publicRecords)} source="sample" numeric caution={p.publicRecords > 0} />
            <Row label="Bankruptcies" value={String(p.bankruptcies)} source="sample" numeric caution={p.bankruptcies > 0} />
          </Section>

          <Section title="The application" hint="real">
            <Row
              label="Amount requested"
              value={<Money cents={p.amountCents} noFractions />}
              source="real"
              numeric
            />
            <Row label="Lender routed" value={p.lender} source="real" />
            <Row label="Status" value={STATUS_LABEL[p.status]} source="real" />
            <Row label="Application id" value={p.id} source="real" />
          </Section>
        </div>
      </PageBody>
    </>
  );
}

/* ----------------------------------------------------------------------- */
/*  Sub-components                                                          */
/* ----------------------------------------------------------------------- */

function Section({
  title,
  hint,
  children,
}: {
  title: string;
  hint?: string;
  children: React.ReactNode;
}) {
  return (
    <Panel>
      <PanelHeader title={title} description={hint} />
      <PanelBody padded={false}>
        <dl className="divide-y divide-line2">{children}</dl>
      </PanelBody>
    </Panel>
  );
}

/**
 * One label/value row. `source` drives the small real/sample tag so the
 * honesty contract is legible field-by-field. `caution` applies a MUTED
 * navy tint to a non-zero risk marker — never red (A&E palette).
 */
function Row({
  label,
  value,
  source,
  numeric = false,
  caution = false,
}: {
  label: string;
  value: React.ReactNode;
  source: 'real' | 'sample';
  numeric?: boolean;
  caution?: boolean;
}) {
  return (
    <div className="flex items-center justify-between gap-3 px-5 py-2.5">
      <dt className="flex items-center gap-2 text-[12px] text-muted min-w-0">
        <span className="truncate">{label}</span>
        {source === 'real' ? <RealTag /> : <SampleTag />}
      </dt>
      <dd
        className={`shrink-0 text-right text-[13px] font-medium ${
          numeric ? 'numeric' : ''
        } ${caution ? 'text-ink' : 'text-ink2'}`}
      >
        {caution && (
          <span
            className="mr-1.5 inline-block size-1.5 rounded-full bg-ink align-middle"
            aria-hidden
            title="Non-zero risk marker"
          />
        )}
        {value}
      </dd>
    </div>
  );
}

/* Real / sample tags — quiet, A&E palette only. Inline variant shrinks
 * for use inside running banner text. */
function RealTag({ inline = false }: { inline?: boolean }) {
  return (
    <span
      className={`inline-flex items-center rounded px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-[0.08em] bg-blue-100 text-ink ${
        inline ? 'align-middle' : ''
      }`}
    >
      Real
    </span>
  );
}

function SampleTag({ inline = false }: { inline?: boolean }) {
  return (
    <span
      className={`inline-flex items-center rounded px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-[0.08em] bg-line2 text-muted ${
        inline ? 'align-middle' : ''
      }`}
    >
      Sample
    </span>
  );
}
