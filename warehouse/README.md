# `warehouse/` — DecisionEvent landing layer + DS query pack

The **external-table DDL** and **starter query pack** that let a data scientist
or ML engineer query the EazePay decision engine's `DecisionEvent` capture log
straight out of object storage — the "plug in on day one" surface.

> **Start with the runbook, not this file.** The full connection walkthrough —
> data flow, how labels arrive, the day-one checklist, the model-registry
> integration point, and the fair-lending boundaries — is in
> [`docs/ml/DATA-SCIENTIST-ONBOARDING.md`](../docs/ml/DATA-SCIENTIST-ONBOARDING.md)
> § _Connecting to the decision-events warehouse_. This README is just the index.

---

## What lands here

Every `/v1/decide` call writes one immutable `DecisionEvent` row
(`decision_events`, Postgres). The hourly `WarehouseExportJob`
(`services/orchestration/src/decision/engine/warehouse-export.ts`) streams those
rows to object storage as **JSONL** (newline-delimited JSON, content-type
`application/x-ndjson` — **not Parquet**) under:

```
s3://<WAREHOUSE_S3_BUCKET>/decision-events/v1/<firstCreatedAt>_<batchHash>.jsonl
```

The JSONL object shape is `DecisionEventExportRow` (the `interface` in
`warehouse-export.ts`). **The DDL below matches it field-for-field** — if that
interface changes, re-issue the DDL as a `_v2` table; never silently mutate it.

This surface is, by construction:

- **Allow-listed + prohibited-basis-free** — no `gender`/`race`/`marital`/`age`/
  `national_origin`/… column exists; they are structurally unreachable upstream
  (`feature-vector.ts` `assertFeatureVectorFairLending`). 12 CFR 1002.6.
- **PII-free** — raw bureau data is **never** here. The only reference to the
  sealed soft-pull is `highsaleSnapshotId` (a UUID into the encrypted vault).
  You cannot and must not decrypt it for training.
- **Self-describing** — every row carries its own `featureSchemaVersion` and
  `eventSchemaVersion` (both `1` today).

---

## `ddl/` — external tables over the S3 JSONL (three engines)

| File                               | Engine         | Reads                    | Use when                                                               |
| ---------------------------------- | -------------- | ------------------------ | ---------------------------------------------------------------------- |
| **`athena_decision_events.sql`** ★ | **AWS Athena** | S3 in place (zero copy)  | **RECOMMENDED.** The platform is on AWS S3 — no data movement.         |
| `snowflake_decision_events.sql`    | Snowflake      | S3 via an EXTERNAL STAGE | Your warehouse is already Snowflake. VARIANT-at-rest + a typed view.   |
| `bigquery_decision_events.sql`     | BigQuery       | **GCS** (or S3 via Omni) | Your warehouse is GCP — **cross-cloud caveat applies** (see the file). |

**Recommendation: use Athena.** The export already lands in S3, so Athena reads
it with no copy and no cross-cloud hop. Snowflake is a clean second if that is
your existing warehouse. **BigQuery reads GCS, not S3** — that variant assumes
the JSONL is mirrored to GCS (or read via BigQuery Omni / BigLake). Each DDL file
documents this honestly in its header.

### Honest caveats baked into the DDL

- **Format is JSONL, not Parquet.** The export emits NDJSON deliberately
  (avoids a heavy native Parquet dependency); the loaders ingest it natively.
- **Keys are not date-partitioned by folder.** The capture date is in the file
  _name_, not a `dt=YYYY-MM-DD/` _path_ — so the tables are unpartitioned today
  and a query scans the whole `v1/` prefix. Each DDL documents the
  partition-projection / key-change path to fix this when volume warrants. The
  key change is owned by the **export job**, not the DDL.

---

## `queries/` — the starter DS query pack

Written in **Athena / Presto SQL** (the primary dialect). Snowflake / BigQuery
differ slightly on date functions and array `UNNEST` / `FLATTEN` — noted inline.

| File                               | What it answers                                                                                        |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `01_data_health.sql`               | Row counts/day, append-only sanity, null-rate per key column, schema-version mix, label-fill lag.      |
| `02_feature_distributions.sql`     | Distributions of the §2 decision-input features (tier, FICO, DTI, amount, income, brand, priors). EDA. |
| `03_approval_rates_by_segment.sql` | Disposition funnel (OFFERS/INCOMPLETE/ADVERSE_ACTION/NO_OFFER) by tier / vertical / amount band.       |
| `04_labelled_training_set.sql` ★   | **The money query** — X (features) ⋈ y (outcome label), labelled rows only, pinned to one config.      |
| `05_fairness_monitor.sql`          | Four-fifths parity across a **monitoring proxy** (geography region / brand) — mirrors the engine gate. |
| `06_propensity_calibration.sql`    | Captured `propensity_score` vs realised funded outcome — the replace-the-linear-scorer evidence.       |

> **Labels lag capture.** The outcome label is filled asynchronously by the
> `LabelBackfillJob` (~every 15 min); recently-captured rows are legitimately
> unlabelled. Always join labels on the warehouse side
> (`outcome.outcomestatus IS NOT NULL`) and end your training window before
> "now." Queries `01.6` and `04.3` show you the lag and coverage.

---

## Schema version

This DDL + query pack target **`feature_schema_version = 1`** and
**`event_schema_version = 1`**. A feature-schema change bumps
`FEATURE_SCHEMA_VERSION` (`feature-vector.ts`), ships a new
`decision_features_v2` view upstream, and means a `_v2` table + a new query
revision here. Pin your training pulls to a version; never train across a bump.

## Where to go next

- **Runbook / day-one checklist:** [`docs/ml/DATA-SCIENTIST-ONBOARDING.md`](../docs/ml/DATA-SCIENTIST-ONBOARDING.md)
- **Column semantics (input vs monitoring-only, proxy risks):** [`docs/ml/FEATURE-DICTIONARY.md`](../docs/ml/FEATURE-DICTIONARY.md)
- **Promotion ladder before any model goes live (SR 11-7):** [`docs/ml/MODEL-GOVERNANCE.md`](../docs/ml/MODEL-GOVERNANCE.md)
