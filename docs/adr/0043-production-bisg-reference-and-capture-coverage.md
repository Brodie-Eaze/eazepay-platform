# ADR-0043 — Production BISG reference data + sealed-path proxy resolver, and decision-capture coverage alerting

- Status: Accepted (build slice — HELD pre-merge with the rest of `feat/decision-engine`)
- Date: 2026-06-22
- Extends: ADR-0039 (production fair-lending monitoring + BISG proxy), ADR-0037 (decision reliability + observability), ADR-0033 (decision persistence + basis), ADR-0034 (decision tenant isolation / RLS), ADR-0027 (decision-engine placement / standalone-pure boundary)
- Consensus P0: closes the two production gaps ADR-0039 itself flagged in its Consequences section.

## Context

ADR-0039 shipped the operating fair-lending control (the monitor that runs the
existing four-fifths gate over real persisted decisions), but deliberately left
two gaps open — and SAID SO in its own Consequences section:

1. **`bisg_full` never engages.** Only `SampleProxyReferenceData` is bound
   (`orchestration.module.ts`) and no `PROXY_INPUT_RESOLVER` is bound, so the
   monitor runs in `state_only` degraded mode forever. State-level geocoding
   detects only a gross geographic redline; it is NOT a production-grade BISG run.
   A scorecard-driven disparate impact concentrated WITHIN a state is invisible.
2. **Disparate impact can hide behind dropped capture events.** `captureEvent`
   is best-effort and swallowed on failure (`persistence.prisma.ts` /
   `safeCaptureEvent`). The monitor's window read INNER-JOINs `decision_records`
   to `decision_events`, so any decision whose capture was dropped is **silently
   excluded** from the AIR analysis. If capture failures are not random — e.g. a
   particular brand/region's events drop more — the disparity quietly disappears
   from the monitored population. There is no signal when this happens.

This ADR closes both, preserving every ADR-0039 non-negotiable: the monitor stays
**read-only** (`behaviorChanged: false`), the imputed class is **monitoring-only
and never persisted onto the queryable spine**, and the engine package stays
**standalone-pure** (ADR-0027 — no IO, no `@prisma/client`, no `@opentelemetry/*`
in the engine).

## B5 — Production BISG reference data + sealed-path resolver

### Reference data (the public-domain Census tables)

`ProxyReferenceDataPort` (ADR-0039) is a synchronous, pure lookup seam. The
production data is the **public-domain** 2010 Census Surname List
(`Names_2010Census`: pctwhite / pctblack / pcthispanic / pctapi / pctaian /
pct2prace per surname) plus tract/ZCTA race-ethnicity demographics. Both are
distributed by the U.S. Census Bureau as public-domain works — no licensing, no
PII (they are population aggregates, not individuals).

Two new modules, split by the standalone-pure boundary:

- **`engine/census-proxy-reference.ts` (pure).** A `CensusProxyReferenceData`
  adapter that holds two in-memory `Map`s (surname → prior, geoKey → prior) built
  from already-parsed records. Pure: no IO, no `fs`, no DB — it is constructed
  from records a loader hands it. The lookup path is O(1) map gets, identical
  shape to `SampleProxyReferenceData`, so the monitor is unchanged. Surname keys
  are normalised through the existing `normalizeSurname`. The `api` Census column
  folds into `asian` exactly as the sample stub documents. A row whose
  percentages do not normalise (all-zero) is skipped at build time.
- **`census-reference-loader.ts` (IO, NOT pure).** Reads the Census files from a
  **configured path** (`CENSUS_SURNAME_PATH`, `CENSUS_GEO_PATH`) — a local file
  or an object-storage-synced path — parses the documented CSV columns, and
  builds a `CensusProxyReferenceData`. This is the IO boundary; it lives outside
  the pure engine. **The ~150k-row Census dataset is NOT committed** (clean-repo
  rail): the loader reads it from the configured path, a provisioning script
  (`scripts/provision-census-bisg.sh`) documents how to fetch it, and only a
  **small representative fixture** (`test/fixtures/census-bisg-sample.surnames.csv`
  - `…geo.csv`) is committed to exercise the loader + adapter in CI.

### Sealed-path resolver (the PII boundary)

ADR-0039 defined `ProxyInputResolver` (surname + geoKey per row) but left it
unbound. This ADR adds the **production binding** in `apps/api`:
`SealedProxyInputResolver`. It is the only component that touches consumer PII for
fair-lending, and it honours the PII-first rails:

- **Encrypted at rest, decrypted under the same KMS envelope the basis uses.** It
  reads surname from the encrypted `ConsumerProfile` PII blob via the existing
  `BASIS_CIPHER_PORT` / `PiiVaultService` envelope (the same seam the decision
  basis uses), and geocode (`residentState` today; tract/ZCTA when geocoding is
  wired) from the queryable columns. No new plaintext PII column is added.
- **Access audited + tenant-scoped.** The resolver runs as the leader-gated
  system actor (population-wide fair-lending scope is correct — a per-tenant view
  would hide cross-tenant disparate impact, ADR-0039), and every PII access is
  written to the agent/audit log via the existing audit seam.
- **Monitoring-only + discarded.** The resolver returns `{ surname, geoKey }` IN
  MEMORY to the monitor, which imputes, buckets, and discards. Nothing is
  persisted back. This is exactly the ADR-0039 shape — the resolver merely makes
  `bisg_full` real instead of a documented stub.

The worktree-local `orchestration.module.ts` STILL binds only the sample
reference + no resolver (the encrypted-vault binding lives in `apps/api`, which
has `PiiVaultService`). The production wiring is documented + the apps/api
resolver is provided so prod flips to `bisg_full` by binding it. This keeps the
catalog-only `eazepay-decide` service (ADR-0027/0031) free of the PII vault it
does not need.

### ZIP → ZCTA crosswalk (the geo-key fix)

A follow-on defect found in the sealed resolver: it set the BISG geo key to the
consumer's `address.zip` — a **USPS 5-digit ZIP**. But `CensusProxyReferenceData.
geoPrior()` (and the production tract/ZCTA reference) is keyed by **ZCTA / tract
GEOID**, not by ZIP. A USPS ZIP is an operational delivery-route id; a ZCTA is the
Census's _areal_ approximation of it — they are **different key spaces** (PO-box /
point / military ZIPs have no ZCTA at all, and the numeric strings differ even
where they overlap). Handing a raw ZIP to `geoPrior(zip)` therefore **misses for a
large fraction of ZIPs and returns `null`**, which makes BISG silently drop the
geographic prior and degrade `bisg_full` toward **surname-only** — biasing the
disparate-impact verdict. That is the exact silent degradation this ADR + ADR-0039
forbid.

The fix adds a **public-domain ZIP→ZCTA crosswalk**, split by the standalone-pure
boundary, mirroring the surname/geo reference pattern:

- **`engine/zip-zcta-crosswalk.ts` (pure).** A `ZipZctaCrosswalk` adapter holding
  one in-memory `Map<zip5, zcta>`, built from parsed records. Pure: no IO. Exposes
  `zctaForZip(rawZip)` (normalises a ZIP+4 down to its 5-digit key; `null` on a
  miss) and `size()`. A miss is a real signal, not a silent degradation.
- **`zip-zcta-crosswalk-loader.ts` (IO, NOT pure).** Reads the crosswalk from a
  configured path (`ZIP_ZCTA_CROSSWALK_PATH`), parses the documented `zip,zcta`
  columns, and **throws on a 0-row load** (a wrong path would otherwise make every
  ZIP miss). The ~40k-row table is **public-domain (Census/HUD) and NOT committed**;
  a provisioning step (`scripts/provision-census-bisg.sh`) documents the fetch +
  column-map, and only a tiny fixture (`test/fixtures/zip-zcta-sample.csv`) ships.
- **`SealedProxyInputResolver`** now takes the crosswalk `@Optional()` and maps
  `address.zip` → ZCTA BEFORE handing the geo key to the monitor, so the key
  matches the reference. When **no crosswalk is bound** it falls back to passing
  the raw ZIP (no worse than before) but raises a **loud `geo_match_rate` alert**
  (`crosswalkBound:false`) — never silent. The apps/api composition root binds the
  crosswalk when `ZIP_ZCTA_CROSSWALK_PATH` is set (with the Census BISG paths).

### Geo-match-rate gauge + alert

The resolver tracks, per pass, how many profiles that **carried a ZIP** mapped to a
ZCTA (`matched / attempted`) and:

- emits a **geo-match-rate gauge** through a new optional `DecisionMetricsPort`
  method `recordGeoMatchRate(ratio)` (OTel instrument `decision_bisg_geo_match_rate`,
  no label, no PII — an aggregate over the pass); and
- raises a `{ alert: true, signal: 'geo_match_rate' }` line (the same alert shape
  as the disparate-impact + capture-coverage signals) when the rate drops below a
  threshold (default **0.90** — the crosswalk is inherently lossy, so a lower floor
  than capture-coverage's 0.99 is correct, but a drop below 90% means the geo prior
  is materially gone), OR immediately when no crosswalk is bound.

It never alerts on a zero-ZIP pass (no false zero): the denominator is profiles
that actually carried a ZIP. This makes a low ZCTA hit-rate — and the resulting
quiet degradation toward surname-only — **visible** instead of silent.

## B6 — Decision-capture coverage metric + alert

The monitor cannot see dropped events through its own (inner-join) window read,
so coverage must be measured against the AUTHORITATIVE record count, not the
joined view. New PII-FREE repository read `countCaptureCoverageForFairLending({
since })` returns two counts over the window: `decisions` (rows in
`decision_records`) and `captured` (rows in `decision_records` that HAVE a
`decision_events` row). Counts only — never a row, an id, or a consumer datum.

The monitor computes `coverage = captured / decisions` and:

- emits a **coverage gauge** through a new, optional `DecisionMetricsPort`
  method `recordCaptureCoverage(ratio, { proxyMode })` — bounded label, no PII,
  added to the closed allow-list + cardinality contract (ADR-0037);
- emits a structured `{ alert: true, signal: 'capture_coverage' }` line (the same
  alert shape the disparate-impact + DLQ-backlog signals use) when coverage drops
  **below a configurable threshold** (default 0.99 — capture is best-effort but a
  loss of more than 1% means the AIR population is materially incomplete and the
  disparate-impact verdict can no longer be trusted). The threshold is bound
  through the existing `FairLendingMonitorOptions`.

Why on the monitor (not the hot path): coverage is a population statistic over a
window, exactly like the AIR. Measuring it on the already-leader-gated, already-
PII-free daily monitor reuses the read, keeps the hot path untouched (capture
stays best-effort + swallowed), and co-locates the "can I trust today's AIR?"
signal with the AIR itself. A low-coverage line tells an operator the disparate-
impact verdict in the SAME pass is suspect.

`DecisionMetricsPort.recordCaptureCoverage` is OPTIONAL on the interface so every
existing adapter (and `NOOP_DECISION_METRICS`) stays valid; the monitor injects
the metrics port `@Optional()` and no-ops when unbound (every pure test, the
catalog-only decide service). The OTel adapter in `apps/api` adds one gauge
instrument `decision_capture_coverage`.

## Alternatives considered

- **Persist a tract/ZCTA column on the spine for `bisg_full`** — rejected: a fine
  geocode is a strong re-identifier and a race proxy; putting it on the queryable
  decision spine is the exact ECOA hazard the monitor exists to detect. It stays
  encrypted off-spine, read only by the sealed resolver.
- **Count coverage on the hot path (per decision)** — rejected: coverage is a
  population statistic, and a per-decision counter of "did capture succeed?" would
  couple the authoritative decision write to a metric it must never depend on.
  Best-effort capture stays best-effort; the monitor measures the aggregate.
- **Fail the decision when capture fails (make capture authoritative)** —
  rejected: ADR-0033 makes the decision authoritative and capture downstream;
  reversing that would let a DS/ML-pipeline hiccup deny a consumer credit. The
  right fix is to ALERT on aggregate capture loss, not to couple the two.
- **Commit the Census dataset** — rejected (clean-repo rail + it is large). Loader
  - provisioning script + small fixture is the documented pattern.
- **Treat ZIP as ZCTA (key the geo reference by raw ZIP)** — rejected: they are
  different key spaces; a raw ZIP misses the ZCTA-keyed Census demographics for a
  large fraction of ZIPs, silently dropping the geographic prior. The crosswalk is
  the correct bridge; the geo-match gauge makes the residual (lossy) misses visible.
- **Fail the resolver when the crosswalk is unbound** — rejected: that would crash
  the daily fair-lending pass over a provisioning gap. Instead the resolver runs,
  passes the raw ZIP (no worse than before), and raises a loud `geo_match_rate`
  alert so an operator provisions the crosswalk — degrade visibly, never crash.

## Consequences

- Production can now run a real BISG (`bisg_full`) by binding the Census-backed
  reference + the sealed-path resolver; the worktree stays `state_only` (no PII
  vault in this standalone service) and says so on every log line.
- The sealed resolver maps the consumer's USPS ZIP to its Census ZCTA via a
  provisioned public-domain crosswalk, so the BISG geo key matches the ZCTA-keyed
  reference instead of silently missing it. A low ZCTA hit-rate (or an unbound
  crosswalk) now produces a `geo_match_rate` gauge + alert rather than a quiet
  degradation toward surname-only — closing the fair-lending blind spot.
- A non-random capture-loss that would otherwise hide disparate impact now
  produces a daily, alertable `capture_coverage` signal + a coverage gauge, keyed
  off the authoritative record count.
- The engine package stays standalone-pure; all IO (file load, vault decrypt,
  OTel) lives in `apps/api`. The monitor, the gate, and the BISG math are
  unchanged on their hot/lookup paths.
- No behaviour change to any decision: `behaviorChanged: false`. The monitor and
  both new reads are strictly read-only.
