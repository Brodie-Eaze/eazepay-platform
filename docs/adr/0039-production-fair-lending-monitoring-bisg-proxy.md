# ADR-0039 — Production fair-lending monitoring over real decisions + BISG protected-class proxy

- Status: Accepted (build slice — HELD pre-merge with the rest of `feat/decision-engine`)
- Date: 2026-06-21
- Supersedes / extends: ADR-0029 (fairness posture), ADR-0033 (decision persistence + basis), ADR-0034 (decision tenant isolation / RLS), ADR-0037 (decision reliability + observability)
- Consensus P0: ELEVATION-AUDIT.md #6 — "No production fair-lending monitoring + no protected-class proxy"

## Context

The four-fifths / adverse-impact-ratio (AIR) **math** already exists and is sound:
`disparate-impact.ts` (pure ratio over tagged outcomes) and `fairness-gate.ts`
(the enforced seam that runs representative applicants through the real engine).
But it is only ever exercised by a **pre-launch CI fixture** (`engine-fairness-gate.spec.ts`,
`-v2.spec.ts`). Three gaps make it a launch-gate, not an operating control:

1. **Nothing runs it over real outcomes.** The persisted decision spine
   (`decision_records`, `decision_events`) is never read by a fairness job, so a
   scorecard drift that creates disparate impact in production is invisible.
2. **No protected-class proxy.** ECOA/Reg B (12 CFR 1002.6) forbids collecting a
   protected class for a non-mortgage credit decision, and we deliberately never
   store one on the decision pipeline. A disparate-impact analysis therefore
   needs an **imputed** class — the regulator-accepted method (CFPB _Using
   publicly available information to proxy for unidentified race and ethnicity_, 2014) is **BISG** (Bayesian Improved Surname Geocoding). We have none.
3. **The only fixture holds credit quality CONSTANT across groups**, so the gate
   can only ever catch a _binding knockout_ (e.g. a state-licensing redline),
   never a _scorecard-driven_ disparate impact (the harder, more realistic case).

This ADR adds the operating control while preserving the two non-negotiables:
the monitor is **read-only** (it never alters a decision — `behaviorChanged: false`),
and the imputed class is **monitoring-only** and is **never persisted onto the
queryable decision spine** (it never becomes a feature, never a basis input).

## The PII-vs-spine boundary (the load-bearing decision)

BISG needs two inputs per applicant: **surname** and a **geocode** (ideally
Census tract; ZIP/ZCTA acceptable; state alone is too coarse to be diagnostic).
Both are PII. On this platform they live **encrypted** (`ConsumerProfile`
AES-256-GCM blob / `HighsaleSnapshot`), NOT on the PII-free `decision_records` /
`decision_events` spine. The feature vector carries only a 2-letter `state`
(a quasi-identifier, never a protected class).

Decision:

- The **window read** the monitor runs over the spine returns **PII-free rows
  only**: `decisionId`, `disposition`, the proxy _bucket inputs that are already
  on the spine_ (`state`, `tier`, `brand`), and `decidedAt`. No surname, no ZIP,
  no FICO/DTI/income. This is the new `listDecisionsForFairLending(window)`
  repository method on `DecisionRepositoryPort` (+ Prisma + in-memory adapters).
- The **BISG surname + tract inputs** are obtained through a **sealed-path port**
  (`ProxyReferenceDataPort` + a `ProxyInputResolver` seam) that the production
  app binds to a reader of the encrypted `ConsumerProfile`/`HighsaleSnapshot`
  under the same KMS envelope the basis uses. In THIS worktree that binding does
  not exist; the monitor runs in **state-only degraded mode** (geocode = state),
  which is enough to detect a gross geographic redline but is explicitly **NOT**
  a production-grade BISG run. The job logs `proxyMode: 'state_only'` vs
  `'bisg_full'` so an operator can never mistake one for the other.
- The imputed class (`whiteP`, `blackP`, `hispanicP`, `asianP`, `aianP`,
  `multipleP`) is computed **in memory, used to bucket the AIR analysis, and
  discarded**. It is never written back to any row. There is no column for it
  and this ADR forbids adding one to the queryable spine.

This keeps the proxy exactly where ECOA wants it: a **separate, monitoring-only**
artifact that can never reach a decision.

## BISG machinery

`engine/bisg.ts` is standalone-pure (ADR-0027 — no IO, no `@prisma/client`):

1. **Surname prior** `P(race | surname)` from the Census surname list
   (the public `Names_2010Census` distribution — `pctwhite`, `pctblack`,
   `pcthispanic`, `pctapi`, `pctaian`, `pct2prace` per surname).
2. **Geographic prior** `P(race | geo)` from tract (or ZCTA) demographics.
3. **Bayesian update** combining them into a posterior `P(race | surname, geo)`
   via the CFPB-documented proportional product over geography, normalised across
   the six race/ethnicity categories. With only one signal present (surname OR
   geo) the method degrades to that single prior; with neither it abstains
   (`null` — the applicant is excluded from the AIR analysis, never bucketed to
   a default class).
4. **Bucketing** — for AIR we assign each applicant to its **argmax** posterior
   category (the standard discrete-assignment approach for a four-fifths table);
   the continuous posteriors are retained so a future weighted-AIR / SMD pass can
   use them without re-imputing.

The reference data is supplied through `ProxyReferenceDataPort` so prod loads the
real Census tables and tests/dev load a small **sample stub**
(`bisg-sample-reference.ts`). **The sample stub is NOT production data** — it
holds a handful of representative surnames + tracts purely to exercise the
machinery and the spec. _Production MUST load the real Census surname list +
tract/ZCTA demographics before the `bisg_full` mode is trusted_ (flagged in
`notes`).

## The monitor job + cron

`fair-lending-monitor.job.ts`:

- Reads `listDecisionsForFairLending({ since })` over a rolling window
  (default 25 months — the FCRA/Reg B retention floor already on the rows;
  configurable down to a recent operating window).
- Resolves each row to an imputed bucket via the proxy resolver (BISG full, or
  state-only degraded), derives `favorable = disposition === 'OFFERS'`, and runs
  the **existing** `disparateImpactGate` — the same pure function the launch gate
  uses (reuse, not re-implement). `disparate-impact.ts` / `fairness-gate.ts` are
  READ-ONLY here.
- Emits a structured `{ alert: true, sev: 'warning', signal: 'disparate_impact' }`
  line (the same shape the DLQ-backlog alert uses in `ds-pipeline-scheduler`) when
  the AIR crosses below 0.80, naming the flagged groups + the ratio. **Counts and
  rates only — never a row, an id, or a consumer datum.** It also computes a cheap
  secondary **standardized mean difference (SMD)** of selection rate between the
  most- and least-selected qualifying groups as a corroborating signal in the same
  line.
- Wired as a **leader-gated cron** alongside the existing schedulers in
  `ds-pipeline-scheduler.service.ts` under a fresh advisory-lock id `41017`
  (registry: 41011 webhook · 41012 audit drain · 41013 collection · 41014 label
  backfill · 41015 warehouse export · 41016 DLQ recovery · **41017 fair-lending
  monitor**). Cadence: daily (`0 0 7 * * *`, 07:00 UTC) — a fair-lending drift is
  a slow signal; daily is ample and keeps the read cheap. The handler is wrapped
  in try/finally so a throw never leaks the lock; the job itself is throw-free.

## Fixture changes

`fairness-population.ts`:

- **Varies credit quality across groups** by skewing the **tier mix** per region
  against a tier-incomplete catalog. The fairness catalog stays licensed in every
  state (geography is NOT the binding constraint), but one region is given a
  heavier share of the _worst_ tier so the engine's `tier_mismatch` knockout
  suppresses its offers at a higher rate — a **scorecard-driven** disparate impact
  the gate can now detect, not just a knockout redline. A second, balanced
  population (`FAIRNESS_POPULATION`) stays passing so the launch gate's green case
  is preserved; the new skewed population (`SCORECARD_DISPARITY_POPULATION`) is the
  one the new spec asserts the gate FAILS on.
- **Removes the documented no-op age proxy.** The old `AGE_PROXY_POPULATION` cohorts
  were functionally identical to the engine (term is not a `CanonicalPrequal` field,
  so both cohorts decided byte-identically — the spec only ever asserted trivial
  parity). That is a vacuous test that can never fail and misleads a reviewer into
  thinking age is monitored. It is replaced by the real scorecard-disparity cohort.
  `engine-fairness-gate.spec.ts` is updated to drop the age-proxy describe block and
  add the scorecard-disparity assertion; the existing region cases stay green.

## Alternatives considered

- **Persist the imputed class on `decision_events`** — rejected: it would put a
  protected-class proxy ON the pipeline, exactly the ECOA hazard the monitor exists
  to detect. Monitoring-only, in-memory, discard-after-bucket is the safe shape.
- **Run AIR continuously per-decision** — rejected: disparate impact is a
  population statistic, meaningless per applicant, and a per-decision proxy lookup
  would couple the hot path to PII. Batch, off the hot path, daily.
- **Add a fairness method to `DecisionMetricsPort`** — deferred: the port is
  READ-ONLY for this slice and the cardinality contract is tightly bounded. The
  structured `alert:true` log is the same wiring the DLQ-backlog alert already uses
  (ADR-0037); the OTel adapter in apps/api can pick the signal up later.

## Consequences

- A scorecard drift that creates disparate impact in production now produces a
  daily, alertable signal keyed off real outcomes — the operating control the
  audit required.
- The monitor is read-only and outcome-neutral: it never reads, writes, or
  influences a single decision. `behaviorChanged: false`.
- **Production gap (must close before relying on `bisg_full`):** load the real
  Census `Names_2010Census` surname list + tract/ZCTA demographic tables behind
  `ProxyReferenceDataPort`, and bind `ProxyInputResolver` to the sealed
  `ConsumerProfile`/`HighsaleSnapshot` surname+geocode reader. Until then the job
  runs in `state_only` degraded mode and says so in every log line.
- A fair-lending review of each scorecard version (SR 11-7) now has a runnable
  data source instead of a synthetic-only one.
