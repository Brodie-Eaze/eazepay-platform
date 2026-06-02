# Onboarding automation — the runbook (what to complete, in order)

> The sequenced path from spec → fully-automated onboarding at 10–20 merchants/day.
> Spec: [`onboarding-state-machine.md`](../architecture/onboarding-state-machine.md) ·
> Decision: [ADR-0027](../adr/0027-onboarding-activation-state-machine.md) ·
> Inputs you fill: [`onboarding-config-worksheet.md`](./onboarding-config-worksheet.md).
>
> Legend: ☐ not started · ◐ in progress · ☑ done · ⛔ blocked

---

## 0. Dependency map (read first)

You can build Phase 1 **today** — it needs no decisions. Everything after it is gated on the
worksheet. Don't start a phase whose inputs aren't filled; you'll build the wrong guards.

| Phase | Blocked until |
|---|---|
| **1 — Harness** | nothing (pure refactor) |
| **2 — Deterministic intake+KYB** | worksheet **A, B, C, E, G** filled |
| **3 — Agents in shadow** | worksheet **I** + Phase 2 live |
| **4 — Gate UIs + compensation** | worksheet **B, C, D, F** + Phase 2 live |
| **5 — Promote to auto** | per-agent eval bars met (Phase 3 data) + worksheet **D** legal sign-off |
| **Go-live** | worksheet **K** (human-only sign-offs) all ☑ |

---

## Phase 1 — Generalize the harness  `[no blockers — start here]`
*Join the two halves into one `OnboardingRun` on the existing BullMQ engine. No agents, no
new policy. Pure deterministic refactor.*

- ☐ Rename `ProvisionRun → OnboardingRun`; add the `OnboardingState` union (spec §8).
- ☐ Add `vetpay` to the brand enum; decide `ai_funding` (worksheet J).
- ☐ Extend `ProvisionStepName` from 4 → 8 saga steps (spec §4), in pivot-last order.
- ☐ Replace `runSteps()` with a `step(state)` reducer: load → (agent?) → guard → transition/park → persist → enqueue next.
- ☐ Add wait-state support (BullMQ delayed jobs) for `info_pending`/`docs_pending`/gates.
- ☐ Migration: `provisioning_runs` → `onboarding_runs` (+ `state`, `risk_tier`, `gate`, `sla`, `decline_reason`, `failure_reason`); backfill existing rows to `provisioning`/terminal.
- ☐ Point the Onboarding Command Centre UI at `OnboardingRun` as the live view.
- **DoD:** a merchant can be created and walked `requested → live` with **every gate set to manual** and **every agent step a deterministic stub**. One run, one status, end to end. Tests green; audit row per transition.

## Phase 2 — Deterministic intake + KYB  `[needs worksheet A,B,C,E,G]`
*Real checks, real guards, humans at the four gates. Still no agents.*

- ☐ Wire intake validation (`requiredFieldsPresent`, EIN format) → `info_pending`/`triaged`.
- ☐ Wire the 6 KYB adapters (IRS TIN, SoS, OFAC, PEP, FinCEN BOI, adverse media) into `kyb_running`.
- ☐ Encode GATE 1 trigger (any flag → `kyb_review`) + assignees from worksheet B.
- ☐ Encode the auto-approve ceilings + score bar (worksheet A) → GATE 2 routing.
- ☐ Encode SLA timers (worksheet E): reminder → ops page → auto-cancel.
- ☐ Build the required-doc checklist per vertical (worksheet G) driving `docs_pending`.
- ☐ Wire settlement + the 8 saga steps to real adapters (HighSale, MiCamp, pixel, RBAC).
- **DoD:** clean merchant auto-flows to `live`; a flagged merchant parks at the right gate; a human clears/declines and the run resumes/terminates correctly. Reg B notice fires on credit-adjacent declines (worksheet D), plain notice otherwise.

## Phase 3 — Agents in shadow  `[needs worksheet I + Phase 2 live]`
*Add the four agents; they propose, humans still decide, we measure agreement.*

- ☐ Build the governance harness: `AgentProposal` schema, masked-PII prompting (ADR-0016/0017), per-call audit log ([[agent-audit-log]]), kill switch.
- ☐ Ship `intake-triage`, `doc-intake`, `kyb-adjudicator`, `comms-drafter` (models per worksheet I) in **shadow**.
- ☐ Build each agent's **eval set** (golden cases) + the agreement metric (spec §6 table).
- ☐ Dashboard: per-agent agreement %, false-accept rate, PII-leak checks, cost/latency.
- **DoD:** 2+ weeks of shadow data per agent; eval sets exist and run in CI ([[eval-gate-engineer]]); no agent has touched a real decision yet.

## Phase 4 — Gate UIs + compensation  `[needs worksheet B,C,D,F + Phase 2 live]`
- ☐ KYB review screen: check results + `kyb-adjudicator` summary + clear/reject (logged actor).
- ☐ Risk review screen: score breakdown + approve/decline.
- ☐ Implement the saga **compensation handlers** the orchestrator stubs today (`TODO(db)`), per spec §4 (incl. the MiCamp MID close-and-flag pivot path).
- ☐ DLQ runbook: a `failed` run shows the failing step + compensation state + retry/escalate action.
- **DoD:** a human clears a gate in <2 min with the agent summary in front of them; a forced mid-saga failure compensates cleanly (or parks the pivot for ops) with no orphaned upstream state.

## Phase 5 — Promote to auto on the happy path  `[needs eval bars + worksheet D legal]`
- ☐ Per agent: when its eval clears bar, flip it from shadow → **auto on the clean path**. Flags still route to humans.
- ☐ Add the **human-touch-rate per vertical** metric — this is *the* automation KPI.
- ☐ Canary: auto-advance 10% of clean runs, watch a week, then ramp.
- **DoD:** the clean majority flows `requested → live` with zero human touch; the human-touch rate is measured, alarmed, and trending down; every regulated decision still has a human or deterministic rule behind it.

---

## Cross-cutting invariants (must hold at EVERY phase)
- ☐ **No LLM makes a regulated decision** — sanctions clear, merchant approve, adverse action are human/rules only.
- ☐ **PII-first** — classify before write, envelope-encrypt, JIT-unmask under audit, agents get masked values.
- ☐ **Immutable audit** — every transition/proposal/gate/override is an append-only row (ADR-0011).
- ☐ **Idempotency** on every adapter call (ADR-0015); **tenant scope + RLS** on every row.
- ☐ `failed` (technical) is never reported to an applicant as `declined` (business).

## Parallel human-only track (worksheet K — gates go-live regardless of code)
- ☐ BSA/AML program + designated officer · ☐ counsel sign-off on Reg B classification (worksheet D)
- ☐ MiCamp ISO agreement allows programmatic boarding at volume · ☐ external pen test
- ☐ E&O / cyber insurance bound · ☐ applicant-PII retention + RTBF policy

---

### The honest bottom line
Phase 1 is a safe refactor you can start now. Phases 2–5 are real but bounded. The thing that
will actually pace you is **not** the code — it's worksheet **D** (legal) and worksheet **K**
(BSA program, ISO agreement, insurance). Start those conversations in parallel with Phase 1 so
they're not the long pole at go-live.
