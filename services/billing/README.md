# @eazepay/service-billing

Platform-fee invoicing — config, generation, lifecycle, and recipient
confirm/dispute. ([ADR-0018](../../docs/adr/0018-billing-service.md))

## Responsibilities

- Per-merchant `BillingConfig` (cycle, day-of-period, auto-send,
  payment-link template, encrypted send-to email)
- Generate invoices from funded volume for a period: fee = gross
  funded cents × vertical fee-bps ÷ 10000 (MedPay 350 / TradePay 500 /
  CoachPay 600 / Multi-brand 450, default 450)
- Invoice lifecycle: draft → sent → paid / overdue / voided, plus
  fee-pct / amount / due-date edits and manual payment recording
- One-shot confirm/dispute tokens for the public recipient page
- Every mutation writes an `InvoiceActivity` row in the same Prisma
  transaction (no state change without an audit entry) and best-effort
  publishes to the event bus

## Public API

- `BillingModule.forRoot({ prismaToken, activitySource, isDevelopment, confirmTokenTtlHours?, enabled? })`
- `BillingService` — config CRUD, `previewGenerate` / `runGenerate`,
  invoice queries + mutations (`setStatus`, `setFeePct`, `setAmount`,
  `setDueDate`, `voidInvoice`, `recordPayment`), confirm-token mint +
  resolve + decision
- `BillingController` (`/billing/*`) and `BillingConfirmController`
  (`/public/billing/confirm/:token`)
- `parseMonthlyPeriod`, `currentMonthlyPeriodId`, type `Period`
- Port: `ActivitySource` — supplies `grossFundedCentsForPeriod(...)`

## Dependencies

- `@eazepay/service-user` (`PiiVaultService` — envelope-encrypts
  `sendToEmail` and dispute reasons with per-row AAD),
  `@eazepay/service-auth` (JWT + Admin guards),
  `@eazepay/service-events` (`EventsService`, `@Optional`),
  `@eazepay/service-audit`
- `@eazepay/shared-types`, `@eazepay/shared-utils`
- External: Postgres (Prisma), nestjs-zod, @nestjs/throttler

## How to run / test

```bash
nx test service-billing        # vitest run --root services/billing
nx typecheck service-billing
```

## Notes

- **Feature-gated.** `forRoot` returns an inert no-op module unless
  `enabled: true` — code can ship to `main` behind the flag and stay
  dark until Resend + settlements are wired and accounts is ready.
- **Activity source is partly a stub.** Only the `mock` adapter exists
  (dev-only — it throws outside development). The `settlements` adapter
  is the next PR; `forRoot` refuses to boot rather than silently fall
  back to mock.
- `EventsService` is `@Optional` so the module boots when
  `EVENTS_ENABLED=false`; a `PiiInEventPayloadError` is rethrown (dev
  bug), any other publish error is absorbed and recovered via event-log
  replay.
- `feeBps` recompute is override-aware: editing fee-pct only recomputes
  amount when the current amount still equals `gross × oldBps ÷ 10000`.
- Owns five Prisma models: `BillingConfig`, `Invoice`,
  `InvoicePayment`, `InvoiceActivity`, `ConfirmToken`.
