# @eazepay/ez-check

Standalone soft-pull pre-qualification product — its own deployable.

## What it does

The marketing + checkout + onboarding surface for **EZ Check**, a
pre-qualification engine sold as a standalone product (vertical-agnostic,
not coupled to the EazePay lender marketplace). It tells the product
story — smart form, soft-pull pre-qual agents (FCRA / GLBA, zero credit
impact), and composable smart routing — and funnels a buyer from landing
through pricing into setup:

```
/  →  /sales  →  /checkout  →  /onboarding
```

This is a separate Railway service on its own domain. The public copy
deliberately does not name the back-office systems the qualified-buyer
payload forwards to during onboarding. The pre-qual engine itself is the
product narrative here, not back-end code shipped in this app.

## Stack

- Next.js 14 (App Router, React 18) — `output: 'standalone'` for Docker;
  `outputFileTracingRoot` = monorepo root
- Tailwind CSS + a local theme module (`lib/ez-check-theme.ts`); copy is
  inline in the page components
- Inter via `next/font`
- Port `3105` in dev; the container binds `0.0.0.0:$PORT` in production
- Security headers (HSTS, `X-Frame-Options: DENY`, nosniff, referrer +
  permissions policy) set in `next.config.mjs`
- TypeScript, ESM. No backend dependency — pages render with inline
  static content.

## Run locally

```bash
pnpm --filter @eazepay/ez-check dev
```

The app starts on `http://localhost:3105` with no backend running.

## Routes / surface

- `/` — marketing landing
- `/sales` — sales presentation deck
- `/checkout` — pricing + agreement + start-onboarding form
- `/onboarding` — 3-module post-checkout setup screen
- `/ads/medpay/*` — static + video ad-creative pages (asset-only;
  `scripts/` render/record them)

## Environment

None required — every route is statically renderable with inline
content. In production:

- `PORT` — Railway injects this; the standalone server respects it
- `NODE_ENV`, `NEXT_TELEMETRY_DISABLED` — set by the Dockerfile

## Testing

```bash
pnpm --filter @eazepay/ez-check typecheck
```

`next.config.mjs` keeps `typescript.ignoreBuildErrors: false` (type
errors fail the build) and `eslint.ignoreDuringBuilds: true`.

## Deploy

**Railway**, as its own service separate from the partner-portal, built
from `Dockerfile.ez-check` (deps → builder → runner, Next.js standalone,
~150 MB image; only the `@eazepay/ez-check` workspace is built). Config
lives in `railway.ez-check.toml`:

- `startCommand = node apps/ez-check/server.js`
- health check `/`, 30s timeout, restart on failure (max 3)

One-time wiring: `railway link --service ez-check`, point the service's
config file at `railway.ez-check.toml`, deploy, then attach a custom
domain on the Networking tab.

## Related

- `apps/partner-portal` — the primary hosted experience; this app mirrors
  its Dockerfile / standalone-output shape but ships isolated
- The pre-qual data pulls (credit / income / fundability tier) described
  in the copy are the platform's decisioning capability — not implemented
  in this marketing app.
