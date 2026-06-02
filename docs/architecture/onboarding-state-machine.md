# Onboarding & Activation — the state machine

> The single source of truth for how a business goes from "yes" to "live" across every
> vertical (MedPay, TradePay, CoachPay, VetPay), with the least human touch the law allows.
>
> Decision record: [ADR-0027](../adr/0027-onboarding-activation-state-machine.md).
> Today's code: `apps/partner-portal/lib/orchestrator/provision.ts` (provisioning half),
> `apps/partner-portal/lib/onboarding-data.ts` (intake/KYB model).

This is **Phase 0**: the manual runbook written as an explicit machine. You cannot automate
what you cannot specify. Everything downstream (the harness, the agents, the gate UIs) is
built against the states, guards, and compensations defined here. If a behavior isn't in
this document, it isn't in the system.

---

## 1. The shape of the thing

One durable run — `OnboardingRun` — moves through **five phases**. Most steps are
deterministic. Four steps call a **governed agent** for a *proposal*. Four transitions are
**hard regulated gates** where a human decides. Provisioning is a **saga** with explicit
compensation.

```
INTAKE            IDENTITY & KYB         UNDERWRITING        PROVISIONING        ACTIVATION
─────────         ───────────────        ─────────────       ─────────────       ──────────
requested      →  kyb_running         →  underwriting     →  provisioning     →  activating
intake_validating docs_pending  (wait)    risk_review (GATE)  (8-step saga)       live  ✅
info_pending (wait) kyb_review  (GATE)     approved
triaged           kyb_cleared

exception / terminal:  declined ⛔ (business)   ·   failed 🛑 (technical → DLQ)   ·   cancelled
```

Read the rest of this doc as: **states** (§2) → **transitions & guards** (§3) →
**the saga** (§4) → **the gates** (§5) → **the agents** (§6) → **PII & audit** (§7) →
**the types** (§8) → **build plan** (§9) → **open questions** (§10).

---

## 2. States

| State | Phase | Kind | Entered when | Agent | Gate |
|---|---|---|---|---|---|
| `requested` | Intake | initial | `/book` submission lands (vertical, volume band, contact, EIN) | — | — |
| `intake_validating` | Intake | automated | run created | — | — |
| `info_pending` | Intake | **wait** (applicant) | required field missing/invalid | `comms-drafter` | — |
| `triaged` | Intake | automated | intake valid + risk tier assigned | `intake-triage` | — |
| `kyb_running` | KYB | automated | triage complete | — | — |
| `docs_pending` | KYB | **wait** (applicant) | a required doc is missing/unreadable | `doc-intake`, `comms-drafter` | — |
| `kyb_review` | KYB | **wait** (human: BSA/compliance) | any KYB flag (see §5.1) | `kyb-adjudicator` | **GATE 1** |
| `kyb_cleared` | KYB | automated | KYB clean OR human cleared | — | — |
| `underwriting` | Underwriting | automated | KYB cleared | — | — |
| `risk_review` | Underwriting | **wait** (human: risk) | decline or over-ceiling (see §5.2) | — | **GATE 2** |
| `approved` | Underwriting | automated | under ceiling OR human approved | — | — |
| `provisioning` | Provisioning | automated (saga) | approved | — | — |
| `activating` | Activation | automated | saga complete | — | — |
| `live` | Activation | **terminal ✅** | activation smoke test passes | `comms-drafter` | — |
| `declined` | — | **terminal ⛔** | business decision to decline | `comms-drafter` | **GATE 4 if credit-adjacent** |
| `failed` | — | terminal-on-exhaustion 🛑 | technical failure after retries | — | — |
| `cancelled` | — | terminal | applicant withdraws / SLA abandon | `comms-drafter` | — |

**Wait states** carry an SLA timer (BullMQ delayed job). On expiry they escalate (reminder
comms, then ops alert, then `cancelled` for applicant-blocked waits). `failed` is technical
and **distinct** from `declined` — we never issue an adverse-action notice for a webhook
timeout.

---

## 3. Transitions & guards

Every transition writes an `audit_log` row (`actor`, `action`, `from`, `to`, `payload`) and
appends to the hash-chained timeline. `[guard]` = deterministic predicate that must hold.

```
requested ──▶ intake_validating                          [always]
intake_validating ──▶ info_pending                       [!requiredFieldsPresent || !einFormatValid]
intake_validating ──▶ triaged                            [requiredFieldsPresent && einFormatValid]
info_pending ──▶ intake_validating                       [applicant resubmits]
info_pending ──▶ cancelled                               [sla.expired(applicant)]

triaged ──▶ kyb_running                                  [always]   (intake-triage proposal recorded)
kyb_running ──▶ docs_pending                             [requiredDocsMissing]
kyb_running ──▶ kyb_review                               [anyKybFlag]                 ← GATE 1
kyb_running ──▶ kyb_cleared                              [kybClean && !requiredDocsMissing]
docs_pending ──▶ kyb_running                             [doc-intake: allRequiredDocsAccepted]
docs_pending ──▶ cancelled                               [sla.expired(applicant)]
kyb_review ──▶ kyb_cleared                               [human: cleared]
kyb_review ──▶ declined                                  [human: reject]

kyb_cleared ──▶ underwriting                             [always]
underwriting ──▶ approved                                [score >= autoApproveBar && volume <= ceiling]
underwriting ──▶ risk_review                             [score < autoApproveBar || volume > ceiling || processorDecline]  ← GATE 2
risk_review ──▶ approved                                 [human: approve]
risk_review ──▶ declined                                 [human: decline]            → GATE 4 if credit-adjacent

approved ──▶ provisioning                                [always]
provisioning ──▶ activating                              [saga.allStepsDone]
provisioning ──▶ failed                                  [saga.unrecoverable] (after compensation, §4)

activating ──▶ live                                      [smokeTest.pass]
activating ──▶ failed                                    [smokeTest.fail && retriesExhausted]
```

```mermaid
stateDiagram-v2
    [*] --> requested
    requested --> intake_validating
    intake_validating --> info_pending: missing/invalid
    intake_validating --> triaged: valid
    info_pending --> intake_validating: resubmit
    triaged --> kyb_running
    kyb_running --> docs_pending: docs missing
    kyb_running --> kyb_review: flag (GATE 1)
    kyb_running --> kyb_cleared: clean
    docs_pending --> kyb_running: docs accepted
    kyb_review --> kyb_cleared: human clears
    kyb_review --> declined: human rejects
    kyb_cleared --> underwriting
    underwriting --> approved: auto (under bar+ceiling)
    underwriting --> risk_review: flag (GATE 2)
    risk_review --> approved: human approves
    risk_review --> declined: human declines
    approved --> provisioning
    provisioning --> activating: saga done
    provisioning --> failed: unrecoverable
    activating --> live: smoke pass
    activating --> failed: smoke fail
    live --> [*]
    declined --> [*]
    failed --> [*]
```

---

## 4. The provisioning saga (`provisioning` state)

Reuses and extends today's 4 steps. Each step is **idempotent** (dedupe on
`partnerId` + idempotency key, ADR-0015) and classified by the saga taxonomy. Ordering rule:
**pivot before irreversible, irreversible dead last** — so a mid-saga failure never sends a
premature "you're live."

| # | Step | Class | Adapter / action | Compensation on rollback |
|---|---|---|---|---|
| 1 | `highsale_subaccount` | compensatable | `createSubAccount()` (exists) | deactivate sub-account |
| 2 | `marketplace_defaults` | compensatable | copy brand lender allowlist → `partner_marketplaces` | delete partner marketplace rows |
| 3 | `settlement_bank_config` | compensatable | store + verify settlement account (micro-deposit/Plaid) | remove settlement config |
| 4 | `micamp_mid` | **pivot** | `provisionMid()` (exists) — boards the MID | **no clean undo** → close MID + flag ops |
| 5 | `pixel_attribution_setup` | compensatable | provision CAPI dataset + offline-conversion feed | delete pixel/dataset config |
| 6 | `partner_portal_seed` | compensatable | branding, webhook subs, ownership rows (exists, partial) | delete seeded rows |
| 7 | `user_rbac_provision` | compensatable | create owner principal + RBAC grants | revoke principal + grants |
| 8 | `owner_invite_comms` | **irreversible** | send owner invite + "you're live" | cannot undo → **ordered last**, send-once via idempotency key |

**Failure policy.** Transient error → retry with backoff (BullMQ). Retries exhausted on a
**compensatable** step → run compensation for all completed steps in reverse, then `failed`.
Failure on/after the **pivot** (step 4) → do **not** auto-compensate the MID; park to
`failed` with `needs_ops_review` and a compensation checklist (close MID is a processor-side
action with its own side effects). Failure of step 8 (irreversible) → it already deduped;
log and continue to `activating` (the invite either sent or will be re-driven idempotently).

---

## 5. The gates (agent proposes, human disposes)

### 5.1 GATE 1 — KYB / sanctions (state `kyb_review`)
Triggered by **any** of: `ofacScreen=fail|review`, `pepScreen=fail|review`, `fincenBoi=fail`,
`adverseMedia=fail`, `irsTinMatch=fail`, `secretaryOfState=fail`. Owner: **BSA/AML officer**
(sanctions/PEP) or compliance (BOI/TIN/SoS). The `kyb-adjudicator` agent attaches a
plain-English synthesis + per-check evidence + a recommendation and a confidence. **The agent
never clears a sanctions or PEP hit.** Human action: `clear` (→ `kyb_cleared`) or `reject`
(→ `declined`), both written to audit with the human actor id.

### 5.2 GATE 2 — Underwriting / merchant risk (state `risk_review`)
Triggered by: internal risk score `< autoApproveBar`, estimated volume `> autoApproveCeiling`
(per-vertical config), or a MiCamp processor decline/refer. Owner: **risk**. SR 11-7 lens —
the score is a model output, the *decision* is a human at this gate. Action: `approve`
(→ `approved`) or `decline` (→ `declined`).

### 5.3 GATE 3 — High-risk vertical / EDD (folded into GATE 1/2)
`intake-triage` may flag enhanced due diligence (MCC, vertical, volume band). EDD just means
the run is *forced* through `kyb_review` and `risk_review` even if checks are clean — never
auto-advanced.

### 5.4 GATE 4 — Adverse action (on `declined`, if credit-adjacent)
If the decline touches a consumer-credit-adjacent path, the existing **Reg B reason-code
translation layer (Task #47)** generates the adverse-action notice from the *decline reason*,
never from the agent's prose. Merchant-risk declines that aren't credit decisions are
notified plainly (not as a Reg B notice).

---

## 6. The four agents

Shared contract for **every** agent:
- **Input:** the run's current state + the specific artifacts for its job, **PII masked/tokenized**
  (ADR-0016/0017). An agent sees "EIN ••••4521", not the EIN, unless a named regulated step
  JIT-unmasks under audit.
- **Output:** a **structured `AgentProposal`** (schema-validated). Prose lives in `summary`;
  decisions live in typed fields the orchestrator can act on.
- **Authority:** none direct. No DB write, no money move, no "approve/clear/send". The
  orchestrator applies the proposal or parks at a gate.
- **Governance:** every call logged ([[agent-audit-log]]) with model, version, prompt hash,
  tokens, latency, and the proposal. Governed by [[agent-governance]].
- **Rollout:** ships in **shadow** (proposes; human still decides; we measure agreement),
  promoted to **auto on the happy path** only when its eval set clears bar ([[eval-gate-engineer]]).

| Agent | Runs at | Proposes | Must never | Eval metric |
|---|---|---|---|---|
| `intake-triage` | `intake_validating`→`triaged` | normalized fields, risk tier, EDD flag, vertical fit | auto-decline | tier-agreement vs human; EDD recall |
| `doc-intake` | `docs_pending` (per upload) | doc type, extracted fields, accept/needs-better, mismatch flags | mark a regulated doc compliance-sufficient alone | extraction accuracy; false-accept rate (target 0) |
| `kyb-adjudicator` | end of `kyb_running` | route (clean/flag), per-check synthesis, confidence | clear a sanctions/PEP hit | route-agreement; **zero** clean-clears of a true hit |
| `comms-drafter` | entry to wait/terminal states | drafted templated message for the state | send (send is a gated adapter), invent terms/rates | template-fit; tone/PII-leak checks |

---

## 7. PII & audit obligations (non-negotiable)

- **Classify before write; encrypt at rest** ([[pii-first-design]]). EIN, beneficial-owner
  PII, bank/settlement details, contact PII → PII vault + envelope encryption (ADR-0016).
- **JIT unmask** (ADR-0017) only at the regulated step that needs cleartext, logged.
- **Agents get masked/tokenized PII** — never raw, except a named JIT-unmask step under audit.
- **Immutable audit** (ADR-0011 outbox + hash-chained timeline): every transition, every agent
  proposal, every gate decision, every human override is an append-only row. This is the
  BSA/AML + SOC 2 CC8.1 + Reg B record.
- **Idempotency keys** (ADR-0015) on every adapter call; **tenant scope + RLS** (Task #51) on
  every row. **Retention + RTBF** capability on applicant PII for abandoned/declined runs.

---

## 8. The types (extends today's `provision.ts`)

```ts
// Generalizes ProvisionRun → the whole journey. Same BullMQ transport (ADR-0023).
export type OnboardingState =
  | 'requested' | 'intake_validating' | 'info_pending' | 'triaged'
  | 'kyb_running' | 'docs_pending' | 'kyb_review' | 'kyb_cleared'
  | 'underwriting' | 'risk_review' | 'approved'
  | 'provisioning' | 'activating' | 'live'
  | 'declined' | 'failed' | 'cancelled';

export type Brand = 'medpay' | 'tradepay' | 'coachpay' | 'vetpay' | 'ai_funding'; // + vetpay (ADR-0027)

export interface OnboardingRun {
  id: string;
  partnerId: string | null;
  brand: Brand;
  state: OnboardingState;
  // The provisioning saga lives inside the run once state === 'provisioning'.
  steps: ProvisionStep[];          // reuse existing ProvisionStep, extended to 8 (§4)
  riskTier: 'standard' | 'edd' | null;
  gate: null | { kind: 'kyb_review' | 'risk_review'; openedAt: string; assignee: string | null };
  sla: { deadlineAt: string | null; escalations: number };
  startedAt: string;
  updatedAt: string;
  terminalAt: string | null;
  declineReason: string | null;    // drives Reg B notice; NEVER the agent's prose
  failureReason: string | null;    // technical; distinct from declineReason
}

// Agents return this. The orchestrator — not the agent — acts on it.
export interface AgentProposal<T> {
  agent: 'intake-triage' | 'doc-intake' | 'kyb-adjudicator' | 'comms-drafter';
  runId: string;
  model: string; modelVersion: string; promptHash: string;
  confidence: number;              // 0..1
  summary: string;                 // human-readable; never executed
  proposal: T;                     // typed, machine-actionable
  createdAt: string;
}
```

The orchestrator's `runSteps()` becomes a `step(state)` reducer: load run → if state has an
agent, call it → record proposal to audit → evaluate the deterministic guard → transition or
park at gate → persist → enqueue next. The control flow stays exactly as deterministic as
`provision.ts` is today.

---

## 9. Build plan (each phase ships independently)

- **Phase 0 — this document.** ✅ The spec. Nothing is built against assumptions; it's built
  against §2–§8.
- **Phase 1 — Generalize the harness.** Rename/extend `ProvisionRun`→`OnboardingRun`,
  `ProvisionStepName`→8 steps (§4), add the `OnboardingState` union + the `step(state)`
  reducer. Add `vetpay` to the brand enum; reconcile `ai_funding→medpay`. Pure refactor of
  existing deterministic code; no agents yet. All states auto-advance or park; gates are
  manual-only. **This alone joins the two halves into one run.**
- **Phase 2 — Deterministic intake + KYB.** Wire `requested → … → kyb_cleared` with the real
  KYB adapters (IRS TIN, SoS, OFAC, PEP, FinCEN BOI, adverse media). Gates open to humans in
  the existing Onboarding Command Centre UI. **No agents — rules + humans only.** At this
  point you can run a merchant end-to-end with humans at the four gates.
- **Phase 3 — Add the agents in shadow.** Land the four agents behind the governance harness;
  they propose, humans still decide, we log agreement. Build the per-agent eval sets.
- **Phase 4 — Gate UIs + compensation.** Build the two gate review screens (KYB, risk) with
  the agent summary attached, and implement the saga compensation handlers the orchestrator
  currently stubs (`TODO(db)`).
- **Phase 5 — Promote to auto on the happy path.** Per agent, once its eval clears bar, allow
  it to auto-advance the clean majority. Flags still route to humans. Measure the
  human-touch rate per vertical; that number *is* the automation KPI.

---

## 10. Open questions (decide before Phase 2)

1. **Auto-approve ceiling per vertical** — what volume/ticket/MCC bands auto-advance vs.
   force `risk_review`? (risk-underwriting-engineer + bsa-officer input.)
2. **SLA timers** — how long in `info_pending` / `docs_pending` before reminder → ops alert →
   `cancelled`? Per channel?
3. **Settlement verification** — micro-deposit vs. Plaid instant for `settlement_bank_config`?
4. **MID compensation** — confirm the MiCamp close-MID side effects so the step-4 pivot
   checklist is exact.
5. **Which declines are credit-adjacent** (GATE 4 Reg B vs. plain merchant-risk notice)? Needs
   a written classification from compliance.
6. **Agent model tiering** — which agent needs which model? `kyb-adjudicator` (highest stakes)
   vs. `comms-drafter` (cheapest)? Feeds cost + eval design.
