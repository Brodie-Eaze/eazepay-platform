# EazePay Platform — Wiring & Readiness Audit
## 2026-06-10 · branch `feature/ui-aande-reference` · synthesis of a full council pass (backend-wiring assessor + code-reviewer + architecture-critic + security-auditor) plus this session's remediations.

**One-line verdict:** The platform is **"apply-ready, not applied."** The backend is genuinely built — there is no "fake backend" here. What stands between today and a live, wired platform is **infrastructure provisioning + the DB cutover**, which is the human-gated step only Brodie can authorize (AWS credentials + `terraform apply`). Code maturity is high; **no committed secrets**; **no P0 security findings**.

---

## 1 · Layer-by-layer status (the architecture image)

| # | Layer | Status | Evidence | To make it real |
|---|-------|--------|----------|-----------------|
| 1 | **Frontend** (Next.js partner-portal) | STUBBED — honest seed/localStorage | `lib/master-data.ts`, `lib/client-data.ts`; 6 `*-store.ts` with `TODO(DB)` seams | Set `DATABASE_URL`; flip stores to the documented `/v1` endpoints |
| 2 | **Backend** (NestJS `apps/api`) | **WIRED** | `app.module.ts` imports 16 `@eazepay/service-*` modules | Deploy it (not deployed on the preview today) |
| 3 | **API** (HTTP surface) | **WIRED** | 82 route decorators / 15 controllers; JWT-gated | Deploy + point the portal at it |
| 4 | **Database** (Postgres/Prisma) | WIRED (code) / not provisioned | `apps/api/prisma/schema.prisma` — 40 models, `env("DATABASE_URL")` | Provision Postgres, set `DATABASE_URL`, migrate |
| 5 | **ORM / migrations** | **WIRED** | 13 real Prisma migrations + portal Drizzle set | `prisma migrate deploy` against the provisioned DB |
| 6 | **Cache / file storage** | Redis **WIRED**; S3 **NOW IMPLEMENTED** (this session) | Redis+BullMQ real; `S3ObjectStorage` added at `libs/shared-utils/src/s3-storage.ts`, wired in `object-storage.module.ts` | `pnpm add @aws-sdk/client-s3 @aws-sdk/s3-request-presigner --filter @eazepay/shared-utils`; set `OBJECT_STORAGE=s3` |
| 7 | **Email** (Resend) | **WIRED** (key-gated) | `services/email/.../resend-email.adapter.ts` real fetch; mock fallback when no key | Set `RESEND_API_KEY` + verify sending domain |
| 8 | **SMS** (Twilio) | **WIRED** (this session — was a dead `void` no-op) | `lib/notify-application-outcome.ts` now actually invokes `sendOutcomeSMS` with E.164 normalization | Set `TWILIO_*`, install `twilio` |
| 9 | **Hosting (AWS)** | STUBBED — apply-ready, NOT applied | Full Terraform in `infra/terraform/` (Aurora-PG, VPC, ECS/Fargate, Redis, S3, KMS, CloudFront/WAF); **zero `.tfstate`** | Bootstrap state → `terraform apply envs/dev` ⟵ **human-gated** |
| 10 | **Observability** | **WIRED** (export-gated) | OTel `NodeSDK` + auto-instrumentation; pino; CW log groups in TF | Point `OTEL_EXPORTER_OTLP_ENDPOINT` at a collector |
| 11 | **Secrets** | **WIRED / clean** | `.env*` gitignored; `git ls-files` shows no committed env/secret; TF reads Secrets Manager/SSM | Populate Secrets Manager at deploy |
| 12 | **Domain + TLS** | STUBBED | ACM/CloudFront in TF; no Route53 zone, no applied state | Add Route53 + ACM, apply, cut DNS |
| 13 | **Auth** | PARTIAL — real API path + signed demo-cookie fallback | `app/api/auth/login` POSTs `/v1/auth/login`, sets HttpOnly JWT; demo cookie only when `NODE_ENV!=='production'` or explicit `DEMO_MODE_ENABLED` | Deploy api, set `NEXT_PUBLIC_API_URL`, `DEMO_MODE_ENABLED=false` |

---

## 2 · The one unlock (ordered go-live path)

The single blocker is **infra provisioning + DB cutover**, not code. Every adapter is written and key-gated; the platform is dark only because nothing is applied and `DATABASE_URL` is unset.

1. **Bootstrap Terraform state** — create the state S3 bucket + DynamoDB lock table (`infra/runbooks/terraform-bootstrap.md`). *(AWS creds — only Brodie.)*
2. **`terraform apply envs/dev`** — VPC, Aurora-PG, Redis, S3 doc bucket, KMS, ECS/Fargate, CloudFront/WAF. Produces real `DATABASE_URL`, Redis URL, bucket ARNs.
3. **Migrate** — `prisma migrate deploy` (api, 13 migrations) + portal Drizzle migrations.
4. **Deploy `apps/api` to ECS** — set `DATABASE_URL`, Redis URL, `JWT_*`, `RESEND_API_KEY`, `TWILIO_*`, `OBJECT_STORAGE=s3`, `OTEL_EXPORTER_OTLP_ENDPOINT`.
5. **Install the AWS SDK** for S3 — `pnpm add @aws-sdk/client-s3 @aws-sdk/s3-request-presigner --filter @eazepay/shared-utils`.
6. **Point the portal at the API** — `NEXT_PUBLIC_API_URL`, `DATABASE_URL`, **`DEMO_MODE_ENABLED=false`** (closes the demo-cookie path → no demo session can reach real applicant PII).
7. **Flip the localStorage seams** — the `*-store.ts` files keep their read surface; swap localStorage for the documented `/v1/...` endpoints.
8. **Domain + TLS** — Route53 + ACM, re-apply, cut DNS.

---

## 3 · Council findings + what was remediated this session

### Security (security-auditor): CLEAN
No P0/P1/P2. No committed secrets. PII is render-only (auto-escaped JSX); the new localStorage stores hold ONLY non-PII config. Removing the sign-in MFA UI removed demo chrome, not a real control. **Launch gate (INFO):** set `DEMO_MODE_ENABLED=false` before the portal renders real Highsale PII.

### Architecture (architecture-critic)
- **HIGH 1 — vertical-lender switch gated nothing → FIXED.** `overrideFor` was read only on its own page. Wired the vertical gate into the shared resolver `isLenderEnabledForPartner` (precedence: marketplace-paused → vertical-disabled → per-account override → global) **and** into the routing cascade (a vertical-disabled lender shows "Vertical off", loses its priority number, and its cascade toggle is locked). **Verified live.**
- **HIGH 2 — lender on/off lived in multiple stores → precedence documented.** The routing-cascade-store header now states the rule: vertical gate is the outer switch; cascade `disabled` is a within-cascade skip on already-available lenders (vertical-off ⊇ cascade-off). They collapse into one vertical config at the DB seam.
- **NIT 7 — sample-data honesty → FIXED.** `sampleNote` "Representative" → "Illustrative placeholder" so an outside reviewer can't read it as real historical performance.
- Deferred (fine for demo, noted): store-factory de-dup (NIT 6), localStorage cutover key-purge (MEDIUM 5), server-side default-order parity (MEDIUM 3), promote-to-directory denormalization (MEDIUM 4).

### Code review (code-reviewer): no P0
- **P1 — FilterDropdown focus not returned to trigger on close → FIXED.** Added `triggerRef` + focus-return-on-close, guarded so it never steals focus on mount.
- **P2 — `topLevelPaths` Set rebuilt each render → FIXED** (`useMemo`).
- **P2 — onboarding `notFound()` + `seed!` fragility → FIXED** (explicit `return null`, narrowing without `!`).
- Explicitly verified CLEAN: the three new stores' `useSyncExternalStore` pattern (stable snapshot, no infinite-render), determinism of the sample book (no `Math.random`, no div-by-zero), the funnel SVG empty-state, and the server/client boundary.

### Backend wiring (assessor): two genuine code gaps → both CLOSED this session
- **S3ObjectStorage** — the one genuinely-missing prod piece (documents hard-block local-fs in prod). Implemented against the existing `ObjectStorage` port with AWS SDK v3, lazy-imported so it compiles without the dep; KMS SSE, tenant-safe keys, presigned attachment download, 13 tests.
- **Outcome SMS** — was `void sendOutcomeSMS` (imported, never called). Now actually invoked with E.164 normalization + honest mock/skip logging, 6 tests.

---

## 4 · Honesty statement (the line that doesn't move)

This audit makes the platform **wired-where-it-can-be and honestly-stubbed-where-it-can't**. It does **not** put anything on AWS, does not touch credentials, and does not run migrations on real infra — those are human-gated and remain Brodie's to authorize. The UI presents no fabricated data as real: the only synthetic numbers are the Command Center's two trend charts (labeled "Illustrative placeholder · sample") and the Client Data deep-credit fields (per-field "sample · pending Highsale"). Everything else is real-derived or honest-empty.
