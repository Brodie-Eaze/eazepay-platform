# @eazepay/service-email

Branded transactional email — render, send via a pluggable provider,
and audit every dispatch.

## Responsibilities

- Render brand-aware templates (`welcome`, `password_reset`,
  `team_invite`, `invoice_issued`) resolving from-address, accent, logo,
  and support contact per `BrandCode` (`+ 'master'` for operator mail)
- Send through a single transport port — Resend in production, a Mock
  in dev/tests — selected at module-init by env, not at call site
- Idempotency-keyed sends: the caller's key becomes Resend's
  `Idempotency-Key` header (24h server-side dedup); a UUID is minted
  when omitted
- Best-effort audit: every send records a row in the `email_dispatch`
  table for SOC2 evidence

## Public API

- `EmailModule.forRoot({ prismaToken?, auditWriter? })`
- `BrandedEmailService` — `sendWelcome`, `sendPasswordReset`,
  `sendTeamInvite`, `sendInvoiceIssued` (each takes `{ brand, to, idempotencyKey?, vars }`)
- Port: `EmailProvider` (`SendEmailInput` / `SendEmailResult`, token `EMAIL_PROVIDER`)
- Adapters: `ResendEmailAdapter`, `MockEmailAdapter`
- Audit port: `EmailDispatchAuditWriter` (token `EMAIL_DISPATCH_AUDIT`),
  `PrismaEmailDispatchAudit`, console fallback
- `./web` subpath export for the renderer used outside Nest

## Dependencies

- `@eazepay/shared-types` (`BrandCode`), `@eazepay/shared-utils`
- External: native `fetch` (no Resend SDK), Postgres (Prisma) for the
  audit adapter

## How to run / test

```bash
nx test service-email          # vitest run --root services/email
nx typecheck service-email
```

## Notes

- **Mock-when-unset.** `EmailModule` wires `ResendEmailAdapter` only
  when `RESEND_API_KEY` is set; otherwise `MockEmailAdapter` (no
  outbound mail). In `production` with the key unset it logs a warning
  and still mock-sends — set `RESEND_API_KEY` to go live.
- **Adapter port pattern.** `BrandedEmailService` renders + audits; the
  provider only ships bytes. Swapping Resend → SES/SendGrid is a new
  adapter, no service change.
- **Audit posture.** Rows record brand / recipient / template / subject
  / provider id / idempotency key — never the rendered body (the body
  is regenerable from template + args; args may carry PII). Audit
  failures are logged, never block the send.
- `ResendEmailAdapter` distinguishes transient (5xx, rate-limit,
  timeout/network) from permanent (`invalid_from`, other 4xx) via
  `EmailSendError.meta.transient`; 15s request timeout.
- Single recipient only — multi-recipient is intentionally unsupported
  so each addressee gets its own audit row.
- `email_dispatch` schema lives in `apps/api/prisma/schema.prisma`
  (migration `20260517_email_dispatch_audit`).
