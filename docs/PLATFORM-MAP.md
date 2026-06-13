# EazePay Platform Map

> Canonical architecture map. Internal engineering artifact. Generated from a verified scan of `/Users/Brodie/eazepay-platform/.worktrees/ui-reference`. Diagrams are inline Mermaid so GitHub renders them natively.

## Executive summary

EazePay is a point-of-sale consumer-financing platform: a pnpm + Nx TypeScript monorepo (8 apps, 16 domain services, 4 libs) that lets brand-scoped merchants (MedPay / TradePay / CoachPay verticals) send finance links to consumers, routes each soft-pull prequal through a multi-lender marketplace (NEXUS waterfall, BuzzPay + a 52-lender panel with a bank-partner as true lender of record), presents ranked offers, captures an e-signature, and — when wired — disburses principal and collects repayments over ACH. The runtime shape is a **NestJS-10-on-Fastify modular monolith** (`apps/api`, 16 `@eazepay/service-*` modules) fronting **PostgreSQL 16** (dual ORM: Prisma owns the API/services domain, Drizzle owns the partner-portal BFF) and **Redis 7** (pub/sub event bus, BullMQ outbound-webhook delivery, rate limiting). The only app deployed today is **partner-portal** on Railway; the other seven Next.js / Expo apps and the AWS ECS/Aurora growth path are built but not live. The platform is deliberately **not a payment processor** — money rails (Stripe, Plaid, Modern Treasury), KYC/KYB, device/identity risk, and the production e-sign and audit sinks are pluggable ports that are **mock-by-default**; only Resend (email), Twilio (SMS), the inbound HighSale soft-pull webhook, and the lender-webhook HMAC paths are real on the live path. The defensible spine is fintech-grade: AES-256-GCM envelope-encrypted PII with per-row AAD binding, an in-transaction append-only audit outbox drained into a hash-chained immutable sink, dual-control JIT PII unmask, leader-elected idempotent crons, and Reg B/FCRA reason-coded decisioning feeding adverse-action notices.

## How to read this map

- **C4 layering:** §3 is the L1 System Context (EazePay vs. the outside world); §4 is the L2 Container view (the apps, API, datastores, and queue and how they talk). The Service Catalog (§5) is the component inventory inside the API container.
- **Four fintech lenses** (§6): the same system re-projected through **Money**, **Data/PII**, **Decision**, and **Event/async** — each is a slice that crosses many services, with its own flow diagram, step table, and risks.
- **Trust & blast radius** (§7) derives PCI/PII zones and failure-domain impact from catalog criticality + external deps; **§8–9** cover map maintenance and the open-gaps register. Build-vs-theatre honesty: items marked *mock*, *stub*, *scaffold*, or *apply-gated* are not yet real on the live path.

## 3. C4 L1 — System Context

```mermaid
flowchart TB
  consumer["Consumer / Borrower<br/>(person)"]
  merchant["Merchant / Partner<br/>(person)"]
  admin["Master Operator / Admin<br/>(person)"]

  eaze["<b>EazePay Platform</b><br/>POS consumer financing<br/>(ISO model, not a processor)"]

  lenders["Lender Panel<br/>52-lender marketplace incl. BuzzPay<br/>(bank-partner = lender of record)"]
  highsale["HighSale<br/>lead-enrichment"]
  resend["Resend<br/>email"]
  twilio["Twilio<br/>SMS"]
  pusher["Pusher<br/>realtime/websocket"]
  stripe["Stripe<br/>(STUB ONLY)"]
  plaid["Plaid<br/>(TARGET, not wired)"]
  micamp["MiCamp ISO/processor<br/>(no code integration)"]
  aws["AWS<br/>Aurora/ECS/S3/Secrets/KMS<br/>(apply-gated)"]
  reg["US Regulators<br/>CFPB/FinCEN/OFAC/state<br/>(compliance posture only)"]
  railway["Railway<br/>(current prod host)"]

  consumer -->|"applies, e-signs, gets offers + outcome SMS/email; PII captured"| eaze
  merchant -->|"sends finance links, tracks apps, views settlements"| eaze
  admin -->|"governs lenders, approvals, audit; JIT PII unmask"| eaze

  eaze -->|"soft-pull prequal routing"| lenders
  lenders -->|"inbound webhook: decisions/quotes (HMAC)"| eaze
  highsale -->|"inbound HMAC snapshots, envelope-encrypted at rest"| eaze
  eaze -->|"outbound transactional email (HTTPS, Idempotency-Key)"| resend
  eaze -->|"outbound outcome SMS (HTTPS)"| twilio
  eaze -->|"push live application status (websocket)"| pusher
  eaze -.->|"setup-fee billing (501 / stub)"| stripe
  eaze -.->|"bank-link / fraud (env enum only)"| plaid
  eaze -.->|"mock UI strings / tx refs only"| micamp
  eaze -.->|"hosting + storage (Terraform, not applied)"| aws
  eaze -.->|"BSA/AML, TILA, ECOA, FCRA, GLBA posture (no API)"| reg
  eaze -->|"deployed (partner-portal live)"| railway
```

## 4. C4 L2 — Containers

```mermaid
flowchart TB
  subgraph clients["Client apps"]
    pp["partner-portal<br/>Next 14 BFF :3004<br/><b>LIVE on Railway</b>"]
    cw["consumer-web<br/>Next 14 :3001"]
    cm["consumer-mobile<br/>Expo 51 / RN 0.74"]
    md["merchant-dashboard<br/>Next 14 :3002"]
    ac["admin-console<br/>Next 14 :3003"]
    ez["ez-check<br/>Next 14 :3105 (no @eazepay deps)"]
  end

  subgraph backend["Backend"]
    api["api<br/>NestJS 10 + Fastify :3000<br/>16 @eazepay/service-* modules"]
    wh["webhooks<br/>NestJS :3010<br/>inbound receiver (isolated)"]
    bull["BullMQ worker<br/>(in services/webhook,<br/>runs inside api process)"]
  end

  subgraph data["Datastores"]
    pg[("Postgres 16<br/>Prisma + Drizzle lineages")]
    redis[("Redis 7<br/>pub/sub + queues + rate limit")]
  end

  subgraph ext["External"]
    resend["Resend"]
    twilio["Twilio"]
    pusher["Pusher"]
    highsale["HighSale"]
    lenders["Lender Panel"]
    stripe["Stripe (stub)"]
    plaid["Plaid (target)"]
    aws["AWS (apply-gated)"]
  end

  cw -->|"HTTP/BFF api-client"| api
  cm -->|"HTTP/BFF (tokens in secure-store)"| api
  md -->|"HTTP/BFF (many pages mock)"| api
  ac -->|"HTTP/BFF admin endpoints"| api
  ez -->|"HTTP integration connect"| pp

  pp -->|"SQL (Drizzle/pg, gated by hasDb)"| pg
  pp -->|"HTTP/BFF api-client (dual-write fallback)"| api
  pp -->|"HTTPS email"| resend
  pp -->|"HTTPS SMS"| twilio
  pp -->|"websocket"| pusher
  pp <-->|"inbound lender webhook /v1/webhooks/lenders/[lender]"| lenders
  pp -.->|"stub/501"| stripe

  api -->|"SQL (Prisma, 13 migrations)"| pg
  api -->|"queue/pub-sub (ioredis)"| redis
  api -->|"HTTPS email (Idempotency-Key)"| resend
  api -->|"HTTPS SMS (partial)"| twilio
  api <-->|"inbound HMAC snapshots"| highsale
  api -.->|"HTTP adapter scaffolds"| lenders
  api -.->|"HTTP (mock bank adapter)"| plaid
  api -.->|"SQL/HTTPS (Aurora/S3/Secrets)"| aws

  wh -->|"SQL (Prisma)"| pg
  wh -->|"domain-event (service-application/auth)"| api

  bull -->|"queue + retries/DLQ"| redis
  bull -->|"outbound signed webhook dispatch"| lenders
```

## 5. Service Catalog

One row per `@eazepay/service-*` module composed into `apps/api`. **Bold** = critical. All 16 catalog entries are `critical` / `PII` class — EazePay has no low-stakes services; the whole API surface touches the credit-decision, money, auth, or PII path.

| Service | Purpose | Criticality | Data class | Depends on | External | Key events |
|---|---|---|---|---|---|---|
| **admin** | Internal ops control plane: decline overrides (Reg B/FCRA codes), dual-control reviews, JIT PII unmask, AAN regen, team RBAC, lender-access matrix | **critical** | PII | auth, notification, compliance-doc, user | AWS KMS (via PiiVault) | `admin.application.declined`, `admin.pii.unmask.*`, `admin.<Type>.read`, `admin.team.*` |
| **application** | Loan-application lifecycle: XState machine (draft→…→active), offer accept + e-sign, Loan creation; every transition audited in-tx | **critical** | PII | auth, notification, webhook, orchestration, payment | Postgres (Prisma), e-sign provider (mock) | `application.created/submit/offer_accepted/contracted/cancel`; webhook `application.contracted` |
| **audit** | Tamper-evident system of record: drains in-tx AuditOutbox into hash-chained sink; hosts pg-advisory cron-leader election | **critical** | PII | apps/api (host), PrismaService | DynamoDB + S3 Object Lock (prod, *not impl*), local-fs (dev) | `AuditSink.put(record)`; sets `AuditOutbox.publishedAt` |
| **auth** | Full authN/MFA/session/device-trust: register, password+OTP/TOTP, JWT+opaque refresh rotation, the global `JwtAuthGuard`/`AdminGuard` | **critical** | PII | user (PiiVault, *not wired*), notification, email | Postgres, Redis, HIBP, jose, argon2, otplib | `auth.register/login.*/session.rotated/revoked/mfa.totp.*/password_reset.*` |
| **billing** | Platform-fee invoicing: per-merchant config, gross-funded × fee-bps invoices, draft→paid lifecycle, tokenized confirm/dispute page. **Does not move money.** Dark by default (`BILLING_ENABLED=false`) | **critical** | PII | user, auth, events (opt), audit | Postgres, Stripe (*not wired*), Resend (*not wired*), MiCamp | `invoice_generated/sent/paid/confirmed/disputed` |
| **compliance-doc** | Builds/renders/persists FCRA §615(a) / ECOA Reg B §1002.9 adverse-action notices (PDF), retention-tagged, signed-URL download | **critical** | PII | admin, auth, notification, ObjectStorage, Prisma | AWS S3 (prod) / LocalFs (dev), pdfkit | `compliance.adverse_action_notice.generated/regenerated` |
| **email** | Branded transactional email: brand-aware templates, pluggable provider (Resend/Mock), best-effort dispatch audit row | **critical** | PII | auth (reset dispatcher), Prisma | Resend, AWS | *(none — audit rows only, no domain events)* |
| **events** | Real-time fleet event bus: in-tx append-only `event_log`, Redis pub/sub fan-out, tenant-scoped SSE with Last-Event-ID replay | **critical** | PII | user (PiiVault), auth, billing (consumer) | Redis, Postgres, edge anti-buffering | `application_*`, `offer_*`, `contract_signed`, `funding_released`, `invoice_*`, `auth_signin_failed` |
| **lender** | Lender adapter port + registry + adapters (buzzpay, mock_prime, us_bank, engine_tech, queen_street); seeds Lender rows; encrypts lender creds | **critical** | PII | orchestration, application, risk | lenders, Postgres, AWS KMS | *(none — library, orchestrator writes LenderRoute audit)* |
| **merchant** | Merchant onboarding/lifecycle: register business, FinCEN-BOI beneficial owners (encrypted), pluggable KYB, single-use hosted app links | **critical** | PII | user (PiiVault), auth, application | KYB (mock; Middesk/Alloy stub), Postgres, KMS | `merchant.created/beneficial_owner.added/kyb.initiated/application_link.created` |
| **notification** | Multi-channel dispatch + in-app inbox: template resolve → per-channel Notification row → adapter (email/SMS/push/in_app), per-rail failure isolation | **critical** | PII | auth, shared-types, shared-utils | Twilio, AWS (SES/APNs/FCM *not impl*) | *(none — direct port call, not event bus)* |
| **orchestration** | Stateless underwriting coordinator: decision policy → risk gate → parallel multi-lender waterfall → rank-by-cost → state transition; fires AAN on decline | **critical** | PII | application, lender, risk, compliance-doc, notification, webhook | lenders (via service-lender) | `application.declined`, `application.offers_presented` |
| **payment** | Money-movement core: disburse principal, generate + collect repayment schedule (daily cron), stored payment methods. **Prod rails mock-only** | **critical** | PII | auth, notification, webhook, audit, application | Plaid/MX/Finicity (mock), Modern Treasury/Stripe/partner-bank ACH (mock), Postgres | `application.funded/funding_failed`, `loan.repayment.collected/failed` |
| **risk** | Composite 0–100 fraud/risk score (device, identity, velocity, history), reason-code taxonomy, consultative accept/review/decline gate before lenders | **critical** | PII | orchestration, admin, Prisma | Postgres, device-risk (Sift/Castle/SEON/Plaid Signal — *port only*), identity-risk (Emailage/Telesign/Ekata — *port only*) | `risk.assessed` (AuditOutbox) |
| **user** | Consumer identity: profile, envelope-encrypted PII (name/DOB/SSN-last4/address), KYC lifecycle; exports the platform-wide **PiiVaultService** | **critical** | PII | auth, shared-utils, shared-types | KYC (Alloy/Persona/Socure — *not impl*), AWS KMS (target; local KEK in dev) | `user.profile.created/updated`, `user.kyc.initiated` |
| **webhook** | Outbound merchant webhooks: per-(endpoint,event) delivery rows, leader-gated BullMQ enqueue, HMAC-signed POST with backoff/DLQ/circuit-breaker | **critical** | PII | auth, user (PiiVault), audit (CronLeader), shared-utils/types | Postgres, Redis/BullMQ, KMS, outbound HTTPS to merchant URLs | `merchant.webhook.endpoint.*`, outbound signed POSTs |

## 6. The four fintech lenses

### 6.1 Money lens

Value moves through two largely-separate subsystems. (1) **Consumer loan rails** in `services/payment`: when an Application reaches `contracted`, `apps/api/src/app/contracted-hook.adapter.ts` fires `PaymentService.disburseAndSchedule(loanId)`, which gates on a verified-default PaymentMethod (SEC-036), calls `PaymentProvider.disburse` with idempotencyKey `disburse-{loanId}`, writes a `credit` Transaction, flips Loan→active, and generates an equal-installment Repayment schedule. A daily 08:00 UTC `CollectionScheduler` cron (Postgres advisory lock + two env kill-switches) sweeps due Repayments and calls `collectRepayment`, which debits via `collect-{repaymentId}`, writes a `debit` Transaction, marks the Repayment paid. (2) **Platform-fee billing** in `services/billing`: `runGenerate` multiplies a per-merchant gross-funded figure by a vertical fee-bps to mint Invoices; humans record off-platform payments via `recordPayment`, appending InvoicePayment rows and auto-flipping the Invoice to `paid`. The ledger is the `transactions` table (single-entry, **NOT double-entry**) plus `repayments`/`invoice_payments` running totals; **there is NO Settlement/Payout/Disbursement model yet**. Exactly-once rests entirely on `Transaction.providerRef` being `@unique` and the provider honoring the idempotency key (mock derives `providerRef = mock-{idempotencyKey}`).

```mermaid
stateDiagram-v2
    [*] --> contracted: application signed
    contracted --> funding_blocked: no verified default bank acct (SEC-036 reject + audit)
    funding_blocked --> contracted: consumer links+verifies acct (retry)
    contracted --> funding: disburseAndSchedule (idem disburse-loanId)
    funding --> active_funded: provider succeeded -> credit Txn + Repayment schedule
    funding --> contracted: provider failed -> rollback (Loan stays funding_pending)
    active_funded --> repaying: daily cron sweep (advisory lock)
    repaying --> repaying: collectRepayment debit (idem collect-repaymentId)
    repaying --> repayment_paid: debit succeeded -> amountPaidCents>=due
    repaying --> repayment_failed: debit failed -> Reg E reason code + webhook
    repayment_failed --> repaying: next cron tick re-attempts
    repayment_paid --> paid_off: all repayments paid
    paid_off --> [*]

    state "Platform-fee billing (separate ledger)" as Billing {
        [*] --> draft: runGenerate (gross x feeBps), unique(merchant,period)
        draft --> sent: autoSend / mintConfirmToken
        sent --> invoice_paid: recordPayment cumulative >= amountCents
        sent --> voided: voidInvoice
        invoice_paid --> [*]
    }
```

| Step | Service | Detail | Guarantee |
|---|---|---|---|
| Disbursement trigger | apps/api contracted-hook + service-application | `contracted` fires `ContractedHook.onContracted`; errors swallowed so lifecycle not blocked; retries out-of-band | at-least-once trigger; loan-level idempotency absorbs duplicate fires |
| Pre-disbursement gate (SEC-036) | payment.service.ts:257 | Hard-fail if no isDefault+verified PaymentMethod; audit `payment.disbursement.blocked_no_verified_account` | owner-scope to attested instrument; audited reject |
| Provider disburse (money OUT) | payment PaymentProvider.disburse | idem `disburse-{loanId}`, amount = principalCents; target Modern Treasury/Stripe/wire; only MockPaymentAdapter exists | idempotency-key contract delegates exactly-once to provider |
| Record + schedule | payment recordDisbursement() | One `$transaction`: credit Transaction (`providerRef @unique`), Loan→active, Application→active, N Repayment rows, audit `application.funded` | exactly-once via unique providerRef; transition + schedule atomic |
| Daily collection sweep | payment collection-scheduler | `@Cron 08:00`; triple guard (advisory lock + cronLeader + kill-switch); 500×4 batches/tick | single-leader exactly-once-per-tick; bounded blast radius |
| Collect repayment (money IN) | payment collectRepayment() | Debit `remainingDue` via `collect-{repaymentId}`; debit Transaction + bump amountPaid; notify + webhook (Reg E code on fail) | idem key per repayment; `Transaction.repaymentId @unique` |
| Fee invoice generation | billing runGenerate() | gross × feeBps/10000 (vertical bps) → Invoice (frozen gross+bps) + activity + `invoice_generated`; `@@unique(merchantId,periodId)` | per-period idempotency; frozen gross prevents re-roll mutation |
| Record fee payment + auto-settle | billing recordPayment() | Append InvoicePayment; sum ≥ amountCents → Invoice→paid; append-only corrections | append-only ledger; monotone auto-flip |
| Event/audit propagation | events + audit_outbox | EventLog + audit_outbox rows in same tx; webhooks/notify post-commit, try/caught | at-least-once downstream; outbox before broadcast |

**Risks**
- **Penny-leak on partial collection:** `collectRepayment` reuses stable key `collect-{repaymentId}`; if a repayment ever lands in `partial`, a later cron recomputes a new `remainingDue` but reuses the same key — the provider dedupes to the prior amount, silently under-collecting; balance never re-debited under a fresh key.
- **Amount-mismatch on key reuse:** idem key is keyed on `repaymentId` only, not `(repaymentId, amountCents)`. A changed due amount is silently absorbed as a no-op (or could double-charge an amount-keyed provider). Key should bind the amount.
- **Single-entry ledger, no reconciliation:** `transactions` records direction+amount but there is no balanced account ledger and no Settlement/Payout/Disbursement model; no job compares sum(credits)/sum(debits) to the processor ledger, so penny drift goes undetected.
- **Billing base is a mock hash:** `mock-activity-source.adapter.ts` computes grossFundedCents by hashing merchantId, not querying real disbursements — every fee invoice amount is fictitious until the real ActivitySource is wired; revenue-integrity risk if shipped unguarded.
- **Saga isolation:** `provider.disburse` runs OUTSIDE the DB tx. A crash after a SUCCEEDED credit but before commit leaves money moved with no Transaction/Repayment; recovery depends on a retry re-calling disburse with the same key, but the contracted-hook swallows errors and there is no shown retry driver — recovery is effectively manual.
- **Webhook at-least-once double-process:** failure events append `providerRef`, so a retried failure with a new providerRef yields a new eventId — duplicate failure notifications possible.
- **Collection cron residue + NACHA gap:** at >2,000 due/day, residue defers to next tick with no alerting; NACHA return-rate gating and NSF retry caps are TODO.

### 6.2 Data / PII lens

EazePay's 40-model Prisma schema separates queryable identifiers from sensitive PII. Consumer/owner PII (legal name, DOB, address, SSN-last-4) is never stored in plaintext columns — it lives as an **AES-256-GCM envelope-encrypted JSON blob** on `ConsumerProfile`/`BeneficialOwner`, with a fresh per-row DEK wrapped by a KEK (AWS KMS in prod, a 32-byte env KEK via LocalKeyManager in dev). Cardholder data is out of scope by design: `PaymentMethod` stores only a PSP token + display-only `last4` — PAN/bank numbers never touch the platform (**PCI SAQ A**). The load-bearing safety property is **AAD binding** (`pii:{userId}:v{schema}`, post-SEC-019 `pii:bo:{boId}:v2`) so a ciphertext cannot be transplanted onto another row without failing the GCM auth tag. Tenant isolation is enforced in **application code** (`assertMember`/`assertCanManage` on the MerchantUser join) — **there is NO Postgres row-level security**. Decrypted-PII access is gated behind a JIT, dual-control, time-boxed `PiiUnmaskRequest` that writes a per-read AuditOutbox row; retention is field-class-specific (25-month Reg B/FCRA declines, 7-year loan docs) with soft-delete-only on regulated rows.

```mermaid
flowchart TD
  subgraph UNTRUSTED["Untrusted - external"]
    C["Consumer / Merchant input"]
    PSP["PSP (Stripe / Modern Treasury)"]
  end

  subgraph APP["Trust boundary: API services (NestJS)"]
    V["Zod validate (PiiV1Schema)<br/>no full SSN / no PAN"]
    SEAL["PiiVaultService.seal<br/>AES-256-GCM + AAD pii:userId:v"]
    SCOPE["Tenant scope<br/>assertMember (app-level, no RLS)"]
    UNMASK["JIT PiiUnmaskRequest<br/>dual-control + TTL <=60m"]
    AUD["AuditOutbox (per read)"]
  end

  subgraph KMS["Trust boundary: KMS / KEK"]
    KEK["KEK wraps per-row DEK"]
  end

  subgraph STORE["Trust boundary: Postgres (encrypted blobs)"]
    CP["ConsumerProfile<br/>piiCiphertext+nonce+dataKeyCiphertext"]
    BO["BeneficialOwner (AAD pii:bo:id:v2)"]
    PM["PaymentMethod<br/>token + last4 only (SAQ A)"]
  end

  subgraph S3["Trust boundary: S3 (SSE-KMS)"]
    DOC["Document bytes<br/>retainUntil 25mo / 7yr"]
  end

  AUDIT["Append-only hash-chained audit sink"]

  C --> V --> SEAL
  SEAL <--> KEK
  SEAL --> CP
  SEAL --> BO
  PSP -. token only .-> PM
  SCOPE --> CP
  SCOPE --> BO
  UNMASK --> SEAL
  UNMASK --> CP
  UNMASK --> AUD --> AUDIT
  CP --> DOC
  DOC -->|retention purge / soft-delete| PURGE["Cron purge (25mo declines)<br/>archive-only on regulated rows"]
```

| Step | Service | Detail | Guarantee |
|---|---|---|---|
| Ingress / classify | user (PiiV1Schema) | Zod-validated; full SSN never enters blob (only ssnLast4); queryable fields split to plain columns | schema-validated; data-minimisation |
| Seal (encrypt at rest) | user pii-vault.service + shared-utils/crypto | Fresh DEK, AES-256-GCM, AAD `pii:{userId}:v{schema}` (BO uses `pii:bo:{boId}:v2`), DEK zeroed in finally | AES-256-GCM envelope; per-row DEK; AAD binding; key zeroisation |
| Key management | user key-manager.port / lender credential-vault | KeyManager port abstracts KMS; LocalKeyManager (dev) fails closed if KEK missing; CredentialVault same envelope for lender creds | KEK-wrapped DEKs; fail-closed; rotation via kekId |
| Secondary secret stores | TOTP/webhook secrets, Session/ApplicationLink hashes | `sealOpaque()` with caller AAD; auth tokens SHA-256, creds argon2id | hashed-not-stored tokens; AAD-bound opaque envelopes |
| Tenant isolation | merchant.service (assertMember) | App-level membership check on MerchantUser join; **no Postgres RLS** in migrations | app-level tenant scope (NOT db-enforced) |
| JIT PII unmask | admin.service + PiiUnmaskRequest | Whitelisted fields + reason; different admin approves; TTL 30min (cap 60); per-read AuditOutbox; refuses if vault unwired | dual-control; time-boxed; field-whitelist; per-read audit |
| Audit trail | audit drain + AuditOutbox | Every privileged action → hash-chained sink; tampering surfaces as chain mismatch | append-only, hash-chained |
| Document storage | shared-utils/s3-storage + Document | SSE-KMS on every PUT; sha256 + retainUntil; short-lived signed URLs | SSE-KMS at rest; SHA-256 integrity; signed-URL TTL |
| Retention & deletion | compliance-doc + retainUntil + purge | 25-month AAN, 7yr loan docs; soft-delete-only on regulated rows | per-class retention; archive-only; cron-gated purge |

**Risks**
- **Tenant isolation is entirely application-level** — no RLS/CREATE POLICY/set_config in migrations. A single missing `assertMember` or a raw query leaks cross-merchant data with no DB backstop.
- **Searchable PII plaintext at rest:** `User.email`, `User.phoneE164` stored plaintext in MVP; AES-SIV + blind-index migration pending (docs/soc2/remediation.md). A DB dump exposes these directly.
- **LocalKeyManager KEK in process env** (`LOCAL_KEK_HEX`): if used in prod-like env the KEK lives next to the ciphertext, collapsing the envelope to encoding.
- **Legacy BO v1 rows** remain decryptable under the weaker merchant-bound AAD (any BO ciphertext verifies on any same-merchant BO row); v2 migration is lazy, so the swap window persists.
- **25-month declined-app purge is doc-only** — the cron implementation was not located in `services/`.
- **No RTBF/erasure endpoint found** — only onDelete cascade + soft-delete archive; conflicts with CCPA/GDPR hard-erasure for non-regulated data.

### 6.3 Decision lens

A submitted Application is driven by `OrchestrationService.evaluate()`, which runs a fixed 3-stage funnel before any approve/decline: (1) `DecisionService.evaluate()` applies hard knockouts (amount cap $100k, term 3–84mo) and an affordability **stub** (declared-or-assumed income − obligations − ~principal/term×1.10 must leave ≥$500 residual); a fail short-circuits to `declined` with codes like `amount_above_program_cap`. (2) `RiskService.assess()` builds a composite 0–100 score from device, identity, local SQL velocity counts, and prior charge-offs; ≥80 (or critical composite flag) → decline pre-lender, 50–79 → manual_review, <50 → accept — it persists a RiskAssessment row but does **NOT** write back to `Application.riskScore`. (3) `LenderRegistry.listEnabled()` resolves eligible products by category + resident state, then orchestration fans out **ALL eligible adapters in bounded parallel with a 5s timeout** (not a true tiered waterfall yet), ranks approvals by lowest total-repayable, caps at 5 offers. Zero approvals → decline reason codes aggregated onto `Application.declineReasonCodes`. Any decline fires `application.declined` → `ComplianceDocService.generateAdverseActionNoticeForApplication()` → maps stored codes through `ADVERSE_ACTION_REASON_CODES` (services/admin) → single-page PDF with verbatim ECOA non-discrimination + FCRA §615 language, retained 25 months. Adverse-action reasons therefore come from **three producers** (decision policy, risk, lender-aggregated) and must all resolve in the admin taxonomy or notice generation throws.

```mermaid
flowchart TD
    A[Application status=submitted] --> B[OrchestrationService.evaluate]
    B --> C[set status=underwriting]
    C --> D{DecisionService.evaluate\nhard knockouts + affordability stub}
    D -->|fail: amount_above_program_cap /\nterm_outside_program_range /\ninsufficient_residual_income| X[completeAsDeclined]
    D -->|pass| E{RiskService.assess\ncomposite score 0-100}
    E -->|score>=80 or critical flag\n-> decline| X
    E -->|50-79 manual_review /\n<50 accept -> proceed| F[LenderRegistry.listEnabled\nfilter by category + resident state]
    F -->|no candidates| G[decline: no_lender_program_match]
    G --> X
    F -->|candidates| H[fan-out ALL adapters\nparallel, 5s timeout\nrecord LenderRoute rows]
    H --> I{any approved?}
    I -->|yes| J[rank by lowest totalRepayable\ncap 5 -> status=offers_presented]
    I -->|no| K[aggregate lender decline reasonCodes\n-> status=declined]
    J --> L[notify application.offers_presented]
    K --> X
    X --> M[Application.declineReasonCodes + policyVersion\n+ auditOutbox application.declined]
    M --> N[fireNotify application.declined]
    N --> O[ComplianceDocService.generateAdverseActionNoticeForApplication]
    O --> P[buildAdverseActionNotice\nmap codes via ADVERSE_ACTION_REASON_CODES taxonomy]
    P --> Q[renderAdverseActionPdf\nECOA non-discrim + FCRA 615 bureau/60-day blocks]
    Q --> R[store PDF + Document row\nretainUntil = +25 months + audit]
    R --> S[notify consumer: notice ready]
```

| Step | Service | Detail | Guarantee |
|---|---|---|---|
| Intake + state guard | orchestration evaluate | Loads Application+user+profile; refuses unless `submitted`; flips to `underwriting`; submitCtx carries ip/ua/device | status-guard idempotency; every transition mirrored to auditOutbox |
| Decision policy | orchestration/decision | Knockouts (amount>$100k, term<3/>84mo); affordability STUB (assumed $6k income / $2k obligations when undeclared — and orchestration calls without declared values, so placeholders always used) | POLICY_VERSION `2026.05.02-mvp1` stamped; deterministic, no external calls |
| Risk gate | risk assess | Score = max(device, identity, velocity, prior charge-off); ≥80 decline / ≥50 review / <50 accept; consultative short-circuit; degrades open on error | atomic tx (assessment+flags+audit); fail-OPEN; RISK_POLICY_VERSION stamped |
| Candidate resolution | lender listEnabled | product.enabled && lender.enabled && category, then permittedStates filter; scaffold us_bank/engine_tech/queen_street throw pending_api_credentials | idempotent seeding; only wired adapters returned |
| Lender fan-out + quote | orchestration callWithTimeout + adapters | All eligible adapters in bounded parallel, 5s AbortController timeout; `app.riskScore` passed but never populated (mock_prime <650 gate inert) | per-adapter LenderRoute row for EVERY outcome; 5s bounds tail latency |
| Outcome persistence + ranking | orchestration persistResults | Approvals sorted lowest totalRepayable, cap 5 → Offers; zero → aggregate codes → declined | single tx; consumer-cost ranking makes self-favouritism structurally impossible |
| Decline notification fan-out | orchestration + webhook + notification | `application.declined` → AAN gen + merchant webhook + consumer notify; all best-effort | side-effect isolation; failures never roll back decision |
| Reason mapping | compliance-doc buildAdverseActionNotice + admin taxonomy | Maps each declineReasonCode through admin taxonomy; unknown code = thrown Error (fail-closed) | fail-closed; stable never-renamed taxonomy for ECOA defensibility |
| FCRA/ECOA render + retention | compliance-doc + adverse-action-pdf | Single-page PDF; lender-of-record header (fallback "Partner Bank, N.A."), FCRA §615 block, ECOA non-discrim block; retainUntil +25mo | idempotent on (Application, active); 25-month retention; SHA-256; 15-min presigned TTL |

**Risks**
- **Untaxonomied lender codes break AANs:** lender adapter decline codes (`amount_above_max`, `term_out_of_range`, `risk_score_below_threshold`, `affordability_fail`) + orchestration's `adapter_exception`/`adapter_timeout` are **NOT** in `services/admin/.../reason-codes.ts`. When a no-approval decline aggregates these, `buildAdverseActionNotice()` throws "unknown reason code" and AAN generation fails — **a declined consumer gets NO ECOA/FCRA notice.** No mapper layer exists.
- **`app.riskScore` never written back:** RiskService upserts a separate RiskAssessment row; orchestration passes the (null) column into LenderEvaluationContext, so mock-prime's `riskScore<650` knockout never fires — risk score does not gate lender eligibility at MVP.
- **Risk gate fails OPEN:** provider/assess exceptions are caught and the app proceeds to lenders — a degraded/compromised risk layer silently disables fraud/velocity declines.
- **Affordability is a self-declared/assumed stub:** every applicant evaluated against hardcoded $6k/$2k; no bureau/Plaid/payslip verification. Real ECOA affordability basis not established.
- **FCRA §615(a) score disclosure omitted on automated declines:** the bureau block only renders when a `bureau` contributor is passed; the orchestration auto-fire path passes none.
- **Not a real tiered waterfall:** despite seeded tier/priority, orchestration runs flat parallel and ranks by cost; tier descent / stop-on-enough-offers is absent.

### 6.4 Event / async lens

EazePay runs three async planes on Postgres + Redis (**no Kafka/SQS**). (1) **Audit outbox:** every state-changing service writes an `auditOutbox` row inside the same Prisma `$transaction` as its business write; a leader-elected `AuditDrainService` (every minute) drains pending rows in insertion order into an append-only hash-chained `AuditSink` (DynamoDB/S3 Object Lock), setting `publishedAt` rather than deleting — at-least-once with a last-line PII guard (`validateAuditPayload`) that intentionally jams poisoned rows until a human fixes them. (2) **Outbound webhook plane:** producers call the `WEBHOOK_PUBLISHER` port → fan-out `webhookDelivery` rows (one per active endpoint, deduped by unique `(endpointId,eventId)` = idempotent publish); a leader-elected `WebhookDispatcher` cron (every minute) ENQUEUES due rows into BullMQ `eazepay.webhook.deliveries` keyed by merchant; a per-replica `WebhookWorker` claims each row (atomic `pending→in_flight`), HMAC-signs and POSTs, records success / exponential-backoff retry (max 12 attempts ≈24h) / `dead_letter` / circuit-break (20 consecutive failures auto-pauses endpoint). (3) **Live internal event bus:** `EventsService.publish(tx,…)` writes an `eventLog` row transactionally and best-effort broadcasts over Redis pub/sub; `EventsSubscriber` (one SUB per replica) fans to SSE controllers, with `event_log` replay on reconnect. **Exactly-once is not attempted anywhere** — at-least-once + idempotency keys / unique constraints / row-claim guards. Three crons (webhook 41011, audit 41012, collection 41013) share a Postgres `pg_try_advisory_lock` leader election as the PRIMARY single-runner guarantee.

```mermaid
flowchart TB
  subgraph Producers
    APP[application.service\nsubmitted]
    ORCH[orchestration.service\nevaluate -> offers/declined]
    BILL[billing.service]
    PAY[payment.service\ncollectRepayment]
    SVCS[auth/user/merchant/admin/\nrisk/compliance services]
  end

  APP -->|PostSubmitHook| ORCH

  subgraph TXN[Prisma transaction - atomic write + event]
    AOB[(auditOutbox\npublishedAt=null)]
    ELOG[(eventLog)]
    WDEL[(webhookDelivery\nunique endpointId+eventId)]
  end

  SVCS -->|auditOutbox.create| AOB
  ORCH -->|auditOutbox.create| AOB
  PAY -->|auditOutbox.create| AOB
  BILL -->|events.publish tx| ELOG
  APP -->|events.publish tx| ELOG
  ORCH -->|WEBHOOK_PUBLISHER.publish\nfan-out rows| WDEL

  subgraph Crons[Leader-elected crons - pg_try_advisory_lock]
    ADRAIN[AuditDrainService\nEVERY_MINUTE / lock 41012]
    WDISP[WebhookDispatcher\nEVERY_MINUTE / lock 41011\nENQUEUE-ONLY]
    COLL[CollectionScheduler\nDAILY 08:00 / lock 41013]
  end

  AOB --> ADRAIN
  ADRAIN -->|validateAuditPayload\nput + mark publishedAt| SINK[(AuditSink\nDynamoDB+S3 ObjectLock\nhash chain)]
  ADRAIN -.poison PII row\nstays unpublished.-> AOB

  WDEL --> WDISP
  WDISP -->|enqueueDelivery jobId=deliveryId| BQ[[BullMQ queue\neazepay.webhook.deliveries\nkeyed by merchant]]
  BQ --> WORK[WebhookWorker\nevery replica\nconcurrency 10 / 2-per-merchant]
  WORK -->|claim pending->in_flight\nHMAC POST| EXT[Merchant endpoint]
  WORK -->|2xx| OK[delivered]
  WORK -->|5xx/timeout retry\nbackoff max 12| WDEL
  WORK -->|attempts>=12| DLQ[(status=dead_letter)]
  WORK -->|20 consec fails| PAUSE[endpoint auto_paused]

  COLL -->|collectRepayment| PAY

  ELOG --> PUB[(Redis pub/sub\nchannel)]
  PUB --> SUBR[EventsSubscriber\n1 SUB per replica]
  SUBR --> SSE[SSE controllers\nadmin/partner streams]
  ELOG -.reconnect replay listSince.-> SSE
```

| Step | Service | Detail | Guarantee |
|---|---|---|---|
| Producer writes state + outbox/event atomically | application/orchestration/billing/payment/auth/user/merchant/admin/risk/compliance-doc | Business mutation + async-notification row in one `$transaction`; audit via `tx.auditOutbox.create`, bus via `EventsService.publish(tx,…)` | transactional outbox (ADR-0019): no state without event, no event without state |
| Outbound webhook fan-out | webhook publish (WEBHOOK_PUBLISHER) | Finds active endpoints whose subscribed events `has` eventType; one webhookDelivery row each | idempotent publish: P2002 on unique (endpointId,eventId) swallowed; tenant-scoped |
| Audit outbox drain | audit AuditDrainService | Selects publishedAt=null ordered (occurredAt,id), batches 200, validates PII, puts to hash-chained sink, sets publishedAt; never deletes | at-least-once + ordered + hash-chained; poisoned row stays unpublished |
| Webhook dispatch enqueue | webhook WebhookDispatcher (lock 41011) | ENQUEUE-ONLY (SEC-035); pending due rows, batch 50, jobId=deliveryId | jobId idempotent across ticks; leader-gated |
| Webhook delivery | webhook WebhookWorker (all replicas) | Concurrency 10, per-merchant cap 2; re-fetch row, atomic claim, decrypt secret, HMAC-SHA256 `<ts>.<body>`, POST 10s timeout + idempotency-key | at-least-once; row-claim + idem header suppress dupes; BullMQ retries off (DB is sole authority) |
| Outcome / retry / DLQ / circuit-break | webhook recordOutcome | 2xx→delivered; 4xx(≠408)→terminal; else backoff (cap 4h); ≥12 attempts→dead_letter; 20 consec→endpoint paused+audit | bounded retry; DLQ; circuit breaker; manual replay |
| Daily repayment collection | payment CollectionScheduler (lock 41013) | Paginated sweep of due repayments; collectRepayment per row; per-row errors logged/skipped | leader-elected single-runner; provider idem key collapses dupes |
| Internal bus broadcast + SSE | events publish/subscriber/controllers | Best-effort Redis broadcast (before-commit, ADR-0019); 1 SUB/replica → SSE listeners; payloadPii envelope-encrypted (AAD bound to event uuid) | at-most-once live broadcast; exactly-once-perceived via listSince replay; tenant-scoped |
| Cron leader election (shared) | audit CronLeaderService | `pg_try_advisory_lock(lockId)` at handler entry; session-scoped (crash auto-releases); CRON_LEADER env + kill-switch secondary | single-runner survives env misconfig; per-row idem bounds duplicate work |

**Risks**
- **No central broker:** the "bus" is Postgres rows drained by 1-minute crons + Redis pub/sub. Async latency floor ~1 minute; cross-plane ordering not guaranteed.
- **ADR-0019 phantom-event window:** events broadcast to Redis BEFORE/independent of tx commit. On rollback, SSE subscribers may see an event whose eventLog row never persists; they self-correct only on reconnect replay, not on an already-open stream.
- **Webhook payloads unscrubbed:** only auditOutbox (SEC-040) and eventLog (assertSafePayload) have PII guards; `webhookDelivery.payload` has neither — a producer can put sensitive data in payload, stored plaintext in Postgres and posted in clear over HTTPS.
- **Per-merchant webhook cap is per-replica** (cap × N replicas) — noisy-neighbour isolation degrades as replicas scale.
- **DNS-rebinding SSRF gap deferred (SEC-004):** host resolved at registration and dispatch but TCP connect not pinned to the validated IP — a webhook URL could reach internal/IMDS targets between resolutions.
- **Poisoned audit row** retries forever and needs manual intervention; no automated DLQ/quarantine for audit (unlike webhooks).
- **BullMQ retries disabled (attempts:1):** DB row is the sole retry authority; if the cron is paused or never re-discovers a row left non-`pending`, deliveries can silently stall — no visible in_flight reaper/timeout.

## 7. Trust boundaries & blast radius

PCI/PII zones derived from catalog `dataClassification` + `externalDeps`, and per-critical-service failure impact.

| Zone | Boundary | What lives here | PCI/PII posture |
|---|---|---|---|
| **Public / untrusted ingress** | Internet → app edge | consumer-web (:3001, no-auth PII intake), partner-portal public surfaces (`/apply`, `/landing`), consumer-mobile, ez-check (zero data trust), inbound webhooks (HighSale HMAC, lender HMAC, e-sign) | Raw PII enters here (consumer apply); HMAC + replay protection on all inbound; webhooks app isolated (:3010) for blast-radius |
| **Authenticated tenant** | JWT + merchant membership | merchant-dashboard (:3002), partner-portal `/v/{brand}` brand portals | App-level tenant scope only (no RLS); delivery payloads can leak app metadata → manager-role gated |
| **Internal-restricted** | SSO + IP allowlist | admin-console (:3003), partner-portal master surfaces; JIT PII unmask | Highest trust tier; dual-control on declines ≥$25k and on PII unmask; per-read audit |
| **Core trusted backend** | API process boundary | apps/api (owns Postgres, Redis, JWT secrets, PII KEK `LOCAL_KEK_HEX`) | Single auth chokepoint; envelope-encryption KEK custody; **PCI SAQ A** (only PSP tokens + last4, no PAN) |
| **Encrypted data-at-rest** | Postgres / S3 | ConsumerProfile/BeneficialOwner encrypted blobs (AAD-bound), PaymentMethod tokens, Documents (SSE-KMS, retainUntil) | AES-256-GCM per-row DEK; **caveat: `User.email/phoneE164`, `Merchant.ein` plaintext at MVP** |
| **KMS / KEK** | Key custody | KEK wraps per-row DEKs (KMS target; LocalKeyManager dev) | Fail-closed; **caveat: dev KEK in process env collapses envelope if used prod-like** |

**Blast radius — what fails if each critical service dies:**

| Service dies | Immediate failure | Cascade |
|---|---|---|
| **auth** | Platform-wide outage — it is the single global `APP_GUARD`; every controller fail-closes | Total: no login, no API access, no MFA |
| **user (PiiVaultService)** | No PII seal/open across the fleet | merchant BO add, billing email, events payloadPii, webhook secrets, admin unmask all degrade/refuse |
| **api (modular monolith)** | Every other app loses its backend (BFF + domain) | partner-portal limps on its own Drizzle BFF; consumer/merchant/admin apps dark |
| **audit** | AuditOutbox stops draining; cron-leader election unavailable | All leader-elected crons (webhook dispatch, collection) lose their election host; SOC2 evidence gap |
| **orchestration** | No underwriting — submitted apps never reach offers/decline | No offers, no declines, no AANs; funnel stalls at `underwriting` |
| **payment** | No disbursement, no collection | Funded apps stuck at `contracted`; repayments uncollected (money-movement core) |
| **lender** | No eligibility/pricing | orchestration produces zero offers → blanket declines |
| **compliance-doc** | No adverse-action notices | Regulatory exposure on every decline (FCRA/ECOA notice not served) |
| **webhook** | Merchants stop receiving events | Merchant integrations blind; BullMQ backlog; DLQ growth |
| **events** | Live SSE/UI stops; replay still available | Operator/merchant command-center loses live status (degraded, not data loss — eventLog persists) |
| **Postgres** | Total platform stop | Every Prisma + Drizzle write fails; outbox + event_log unwritable |
| **Redis** | Live broadcast + BullMQ + rate limiting down | SSE delivery, webhook dispatch, throttling degrade (durability via outbox/event_log replay) |

## 8. Keeping this map alive

- **Regenerate from code, not memory.** This map is derived from a structured scan of `services/*`, `apps/*`, `apps/api/prisma/schema.prisma`, and `infra/terraform/`. Re-run the inventory + per-service catalog scan whenever a `@eazepay/service-*` module is added/removed or `app.module.ts` wiring changes. Cross-check against `docs/STACK.md` (canonical stack), `docs/INVENTORY.md` (build-vs-theatre register), and `docs/adr/` (ADRs cited inline: 0010 monolith, 0011 outbox, 0013 fair-routing, 0016/0017 PII vault, 0019 publish-before-commit, 0020 dual-ORM).
- **Diagrams as Mermaid in-repo** so GitHub renders them on PR and the map never drifts into an external Lucidchart no one updates. Keep the four lens diagrams verbatim from the flow analyses.
- **Owners:** assign a DRI per zone (auth/PII vault, money rails, decision engine, async/event backbone). The `regulated:true` tagged services (risk, compliance-doc) need a compliance reviewer in the loop on any change.
- **Review cadence:** re-audit before each ship gate (`/ship-ready`) and at minimum quarterly; treat any new external integration (Stripe go-live, Plaid wiring, KMS cutover, AWS `terraform apply`) as a forcing function to refresh §3, §4, and §7.

## 9. Open gaps & questions

**Money**
- No production `PaymentProvider` adapter in-tree — only MockPaymentAdapter (always-succeeds, `providerRef=mock-{key}`). Modern Treasury/Stripe wiring, real idempotency behavior, ACH return-code (R01–R85) handling, and NACHA return-rate gating are unimplemented.
- No Settlement / merchant-payout ledger — schema has no Settlement/Payout/Disbursement model; merchant money-out is unmapped because it does not exist yet.
- Real `ActivitySource` (bridge from disbursement ledger to billed gross) not implemented — only the mock hash adapter; cannot verify the fee base matches actual funded volume.
- Outbox drain/dispatch crons not opened this pass — at-least-once delivery + dedupe asserted from comments, not verified end-to-end.
- No reconciliation/settlement-reconciliation code under payment or billing.
- Reg E error-resolution / dispute workflow not located.
- Amortization + first-payment date are placeholders (now+30d, equal installments, not true P/I split) until `services/contract` renders the Reg Z schedule.

**Data / PII**
- **No Postgres RLS anywhere** in migrations (searched ROW LEVEL SECURITY / CREATE POLICY / set_config / current_setting — zero hits). Tenant isolation rests solely on service-layer `assertMember`.
- No explicit RTBF/right-to-be-forgotten erasure routine in code — only onDelete cascade + soft-delete archive.
- 25-month declined-application purge cron referenced in `docs/SOC2_EVIDENCE_MAP.md` but the actual job implementation was not confirmed.
- `docs/compliance/data-classification.md` exists but its full P4/P5 retention matrix was not read.
- Production `KmsKeyManagerAdapter` not confirmed — only the port + dev LocalKeyManager were verified.
- RBAC enforcement: no `@UseGuards`/guard files found under `apps/api/src/app/guards`; admin gating appears to rely on `User.isAdmin`/`platformRole` but the enforcing guard was not located. Note: admin RBAC is coarse — the richer `PlatformRole` enum is stored but NOT enforced per-route, so a `support`/`read_only` staffer with `isAdmin=true` could hit decline/unmask endpoints.

**Decision**
- **No mapper between lender/orchestration internal reason codes and the admin AAN taxonomy** (searched mapReason/reasonCodeMap/toAdverseAction/decline-reason-mapper — none exist). This is an unmitigated break: aggregated lender decline codes throw "unknown reason code" and produce NO adverse-action notice.
- Where `Application.riskScore` is ever populated could not be located — it is only read, never set from the risk assessment.
- buzzpay/us_bank/engine_tech/queen_street adapter quote logic not individually read (only mock_prime); their specific decline reason codes may add further untaxonomied codes.
- The submit→evaluate trigger and whether submitCtx device/IP fields are populated in practice was not traced upstream of orchestration.
- Whether `manual_review` (risk 50–79) pauses the funnel or merely flags while lenders still run was not fully confirmed (comments imply it "proceeds normally").

**Event / async**
- No dedicated event-bus consumer for cross-service side-effects — eventLog/pub-sub feeds SSE/UI only; service reactions are via direct port calls (PostSubmitHook, WEBHOOK_PUBLISHER, NotifyPort). "Consumers" of eventLog are SSE clients, not services.
- No confirmed in_flight-stuck reaper / visibility-timeout for webhookDelivery rows claimed by a crashed worker; the cron only selects `status='pending'` — potential silent stall, unverified.
- Admin DLQ surfacing not confirmed (no dead_letter/dlq hits in `services/admin/src`); how operators replay dead-lettered deliveries is unclear.
- Saga/compensation framing is light — orchestration records LenderRoute outcomes + compensating audit/decline rows, but there is no formal saga coordinator; `application/src/state-machine.ts` not read in full.
- Exactly-once is explicitly NOT implemented — all guarantees are at-least-once + idempotency keys + unique constraints + row-claim; no transactional dedupe store for inbound webhooks reviewed beyond the dispatcher's own outbound idempotency-key header.

**Cross-cutting build-vs-theatre flags**
- Production **DynamoDB/S3 audit sink not implemented** (`forRoot` throws for `sink='dynamodb'`); only dev local-fs sink exists, and its hash chain is single-process/single-replica.
- Audit PII guard is a **key-name denylist regex**, not value inspection — PII under an unmatched key name (`data`, `value`) propagates.
- **auth prod gap:** `app.module.ts` does not supply `totpVaultToken` → falls back to LocalTotpVaultAdapter whose KEK is SHA-256 of `JWT_ACCESS_SECRET` (not KMS); HS256 shared dev secret (Cognito RS256/JWKS not implemented); ConsoleNotificationAdapter only — no prod OTP/SMS delivery in the API-core path.
- **notification:** API wires all three channels to `console` — no real email/SMS/push sends in the wired API today; SES/APNs/FCM/Pinpoint declared but not implemented.
- **email mock-when-unset:** in `NODE_ENV=production` with `RESEND_API_KEY` unset, MockEmailAdapter is silently wired — password resets "succeed" with a synthetic id and never deliver. partner-portal's `server-email.ts` duplicates the Resend wrapper and writes NO `email_dispatch` audit row.
- **compliance-doc lender-of-record is a hardcoded placeholder** ("Partner Bank, N.A.") — notices are legally defective until swapped for the real bank-partner constant.
- **CRS Credit API (memory's chosen credit vendor) is NOT in this repo** — the wired soft-pull integration is HighSale, not CRS/StitchCredit.
- KYC/KYB, device/identity risk, Plaid bank-linking are all **mock-by-default ports**; non-mock selection throws "not yet implemented" and mock is hard-blocked outside `NODE_ENV=development` — i.e. these layers currently throw in any non-dev env unless a real provider is wired.
- Most IaC is **apply-gated** (not `terraform apply`-ed); ECS module not composed into an env; DNS managed out-of-band (no Route53/Cloudflare provider in IaC).
