# EazePay — Backend Reality Map

_Plain-English map of what your backend actually is, what's switched on, what's still mock, and the exact path to "real." Written 2026-06-10._

---

## The headline

You do not have "a frontend with no backend." You have a **real, assembled backend that is mostly asleep.** The gap between you and Charge After / Scratchpay is not architecture or talent — it's three switches that aren't flipped: a live database, the backend deployed and connected, and the frontend reading real data instead of mock arrays.

---

## The four boxes

| Box | What it is | Your status |
|---|---|---|
| **Frontend** | Code in the user's browser (Next.js / React) | ✅ Strong. Your best work. |
| **Backend / API** | A program on a server that runs the logic (`apps/api`, NestJS) | ✅ **Built + assembled** — all 16 services wired in. Needs to be deployed + connected. |
| **Database** | Always-on PostgreSQL that remembers everything | ✅ **Blueprint + 20 migrations ready.** Needs a live Postgres to run into. |
| **Hosting** | The always-on computers it all runs on | ⚠️ AWS Terraform written but not applied (`terraform apply` pending). **This is the real gap.** |

---

## What's actually built (verified, not assumed)

### Backend — `apps/api` is a real NestJS server
All 16 services are imported and wired into `apps/api/src/app/app.module.ts`:

```
auth · user · admin · application · audit · compliance-doc · lender ·
orchestration · merchant · notification · payment · risk · webhook ·
billing · events · email
```

This is the same shape Charge After's backend has. It's not a stub — it has guards (JWT auth), rate limiting (Throttler), structured logging (pino), scheduled jobs, Redis, and object storage modules.

### Database — 40 tables, 20 real migrations
`apps/api/prisma/schema.prisma` defines 40 models including the ones that make a lending platform real: `Application`, `Offer`, `Contract`, `Loan`, `Lender`, `LenderRoute`, `Merchant`, `BeneficialOwner`, `Transaction`, `Repayment`, `RiskAssessment`, `ComplianceReview`, `IdempotencyRecord`, `PiiUnmaskRequest`.

The `prisma/migrations/` folder has 20 dated migrations — meaning the schema isn't just a sketch, it's **version-controlled and ready to build into a live database with one command.**

### What the backend needs to run (its env contract)
- `DATABASE_URL` → the live Postgres connection string
- `REDIS_URL` → for queues + sessions
- `JWT_ACCESS_SECRET` → to sign login sessions
- `KEY_MANAGER` → encryption for PII at rest
- webhook secrets (HighSale, eSign/DocuSign) → to verify partner callbacks

---

## The honest gaps

### 1. The frontend is HALF-WIRED (this is the big one)
- **24 pages already call the real API** (checkout flows, accept-invite, admin/team, affiliate) — proof the wire works.
- **~30 pages still read mock data** (`master-data.ts`, `mock-data`) — command center, control panel, partners, applications, brand portals.

So it's not "mock vs real" as a whole — it's a **half-finished migration.** The demo surface reads fake arrays; the transactional surface reads the API. Finishing this swap is ~70% of the "it feels real" difference.

### 2. The database isn't running anywhere persistent
The schema + migrations exist. A live, always-on Postgres holding real rows does not (demos fall back to localStorage). The target is **AWS RDS Postgres + RDS Proxy** (pooling).

### 3. The backend isn't deployed as the always-on brain
`apps/api` runs locally and is AWS-ready (Terraform written) but hasn't been `terraform apply`'d. Today the partner-portal's own Next.js API routes do some of the work; the real `apps/api` on **ECS Fargate** is the destination.

---

## The path to real (ordered — AWS-native; `aws-foundation` + `go-live` automate most of it)

0. **AWS foundation** (`aws-foundation`): VPC, IAM (OIDC), Secrets Manager, Terraform state. Once.
1. **Provision RDS Postgres + RDS Proxy.** → the fridge is plugged in.
2. **Run the migrations into it.** `prisma migrate deploy` builds all 40 tables. → the fridge has shelves.
3. **Deploy `apps/api` to ECS Fargate, point it at that `DATABASE_URL`.** → the kitchen is open + connected.
4. **Flip the ~30 mock pages to the real API.** Replace `master-data.ts` reads with API calls. → it's real.
5. **Confirm real auth end-to-end.** Login checks the DB, issues a session. (Mostly built in `services/auth`.)
6. **Route53 + ACM.** `app.eazepay.com` + the lock icon.

Each step is concrete and the pieces exist. None of it is a year of learning — the hard architecture calls (Postgres, Prisma, NestJS, multi-tenant, idempotency, audit) are **already made correctly** in this repo.

---

## What "they have that you don't" — the precise list

1. Their frontend talks to their real backend, not mock arrays. _(You: half-done.)_
2. Their Postgres runs 24/7 with backups. _(You: schema ready, not running.)_
3. Their hosting auto-restarts + scales + has a real TLS domain. _(You: AWS Terraform written, not applied.)_
4. Their login is real against the DB. _(You: built in `services/auth`, not fully switched on.)_
5. Every wire between the four boxes is connected + tested. _(You: most boxes built, wires partial.)_

The pattern on every line: **you have it built and not connected; they have it connected.** That is a far better starting position than "no backend." Your backend is asleep, not absent.
