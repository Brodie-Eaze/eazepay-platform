# Onboarding automation — configuration worksheet (FILL THIS OUT)

> **What this is.** The policy inputs the onboarding state machine needs that *no engineer
> and no agent can decide for you* — risk ceilings, who clears what, SLA timers, which
> declines are legally "credit" decisions. Fill in the blanks, hand it back, and I codify it
> into `vertical_configs` + the deterministic guards in
> [`onboarding-state-machine.md`](../architecture/onboarding-state-machine.md).
>
> **How to fill it.** Every field has a **(recommend: …)** default so you can react, not
> stare at a blank page. Cross out the default and write yours, or write **"accept"** to take
> the default. Anything marked **⚖️ needs compliance/legal** should be confirmed by a real
> person before it ships — flagged so you don't accidentally self-certify a regulated call.
>
> Date filled: ____________   ·   Filled by: ____________

---

## Section A — Per-vertical risk & auto-approve policy
*Drives GATE 2 (underwriting). Above any ceiling, or below the score bar, the run parks to
`risk_review` for a human instead of auto-approving.*

Fill one block per vertical. (Ceilings are annual card volume unless noted.)

### MedPay (medical / dental)
- Auto-approve **annual volume** ceiling: $____________  **(recommend: $2,000,000)**
- Auto-approve **per-transaction ticket** ceiling: $____________  **(recommend: $25,000)**
- Min internal **risk score** to auto-approve (0–100): ______  **(recommend: 70)**
- MCC codes that **always force EDD**: ____________  **(recommend: none for standard dental/med)**
- Business types to **auto-decline**: ____________  **(recommend: none — refer instead)**

### TradePay (home services / trades)
- Auto-approve **annual volume** ceiling: $____________  **(recommend: $1,500,000)**
- Auto-approve **per-transaction ticket** ceiling: $____________  **(recommend: $40,000)**
- Min internal **risk score** to auto-approve: ______  **(recommend: 72)**
- MCC codes that **always force EDD**: ____________  **(recommend: roofing/solar high-ticket → EDD)**
- Business types to **auto-decline**: ____________

### CoachPay (coaching / education)
- Auto-approve **annual volume** ceiling: $____________  **(recommend: $750,000)**
- Auto-approve **per-transaction ticket** ceiling: $____________  **(recommend: $10,000)**
- Min internal **risk score** to auto-approve: ______  **(recommend: 75 — higher; refund-risk vertical)**
- MCC codes that **always force EDD**: ____________  **(recommend: "get rich"/trading coaching → EDD)**
- Business types to **auto-decline**: ____________  **(recommend: anything implying guaranteed returns)**

### VetPay (veterinary)
- Auto-approve **annual volume** ceiling: $____________  **(recommend: $1,500,000)**
- Auto-approve **per-transaction ticket** ceiling: $____________  **(recommend: $20,000)**
- Min internal **risk score** to auto-approve: ______  **(recommend: 70)**
- MCC codes that **always force EDD**: ____________
- Business types to **auto-decline**: ____________

> Global rule (recommend: **accept**): any estimated volume **> 1.5×** the ceiling, or any
> MiCamp processor **decline/refer**, *always* parks to `risk_review` regardless of score.

---

## Section B — KYB / sanctions gate (GATE 1) ⚖️ needs compliance
*Who clears a flag, and what may never auto-clear.*

- **BSA/AML officer** (clears OFAC + PEP hits) — name / email: ____________________
- **Backup** when they're out: ____________________
- **Compliance reviewer** for FinCEN BOI / IRS TIN / Secretary-of-State failures: ____________________
- OFAC potential-match → may an agent/rule **auto-clear** obvious false positives?
  ☐ Yes  ☐ No  **(recommend: No — every OFAC/PEP hit is human-cleared, logged)**
- Adverse-media severity that forces review: ____________  **(recommend: any criminal/financial-crime hit)**
- Max time a `kyb_review` may sit before it pages ops: ______  **(recommend: 4 business hours)**

---

## Section C — Underwriting gate (GATE 2)
- **Risk approver** for `risk_review` — name / email: ____________________
- **Backup approver:** ____________________
- MiCamp processor decline → always human review? ☐ Yes ☐ No  **(recommend: Yes)**
- Max time a `risk_review` may sit before it pages ops: ______  **(recommend: 1 business day)**

---

## Section D — Adverse action / Reg B classification (GATE 4) ⚖️ needs legal
*Which decline reasons are a **credit** decision (→ formal Reg B adverse-action notice via the
Task #47 reason-code layer) vs. a plain **merchant-risk** decline (→ courteous decline email).
Get this signed off by counsel — misclassifying is a fair-lending exposure.*

| Decline reason | Credit-adjacent? (Reg B) | Merchant-risk? (plain) |
|---|---|---|
| Consumer-financing prequal logic declined the merchant's program | ☐ | ☐ |
| Merchant failed KYB / identity | ☐ | ☐ |
| Sanctions / OFAC / PEP | ☐ | ☐ |
| Processor (MiCamp) declined the MID | ☐ | ☐ |
| Volume / ticket outside risk appetite | ☐ | ☐ |
| Prohibited business type | ☐ | ☐ |
| Other: __________________ | ☐ | ☐ |

- Counsel who signed off on this table: ____________________  Date: __________

---

## Section E — SLA timers
*Applicant-blocked waits escalate then abandon; human-gate waits page ops.*

| Wait state | Reminder to applicant | Page ops | Auto-cancel |
|---|---|---|---|
| `info_pending` | after ______ **(rec: 24h)** | after ______ **(rec: 3d)** | after ______ **(rec: 7d)** |
| `docs_pending` | after ______ **(rec: 24h)** | after ______ **(rec: 3d)** | after ______ **(rec: 10d)** |
| `kyb_review` | n/a | after ______ **(rec: 4 bus.hrs)** | n/a (never auto) |
| `risk_review` | n/a | after ______ **(rec: 1 bus.day)** | n/a (never auto) |

---

## Section F — Settlement verification (saga step 3)
- Method: ☐ Plaid instant  ☐ micro-deposit  ☐ both (Plaid, fall back to micro-deposit)
  **(recommend: both)**
- Who reviews a settlement-account ownership mismatch: ____________________

---

## Section G — Required documents per vertical
*Drives `docs_pending`. The `doc-intake` agent classifies + extracts; it never marks a
regulated doc "sufficient" on its own.*

Tick what's **required** (R) vs **conditional** (C, e.g. only over a volume threshold):

| Document | MedPay | TradePay | CoachPay | VetPay |
|---|---|---|---|---|
| EIN / IRS letter (CP-575) | ☐R ☐C | ☐R ☐C | ☐R ☐C | ☐R ☐C |
| Beneficial-owner ID (≥25%) | ☐R ☐C | ☐R ☐C | ☐R ☐C | ☐R ☐C |
| Voided check / bank letter | ☐R ☐C | ☐R ☐C | ☐R ☐C | ☐R ☐C |
| Professional license | ☐R ☐C | ☐R ☐C | ☐R ☐C | ☐R ☐C |
| Processing statements (3 mo) | ☐R ☐C | ☐R ☐C | ☐R ☐C | ☐R ☐C |
| Other: ______________ | ☐R ☐C | ☐R ☐C | ☐R ☐C | ☐R ☐C |

---

## Section H — Comms
- Channels enabled: ☐ email  ☐ SMS  ☐ push   **(recommend: email always; SMS for reminders)**
- Sender "from" identity per brand (e.g. `hello@medpay.…`): _______________________________
- Who approves the comms template set before it goes live: ____________________
- Tone: ☐ warm/concierge  ☐ neutral/transactional  **(recommend: warm/concierge)**

---

## Section I — Agent model tiering
*Higher-stakes judgment → stronger model. Defaults below; override if you want.*

| Agent | Model | Default |
|---|---|---|
| `kyb-adjudicator` (highest stakes) | ____________ | **claude-opus-4-8** |
| `doc-intake` (extraction) | ____________ | **claude-sonnet-4-6** |
| `intake-triage` | ____________ | **claude-sonnet-4-6** |
| `comms-drafter` (cheapest) | ____________ | **claude-haiku-4-5** |

---

## Section J — Brand reconciliation
- Confirm add `vetpay` to the brand enum: ☐ yes
- `ai_funding → medpay` migration (Task #38): keep as separate brand ☐ / fold into medpay ☐
  — target date: __________

---

## Section K — Human-only sign-offs (cannot be automated — track these in parallel)
*These gate go-live no matter how good the code is.*

| Item | Owner | Status | Target |
|---|---|---|---|
| BSA/AML program documented + officer designated | ____ | ☐ | ____ |
| Counsel sign-off on Section D (Reg B classification) | ____ | ☐ | ____ |
| MiCamp ISO agreement permits programmatic MID boarding at volume | ____ | ☐ | ____ |
| External pen test of the onboarding surface scheduled | ____ | ☐ | ____ |
| E&O / cyber insurance bound | ____ | ☐ | ____ |
| Privacy: applicant-PII retention + RTBF policy written | ____ | ☐ | ____ |

---

### When you hand this back
I turn Sections A–J into: `vertical_configs` rows (A, F, G), guard constants (A, C, E),
the gate routing + assignees (B, C), the Reg B classification map (D), comms config (H), and
the agent registry (I). Section K stays your punch-list — I can't manufacture those, and I'll
tell you the truth about which ones block go-live.
