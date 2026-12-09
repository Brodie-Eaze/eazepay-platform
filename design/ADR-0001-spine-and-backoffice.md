# ADR-0001 — One spine, one stack, queue-first back office
## 2026-06-10 · Decided by Brodie ("it should all be running on this setup")

## Decision
**The platform consolidates onto ONE backend: `apps/api` — NestJS + Prisma + PostgreSQL,
with Redis + BullMQ for queues/jobs, on AWS (RDS + ECS Fargate).** This is "Spine B," the
serious engine that already has the real decision service, lender adapters, and the proper
`Application / Offer / Contract / Loan / LenderRoute` schema. It is exactly the stack on
STACK-CHEATSHEET.md.

The parallel "Spine A" (partner-portal's own Drizzle Postgres) is retired as a source of
truth. The Next.js apps become pure frontends + BFF that call `apps/api`. The two-database,
two-ORM split that the back-office audit identified as the root architectural debt is closed
by collapsing onto Spine B.

## Why
- The founder showed the canonical stack (NestJS + Prisma + Postgres) and said the platform
  "should all be running on this setup." Prisma + NestJS = Spine B.
- Spine B is the institutional-grade engine you'd want at 1,000 apps/day across verticals; it
  already models the full lending lifecycle.
- Running two half-built spines is the thing that makes the application loop fail to close.
  One spine = outcomes can actually flow back to the merchant portals.

## Consequences
- The application loop closes on Spine B: apply → `apps/api` creates the `Application` (one real
  UUID) → orchestration/lender → webhook outcome persists to `Offer`/`Application` → SSE/event
  pushes back to the merchant portal AND the back office, all reading the same Postgres.
- Frontends stop reading mock/seed/localStorage and read `apps/api` endpoints.
- "Brand/vertical" becomes a row (a `Vertical` table) referenced by FK — add VetPay by INSERT.
- No more Drizzle `applications` table as truth; migrate/retire it.

## The back office it produces — queue-first, not partner-first
A real fintech back office is organized around the **live application queue**, not a partner
directory. The operating model (from BACK-OFFICE-BLUEPRINT.md):

```
(home)    Queue          ← live cross-vertical application work surface — what ops stares at all day
Lenders   Health · Routing · Network/Access
Risk      Review (fraud/AML/OFAC) · Adverse Actions · Audit
Partners  Onboarding · Directory (portfolio + concentration, NOT a leaderboard)
Money     Billing · Reconciliation
System    Activity (real SSE) · Queues · Webhooks · Developer
```

The signature surface: **click one application → consumer → merchant → lender decision →
settlement → audit trail, one connected story, with actions (re-route, request docs, decision,
trigger adverse-action).** That is "what the back office looks like."

## Build order (waves)
- **Wave 1 (running):** security P0 + front-door tells (leaderboard→portfolio, live Command Center).
- **Wave 2:** close the loop on Spine B — one real UUID end-to-end; apply → apps/api → outcome
  back to portal + back office reading real Postgres; replace fabricated counts/synth detail.
- **Wave 3:** build the application engine — `/queue` (home) + `/queue/[appId]` lifecycle case
  view + exception queue + FCRA register + routing control + reconciliation + fraud/AML.
- **Wave 4:** platform — brand-as-row + real JWT tenant fence + one DB + pagination.
- **Wave 5:** intelligence — anomaly+attribution, concentration/forecast, churn, NL query.
- **Track B (parallel):** design-system kit + reskin rollout into every remaining page.

Running on AWS (RDS + ECS Fargate) per STACK-CHEATSHEET.md — the foundation step is `aws-foundation`.
