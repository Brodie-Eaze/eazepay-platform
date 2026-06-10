# Stack — canonical, with honest per-layer status

**This file is the single source of truth for the stack. `README.md` and `docs/ARCHITECTURE.md` link here; do not duplicate the stack table elsewhere.**

Each row maps the owner's canonical choice to what is actually in the repo today, with file-path + installed-version evidence. Status legend:

- **✅ Implemented** — code is wired and exercised on the live path.
- **🟡 Apply-gated** — code/IaC is real and committed; it needs a deploy/`terraform apply`/one `pnpm add` to be live. No new code required.
- **⚠️ Divergent / partial** — reality differs from the one-line canonical; documented here so DD finds no surprise.
- **❌ Missing** — not present.

> Read alongside [`INVENTORY.md`](INVENTORY.md) — the point-in-time build/gap register — and [`INDEX.md`](INDEX.md) — the docs map.

## Stack table

| Layer | Canonical | Status | Evidence | Notes |
|---|---|---|---|---|
| Frontend | Next.js (React + TS) | ✅ Implemented | `next ^14.2.0` in `apps/consumer-web`, `apps/merchant-dashboard`, `apps/partner-portal`, `apps/admin-console`, `apps/ez-check` (per each `package.json`); `apps/consumer-mobile` = Expo `^51.0.0` / React Native `0.74.5` | Five Next.js apps + one Expo/RN mobile app. `partner-portal` is the production surface. |
| Backend / API | NestJS (TS) | ✅ Implemented | `@nestjs/core ^10.4.0` + `@nestjs/platform-fastify ^10.4.0` in `apps/api/package.json`; `apps/api/src/app/app.module.ts` mounts 16 `@eazepay/service-*` modules | Modular monolith (ADR-0010): auth, email, user, admin, application, audit, compliance-doc, lender, orchestration, merchant, notification, payment, risk, webhook, billing, events. |
| Database | PostgreSQL | ✅ Implemented | `apps/api/prisma/schema.prisma` `provider = "postgresql"`; infra Aurora-PostgreSQL `engine_version 16.2` (`infra/terraform/modules/aurora/main.tf`) | Aurora-PG on the growth path; plain Postgres locally. |
| ORM / Migrations | Prisma | ⚠️ Divergent — TWO ORMs | `apps/api` + `services/*` use **Prisma** `^5.22.0` (`apps/api/prisma/migrations`, 13 migrations). `apps/partner-portal` uses **Drizzle** `drizzle-orm ^0.36.4` / `drizzle-kit ^0.28.1` (`apps/partner-portal/lib/db/schema.ts`, `drizzle.config.ts`, own migration lineage under `drizzle/`). See **ADR-0020**. | **Two ORMs, two lineages.** Ownership today: Prisma owns the canonical API/service domain (`apps/api/prisma/schema.prisma` — applications, payments, audit outbox, PII vault model, billing). Drizzle owns the partner-portal BFF's own `partners` / `applications` / `application_events` tables (PR #80). ADR-0020 frames this as a deliberate dual-write/cutover, not an accident; cutover criterion is still **undefined** (see INVENTORY T1/smell #4). **Action for DD-clean: write the cutover criterion + target single ORM into ADR-0020.** |
| Cache + Queues | Redis + BullMQ | ✅ Implemented | `ioredis ^5.4.0` in `apps/api`; `bullmq ^5.0.0` + `ioredis ^5.4.0` in `services/webhook/package.json` | Webhook worker reuses the API Redis connection. (Note: `partner-portal`'s in-process rate-limit is separate and not multi-replica-safe — see INVENTORY T6.) |
| Auth | Own JWT/session **or** Clerk | ✅ Implemented (own JWT) | `jose ^5.9.0` (HS256 + opaque refresh), `@node-rs/argon2`, `otplib ^12.0.1` in `services/auth` (`services/auth/src/adapters/local-identity.adapter.ts`). **Clerk is NOT used — correct.** | Self-hosted identity, no third-party auth dependency. **HS256 today; TODO RS256 + JWKS** before multi-issuer / partner federation. ADR-0005 references Cognito as an earlier direction — superseded by the in-repo `services/auth`; reconcile ADR-0005 if DD reads it literally. |
| File Storage | S3 / Cloudflare R2 | 🟡 Apply-gated | `libs/shared-utils/src/s3-storage.ts` — SSE-`aws:kms` on every PUT, presigned read URLs, `..`-traversal guard; R2 supported via `endpoint` + `forcePathStyle`. `@aws-sdk/client-s3` + `@aws-sdk/s3-request-presigner` are **not** workspace deps (lazy-imported, fails loud). | One command from live: `pnpm add @aws-sdk/client-s3 @aws-sdk/s3-request-presigner --filter @eazepay/shared-utils`. No new code. |
| Email | Resend | ✅ Implemented | `services/email/src/adapters/resend-email.adapter.ts` — real `fetch` POST to Resend with an `Idempotency-Key` header; `apps/partner-portal/lib/server-email.ts` for the portal. | Native fetch (no SDK dep); idempotent. |
| SMS | Twilio | 🟡 Partial | Real Twilio in `apps/partner-portal/lib/server-sms.ts` (optional dep, graceful mock fallback when env/lib absent); outcome-SMS wired into orchestration + lender-webhook routes (`apps/partner-portal/app/api/v1/orchestration/*`, `.../webhooks/lenders/[lender]/route.ts`). `services/notification` has only a `console-channel.adapter.ts` — the core Twilio channel adapter is still being built. | Portal can send real SMS today; the API-core notification path is not yet a real SMS channel. |
| Hosting (launch) | Railway / Render / Fly | ✅ Implemented (Railway) | `railway.toml`, `railway.api.toml`, `railway.ez-check.toml`. `partner-portal` is live on Railway. | Launch path is Railway. |
| Hosting (growth) | AWS ECS Fargate | 🟡 Apply-gated | `infra/terraform/modules/ecs-service/main.tf` — `requires_compatibilities = ["FARGATE"]`, `launch_type = "FARGATE"`. Module is defined but **not yet composed into an environment** in `infra/terraform/main.tf`. | Real module, not wired into an env stack. Needs composition + `terraform apply`. |
| Hosting (scale) | ECS + read replicas + multi-AZ | 🟡 Apply-gated | `infra/terraform/modules/aurora/main.tf` — `instance_count = 2` (writer + reader endpoint), multi-AZ, Global DB reference. Not applied. | Reader endpoint + multi-AZ are in IaC; not yet provisioned. |
| Observability | OTel → Honeycomb / Axiom | ✅ Implemented (OTLP, vendor-neutral) | `@opentelemetry/sdk-node ^0.57.0` + `@opentelemetry/exporter-trace-otlp-http` in `apps/api/src/observability/tracing.ts`. Generic OTLP/HTTP — ships to **any** compliant backend (Honeycomb, SigNoz, Tempo, Jaeger, X-Ray) via `OTEL_EXPORTER_OTLP_ENDPOINT` + header. | Vendor-neutral by design (Honeycomb via env header). **`apps/partner-portal` has no tracing yet** — only `apps/api` is instrumented. (Supersedes INVENTORY's old "observability: zero" line — see INVENTORY T6 `[Updated]`.) |
| Secrets | AWS Secrets Manager / SSM | 🟡 Apply-gated | `aws_secretsmanager_secret_version` for Aurora + Redis creds in `infra/terraform/modules/{aurora,redis}/main.tf`. No committed secrets (`.env*` gitignored — verified). | IaC-defined; live once Terraform is applied. App still reads env today. |
| Domain + TLS | Route53 / Cloudflare | ⚠️ Partial | TLS is real: ACM cert + CloudFront aliases (`infra/terraform/modules/cloudfront-waf/main.tf`). **No `aws_route53*` zone/records and no `cloudflare` provider exist anywhere in `infra/terraform`** (grep-verified). | TLS is covered; **DNS is managed out-of-band** (registrar/console), not in IaC. This is the genuine gap — see split below. |

## Apply-gated vs genuinely-missing/divergent

A DD reviewer should not conflate "not deployed yet" with "not built." The split:

### 🟡 Apply-gated — code/IaC is real, needs a deploy (no new code)

- **ECS Fargate (growth):** module exists, compose into an env + `terraform apply`.
- **Aurora reader + multi-AZ (scale):** `instance_count = 2`, multi-AZ in IaC; `terraform apply`.
- **Secrets Manager:** `secret_version` resources defined; `terraform apply`, then point apps at them.
- **S3 / R2 storage:** adapter complete; one `pnpm add @aws-sdk/client-s3 @aws-sdk/s3-request-presigner --filter @eazepay/shared-utils`.
- **Honeycomb/Axiom export:** OTLP pipeline live; set `OTEL_EXPORTER_OTLP_ENDPOINT` + vendor header.

### ⚠️ / ❌ Genuinely divergent or missing — needs real work

- **Single-ORM consolidation:** Prisma (API/services) **and** Drizzle (partner-portal) coexist with separate lineages. ADR-0020 frames the dual-write; the **cutover criterion + target ORM are still unwritten**. This is design+migration work, not a deploy.
- **Twilio in the core API:** `services/notification` has only a console channel; the real Twilio channel adapter is being built. Portal sends SMS today; API-core does not.
- **Route53 / Cloudflare DNS as IaC:** TLS (ACM + CloudFront) is in IaC; the DNS zone/records are not. Bringing DNS under Terraform/Cloudflare is genuinely-missing IaC.

For the broader build-vs-theatre register (data-source drift, PII-at-rest, decision-engine wiring, audit-chain integrity), see [`INVENTORY.md`](INVENTORY.md). Where INVENTORY and this file appear to disagree, **this file is current** for the stack layers above; INVENTORY carries `[Updated: ...]` notes pointing here.
