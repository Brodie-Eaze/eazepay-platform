# HighSale `highsale_data` v2 — credit + financial soft-pull contract

> Captured from the HighSale API docs. This is the credit/financial-data source that feeds the decision engine's FeatureVector and the `creditScore` passed to lenders (e.g. Covered Care `leadContactInfo.creditScore`).

**Endpoint:** `POST https://api.highsale.com/v2/highsale_data`
**Auth:** API key (sandbox creds in env — never in code).

## Request body

```json
{
  "first_name": "First",
  "last_name": "Last",
  "date_of_birth": "01-01-2001",
  "email": "test@email.com",
  "phone": "123-456-7890",
  "street_address_1": "123 Main St",
  "street_address_2": null,
  "city": "New York",
  "state": "NY",
  "zip_code": "12345",
  "verifiable_income": 50000,
  "rent_payment": 1500
}
```

## Response — the decision-relevant fields

**Meta / flags:** `created`, `transaction_id`, `is_frozen`, `is_no_hit`, `is_address_append`, `is_address_no_hit`, `is_insufficient_credit_data`

**Grades (0–N):** `score`, `credit_line_grade`, `revolving_lines_grade`, `oldest_account_grade`, `late_payments_grade`, `collections_grade`, `new_lines_grade`, `utilization_grade`, `recent_inquiries_grade`, `average_grade`

**HighSale model outputs:** `decline_rate`, `approval_rate`, `is_qualified` + `confidence_score` + `funding_estimate`, `is_qualified_bnpl` + `confidence_score_bnpl` + `funding_estimate_bnpl`, `is_qualified_consumer_loan` + `funding_estimate_consumer_loan`, `sale_confidence_score`, `dq_reasons[]`

**Income / affordability:** `verifiable_income` (input), `trended_income`, `trended_debt`, `total_monthly_obligation`

**Credit attributes:** `total_lines`, `total_revolving_lines`, `available_credit`, `average_credit_limit`, `total_credit_limit`, `oldest_credit_age`, `average_credit_age`, `total_inquiries`, `utilization`, `late_payments`, `collections`, `personal_remaining_inquiries`, `personal_loan_remaining_inquiries`, `business_remaining_inquiries`

**Derogatory / detailed (partial):** `num_satisfactory_trade_lines`, `num_trade_lines_opened_in_last_6_months`, `months_since_most_recent_delinquency`, `num_pr_bankruptcies_in_last_24_months`, `num_third_party_collections_with_balance`, `num_open_home_equity_loan_trades`, credit-union / revolving / repo / retail / student-loan / auth-user / unsecured-installment trade counts + balances + utilization, `num_of_charge_offs`, `num_of_repos`, `num_of_foreclosures`

## ⚠️ FAIR-LENDING — PROHIBITED-BASIS FIELDS (do NOT feed to the decision)

HighSale also returns **stated demographics**:
`estimated_income`, `number_of_children`, `marital_status`, `occupation_group`, `occupation`, `education`, `business_owner`, **`gender`**, `net_worth`, `estimated_current_home_value`, **`ethnicity`**, **`ethnic_group`**, `language`

**`gender`, `ethnicity`, `ethnic_group`, `marital_status` are prohibited bases under ECOA / Reg B (12 CFR 1002.6).** They MUST NOT enter the FeatureVector, the propensity model, the eligibility rules, or any decisioning path. The Feature Assembler must **explicitly drop them at ingest** (allow-list, not deny-list). They may be retained only in a separate, access-controlled store for mandated monitoring (and only where lawfully collected) — never read by the engine. The disparate-impact gate validates we are not _proxying_ them either.

## Integration seam → the engine

- `score` (FICO8-style) → `FeatureVector.creditScore` → Covered Care `leadContactInfo.creditScore`
- `trended_income` / `verifiable_income` − `total_monthly_obligation` → real affordability test (replaces the $6k/$2k stub)
- `utilization`, `credit_age`, `inquiries`, derogatory counts, grades → propensity features
- `approval_rate` / `is_qualified*` / `confidence_score*` → strong priors for the propensity model (HighSale already estimates approvability)
- `dq_reasons[]` → candidate decline reason codes (mapped to the AAN taxonomy)

Allow-list the credit + income attributes above; hard-exclude the demographic block.
