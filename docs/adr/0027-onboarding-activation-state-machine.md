# ADR-0027: One durable onboarding-and-activation state machine, with a thin governed-agent layer on the judgment steps

- **Status:** Proposed
- **Date:** 2026-06-02
- **Deciders:** Brodie (founder/CTO)

## Context

We need to onboard 10–20 merchants/day across verticals (MedPay, TradePay, CoachPay,
VetPay) with as little human touch as the law allows. Today the work is split across two
halves that were built at different times and don't talk to each other as one flow:

- **Intake → approve** is operator-driven. It's modelled in `apps/partner-portal/lib/onboarding-data.ts`
  (`OnboardingStatus`: `invited → started → kyb_running → docs_pending → info_pending →
  review → approved → declined`, plus KYB checks, doc requests, comms, a hash-chained
  timeline). A human walks each business through the Onboarding Command Centre.
- **Approve → live** is already automated. `apps/partner-portal/lib/orchestrator/provision.ts`
  is a durable, BullMQ-backed (ADR-0023), Postgres-persisted orchestrator: 4 idempotent
  steps (`highsale_subaccount → marketplace_defaults → micamp_mid → partner_portal_seed`),
  resume-from-failing-step, audit_log writes per transition (ADR-0011).

The gap is the **human-driven middle**: intake validation, document chasing, KYB
adjudication, and merchant-risk/underwriting review. That's where the per-merchant hours
go, and it's the thing that won't scale to 10–20/day without help.

The tempting answer is "add an agent framework" (Temporal, Inngest, LangGraph) and let
agents drive onboarding. That is the wrong instinct for a regulated money business: an LLM
must never be the actor that *clears a sanctions hit, approves a merchant, or sends an
adverse-action notice*. And we already own a proven durable-step pattern — adding a second
orchestration engine is cost and risk with no gain.

## Decision

**Generalize the existing provisioning orchestrator into one end-to-end
Onboarding-and-Activation state machine, and add a thin layer of four narrow,
governed agents that *propose* on the judgment steps while deterministic rules and
humans *dispose*.**

1. **One state machine, one engine.** Extend the `ProvisionRun`/`ProvisionStep` pattern
   in `provision.ts` into an `OnboardingRun` that spans all five phases — Intake → Identity
   & KYB → Underwriting → Provisioning → Activation — on the **same BullMQ transport**
   (ADR-0023). No Temporal, no Inngest, no second engine. The full spec, including every
   state, guard, and compensation, lives in
   [`docs/architecture/onboarding-state-machine.md`](../architecture/onboarding-state-machine.md).

2. **Agents propose, the machine disposes.** Four narrow agents, each doing exactly one
   judgment job, each governed and audit-logged ([[agent-governance]], [[agent-audit-log]]):
   - `intake-triage` — normalize the application, assign a risk tier, flag EDD candidates.
   - `doc-intake` — classify + extract uploaded documents, validate against the required-doc
     checklist, flag mismatches.
   - `kyb-adjudicator` — synthesize the KYB check outputs into a recommendation + confidence,
     and route (clean → auto-advance, any flag → human).
   - `comms-drafter` — draft the correct templated comms for the current state.

   No agent has DB-write, money-move, or "approve/clear/send" authority. Agents emit
   **structured proposals**; the deterministic orchestrator applies them, or parks the run
   at a gate for a human. Every agent call carries masked PII only (ADR-0016/0017), bounded
   tools, and a structured-output contract.

3. **Four hard regulated gates** where an agent may summarize but never decide:
   - **Sanctions / PEP hit** (OFAC, PEP) → BSA/AML officer clears. Never auto-cleared.
   - **KYB / FinCEN BOI failure** → compliance review.
   - **Underwriting decline or over-ceiling volume** → merchant-risk review (SR 11-7 lens).
   - **Adverse action** on any credit-adjacent decline → Reg B notice via the existing
     reason-code translation layer (Task #47).

4. **Saga discipline on the provisioning phase.** Steps are classified
   compensatable / pivot / retriable. The MiCamp MID step is the **pivot** (a boarded MID
   has no clean undo, only close-and-flag); irreversible side effects (owner invite, "you're
   live" comms) are ordered **last**, after the pivot, so a mid-run failure never sends a
   premature welcome. See the spec for the per-step table.

5. **"No human intervention" means the happy path.** At target volume we fully automate the
   clean majority (complete docs, clear KYB, under-ceiling underwriting). The minority with a
   real flag is *designed* to hit a human — that's the regulated boundary, not an automation
   failure. The win: humans touch only exceptions, and each exception arrives with an
   agent-prepared summary, so it takes minutes, not hours.

## Alternatives considered

- **Add Temporal or Inngest as the onboarding engine.** Rejected for now. We already have a
  durable, resumable, DB-persisted step orchestrator on BullMQ (ADR-0023) that survives a
  redeploy mid-run and DLQs on exhaustion. A second engine is migration cost, a second
  failure mode, and a second on-call surface for capability we already have. Revisit only if
  we hit BullMQ's real limits (long human-wait timers measured in days, complex
  child-workflow fan-out) — and even then, behind the same `OnboardingRun` abstraction so
  the swap is contained.
- **Let agents drive the workflow (agent-as-orchestrator).** Rejected. Non-deterministic
  control flow over money movement and regulated decisions is unauditable and uninsurable.
  Control flow stays deterministic; agents are called *by* the machine at named steps.
- **Keep it fully manual, hire ops.** Rejected. Doesn't reach 10–20/day economically, and
  human-only KYB adjudication is slower and *less* consistent than rules + a logged agent
  recommendation with a human gate.
- **One mega-agent that does everything.** Rejected. Wide tool scope = wide blast radius and
  un-evaluable behavior. Four narrow agents are individually testable, individually gated,
  and individually killable.

## Consequences

- **Easier:** one status surface for the whole journey; the operator UI already in
  `onboarding-data.ts` becomes the live view of `OnboardingRun`. New verticals inherit the
  whole pipeline. Exceptions arrive pre-triaged. Every decision is replayable from audit_log.
- **Harder / new work:** we must build the agent-governance harness (proposal schema, masked-
  PII prompting, eval gates per agent before it's trusted on the happy path), the four gate
  UIs, and the compensation handlers the current orchestrator stubs (`TODO(db)`). The
  `ProvisionRun.brand` enum (`medpay | tradepay | coachpay | ai_funding`) must add `vetpay`
  and reconcile the `ai_funding → medpay` migration (Task #38) — a real gap this work closes.
- **Eval-gated rollout:** each agent ships in *shadow* first (proposes, human still decides,
  we measure agreement), then is promoted to auto on the happy path only when its eval set
  clears bar. No agent is trusted unmeasured.

## Compliance / risk notes

- **The regulated decision is never made by an LLM.** Sanctions clearing, merchant approval,
  underwriting, and adverse action are deterministic-rules-plus-human gates. Agents produce
  evidence and recommendations that are logged, not verdicts that are executed.
- **PII-first throughout** ([[pii-first-design]]): EIN, beneficial-owner PII, bank details,
  and contact PII are vaulted + envelope-encrypted (ADR-0016), JIT-unmasked only at the
  regulated step that needs them (ADR-0017), and agents receive tokenized/masked values.
- **Immutable audit** (ADR-0011 outbox + the existing hash-chained timeline): every state
  transition, every agent proposal, every gate decision, and every human override is an
  append-only row. This is the BSA/AML + SOC 2 CC8.1 + Reg B defensibility record.
- **Idempotency** (ADR-0015) on every adapter call; tenant-scoping + RLS (Task #51) on every
  row. A failed run is distinguishable from a declined applicant (technical vs. business
  outcome) so we never issue an adverse-action notice for a webhook timeout.
