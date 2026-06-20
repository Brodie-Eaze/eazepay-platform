# Decision Engine — Enterprise Elevation Audit ($500M bar)

7-specialist parallel assessment of `feat/decision-engine` (read-only). Branch is built through P7 + 7 P0 council fixes, clean, HELD pre-merge. Goal: elevate to the bar required to plug into a $500M company.

## Scores by dimension

| Dimension                         | Score   | Verdict                                                                                                          |
| --------------------------------- | ------- | ---------------------------------------------------------------------------------------------------------------- |
| Credit decisioning + fair lending | 47      | Mechanism elite; the operating reality (AAN score disclosure, real income, live fair-lending monitoring) missing |
| Model risk governance (SR 11-7)   | 48      | Primitives 80th-percentile; operating controls 30th — the governed seam is dead code                             |
| Architecture / reversibility      | 82      | Genuinely strong ports/replay/durability; tenancy not reserved at the seam                                       |
| Performance / scale               | 62      | Algorithm enterprise-ready; I/O envelope built for 5 req/s, not 1,000+                                           |
| Reliability / observability       | 58      | Compliance record excellent; operational telemetry near-absent                                                   |
| Security / PII                    | 62      | PII-at-rest strong; **P0 IDOR on `/v1/decide`**                                                                  |
| Acquirer/regulator DD             | 62      | PASS-WITH-CONDITIONS — buy at a holdback, not a walk                                                             |
| **Blended**                       | **~60** | Elite core, not-yet-enterprise system                                                                            |

## Consensus P0s (found by multiple independent agents — highest confidence)

1. **IDOR / no tenancy on `POST /v1/decide`** (security F-001/F-002; architecture GAP-1/GAP-5). The handler runs and _durably persists_ a credit decision + encrypted §615(a) basis against any `applicationId` in the body with **no ownership check**, while the sibling `booking.controller.ts:95-109` does it right 30 lines away. `merchantId` is hardcoded `null`; the JWT carries no tenant claim; there are **no RLS policies** on any `decision_*` table. Cross-tenant read **and** forged-compliance-record write. ~15-line core fix; tenancy is the structural backstop.
2. **Live decision runs on placeholder income** (credit G2; DD P0-1). `ASSUMED_ANNUAL_INCOME_CENTS = $72k` is injected into every decision (`orchestration.service.ts:443`); the real income/feature-assembler path is not wired into `evaluate()`. Every §615(a) basis records fabricated income; affordability is never actually applied.
3. **AAN omits the FCRA §615(a)(1)/§1100F credit-score disclosure** (credit G1). CRS captures score + range + key factors (`credit-pull.crs.adapter.ts:335-351`) then they're dropped before the notice; the orchestration call passes no `bureau` opt (`orchestration.service.ts:194`). Systematic statutory gap on every score-driven decline. Data exists; just unwired.
4. **The governed model seam is dead code** (model-risk M-1). Hot path scores via a direct `scorePropensity(...)` (`decide.ts:169`); `ModelBackedPropensityScorer` + both registries are referenced only by their own specs. The documented inventory + activation ladder govern nothing the runtime calls.
5. **No metrics emission; SLOs reference metrics that don't exist** (reliability G1/G7). Decline-rate spike, disparate-impact trip, and DLQ backlog are all currently invisible in real time.
6. **No production fair-lending monitoring + no protected-class proxy** (credit G3/G4; model-risk M-6). The four-fifths gate is sound but runs only on a synthetic fixture that holds credit quality constant (can't detect scorecard disparate impact); no BISG; nothing runs it over real `decision_events`.
7. **Two live engines** (DD P1-1). Embed/portal traffic (`/api/embed/prequal`) still runs the un-audited legacy `lib/decision-engine.ts` on hardcoded inputs; the audited engine is reachable only via the unmerged `/v1/decide`.

## Elevation plan

### Wave 1 — code-only, unambiguous, no product/legal dependency

- F-001 ownership/IDOR check on `/v1/decide` + pass real `merchantId` (mirror `booking.controller.ts`).
- F-002 tenant claim in JWT + `SessionContext`; populate `merchant_id`; add Postgres RLS on `decision_records`/`decision_bases`/`decision_events`.
- F-003 principal-scope the idempotency replay.
- G1 thread CRS score/range/key-factors + bureau block into the AAN renderer.
- M-1 wire the model-registry seam into `decide()` (or formally decommission + correct the governance doc).
- Reliability: emit decision golden-signal metrics (the ones the SLOs already name); wire existing `alert:true` logs to pages; DLQ recovery worker; graceful-shutdown drain (replace `process.exit(0)`).
- Perf: catalog composite index (`lender_products (enabled, lender_id)`, `lenders (enabled, priority)`); cache TTL jitter + single-flight + stale-while-revalidate.
- P1-1 cut embed/portal over to `/v1/decide`, retire the legacy scorer + `decision.service.ts` stub.

### Wave 2 — bigger builds (ADR-first, some infra)

- Production fair-lending monitoring job over `decision_events` + BISG proxy pipeline + non-synthetic fairness fixture.
- Model-change release gate (fairness + shadow + replay in CI) + persisted activation record.
- Move non-response-critical writes off the synchronous transaction (transactional outbox) + PgBouncer (transaction mode) + partition `audit_outbox`/`decision_*`.
- Champion-challenger shadow runner on live traffic.
- Circuit breakers on all 13 lender adapters + per-lender bulkhead.
- All-in MAPR (32 CFR 232.4) computation + DMDC MLA verification.
- Reserve multi-tenant catalog scope in the snapshot fingerprint; version + harden the `/v1/decide` wire contract (RFC-7807, string cents).

### Needs YOUR decision (not pure code)

- The income source — declared vs CRS-derived vs bank-verified. A product + compliance call before W1 #2 can be "real."
- Lender API contract reconciliation + ≥2 signed partners — commercial/legal.
- Scorecard out-of-time validation — needs real outcome data.

Rails for all build work: worktree/branch only, ADR before load-bearing code, build → verify (tsc/eslint/prettier/vitest) → commit per fix, **nothing merged or pushed without Brodie's go**, PII-first, agent-governance on.
