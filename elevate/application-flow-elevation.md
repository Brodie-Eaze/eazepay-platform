## ELEVATE: Application Flow

### 1. Score NOW

| Dimension | Score | Rationale |
|---|---|---|
| Correctness | 18 | No real credit pull, silent data loss, attribution poisoning, false FCRA disclosures — the flow is structurally wrong |
| Robustness | 22 | P0-3 catch swallows errors silently, no idempotency, no CSRF, server bypasses all client validation |
| Speed | 55 | 3.2s fake engine delay is fine; actual network path is minimal since no real bureau call happens |
| Clarity | 35 | Maria's journey reveals the core problem: patient borrower copy vs partner onboarding, zero help affordances, jargon fields |
| Delight | 42 | Visual design is genuinely strong — teal/slate/violet systems, 3D cards, chip floats land well |
| Elite bar | 14 | Stripe, Plaid, and Square would not ship fabricated credit tiers, fake FCRA consent, or cleartext bank credentials |
| **OVERALL** | **28** | Strong aesthetic shell, broken compliance and reliability core |

---

### 2. Ranked Recommendations

---

**REC-1: Replace the hash-based tier engine with a real soft-pull integration**

The Leap: From a charCode hash that fabricates FCRA consent into an actual CRS Credit API call that delivers a real FICO/Vantage score and triggers genuine bureau permissible purpose.

Current State: `score = (email + firstName + lastName).charCodeAt sum % 4`. The UI labels this "Soft credit pull · FCRA permissible purpose." No pull occurs. Consent records are invalid. Every downstream offer is fictional.

Impact: This is the single largest legal exposure in the codebase. It converts a FCRA violation and materially false disclosure into a compliant soft-pull prequal. Every other recommendation is cosmetic until this is fixed.

Effort: High (bureau integration, consent record schema, error handling, test harness)

Files: `apps/portal/src/app/apply/medpay/page.tsx` `startEngine()`, equivalent in `tradepay/page.tsx` and `coachpay/page.tsx`, `lib/consumer-consent.ts`, new `lib/credit-bureau.ts`, server-side `/api/prequal/soft-pull` route

---

**REC-2: Encrypt bank credentials in-flight and at-rest before any other financial profile work**

The Leap: From cleartext routing/account in a JSON POST body (comment says "never store in plaintext beyond MVP" — MVP is now in production) to field-level encryption using a KMS-wrapped key before the value leaves the browser, with the server storing only the ciphertext.

Current State: `StepFinancialProfile` collects ABA routing + account number as plaintext strings. `OnboardingWizard.submit()` serializes full state to JSON. If the backend ORM saves the raw object, full bank credentials are in the database unencrypted. `credentials: 'include'` does not encrypt payload.

Impact: PCI DSS scope reduction, Reg E exposure eliminated, removes the most damaging data breach surface. Square and Stripe never let raw account numbers touch their application servers.

Effort: Medium (browser-side encryption with a server-vended public key, KMS-backed decryption at payout time only)

Files: `apps/portal/src/app/welcome/onboarding/step-financial-profile.tsx`, `OnboardingWizard.submit()`, new `/api/onboarding/encrypt-bank` route, backend handler

---

**REC-3: Fix the silent swallow — submit error must never route to `/welcome/submitted` on catch**

The Leap: From ghost applications (network error → user sees "you're in" → ops has no record) to an explicit error state with retry, a confirmation token, and server-side idempotency.

Current State:
```
} catch {
  router.push('/welcome/submitted');
}
```
A dropped connection mid-POST tells the partner their onboarding is complete. It is not. No data was saved.

Impact: Every ops follow-up gap, every missing partner record, every compliance audit hole originates here. This is the highest-leverage correctness fix that takes under an hour.

Effort: Low (show error state, add retry button, add idempotency key on the POST)

Files: `OnboardingWizard.submit()` in `apps/portal/src/app/welcome/onboarding/index.tsx`

---

**REC-4: Validate and sanitize `?ref` server-side before any attribution write**

The Leap: From an open attribution-poisoning vector (any string including SQL injection goes straight to `saveSubmittedApp()` and `submitApplicationToApi()`) to a server-side partner ID lookup that rejects unknown refs before the application record is written.

Current State: `const ref = params.get('ref') ?? ''` — used directly as `partnerId` in all three apply pages. No format check, no existence check, no auth check.

Impact: Stops attribution fraud, removes SQL injection surface, ensures UNATTRIBUTED_PARTNER_ID sentinel is the only fallback rather than attacker-controlled strings.

Effort: Low (regex guard on ref format + server-side partner existence check before write)

Files: All three apply pages `startEngine()`, `submitApplicationToApi()` in `lib/submitted-applications.ts`, server-side partner lookup

---

**REC-5: Disambiguate the entry point — provider vs patient — before any consent step**

The Leap: From Maria landing on a patient borrower flow when she is a dental practice enrolling as a partner, to a single-question disambiguator ("Are you a patient looking to finance care, or a provider wanting to offer financing?") that routes her correctly before she ever sees a consent checkbox.

Current State: `/apply/medpay` is written entirely for patient borrowers. A provider following a sales rep referral reads "Patient financing for the care you deserve," hits a personal soft-pull consent, finds no help affordance, and abandons. The partner onboarding path (`/welcome`) is unreachable from this page.

Impact: Converts Maria's category of abandonment — misidentified user — into a completed onboarding. This is the highest-leverage UX fix.

Effort: Low (add a two-card "Who are you?" gate before the disclaimer step, route `/welcome/signup` on the provider path)

Files: `LandingStep` in all three apply pages, add `WhoAreYouGate` component

---

**REC-6: Add server-side validation mirror for all client-side checks**

The Leap: From ownership sum, EIN format, and beneficial owner count being UI-only to a validation layer on `/api/onboarding/submit` that rejects invalid payloads with structured errors before they reach the database.

Current State: P1-1 (ownership sum server-bypass), P1-2 (EIN no server validation), P2-4 (zero owners allowed). All validation lives in `onboarding-validation.ts` which is only called client-side.

Impact: FinCEN BOI non-compliance fixed, fraudulent EINs blocked, schema integrity guaranteed regardless of client.

Effort: Medium (extract validation into a shared schema — Zod is already likely in the stack — run it on both sides)

Files: `lib/onboarding-validation.ts`, `/api/onboarding/submit` handler, `step-business-details.tsx`

---

**REC-7: Replace fabricated approval percentages and fake offer expiry with real signals or remove them**

The Leap: From `likelihoodFor = (idx) => Math.max(40, 80 - idx * 10)` (display-order math) and a countdown timer that does nothing at zero to either real lender-reported approval likelihood data or honest removal of both.

Current State: Secondary lender cards show 80%, 70%, 60%, 40% based purely on list position. The 15-minute countdown creates false urgency and never expires anything. Both are UDAAP patterns (unfair/deceptive) under Reg Z/FTC standards.

Impact: Removes two UDAAP findings, restores consumer trust in offer accuracy, prevents enforcement exposure.

Effort: Low (remove the countdown or wire it to a re-fetch; replace `likelihoodFor` with lender-supplied data or remove the field)

Files: `OffersStep` in all three apply pages

---

**REC-8: Wire real document links and add inline help to the consent and review steps**

The Leap: From checkboxes referencing "Privacy Policy," "E-Sign Disclosure," "TILA + Reg Z disclosures attached" (no attachment, no links) to every referenced document being a live hyperlink, with a slide-out panel explaining each field in plain English.

Current State: The Review step says "TILA + Reg Z disclosures attached" with no attachment. The Disclaimer step says "read the Privacy Policy and E-Sign Disclosure" with no hyperlinks. Maria cannot sign what she cannot read.

Impact: Removes Maria's third hard-abandon moment. Required for TILA compliance. Stripe's onboarding never ships a consent checkbox without a live document link.

Effort: Low (add `<a href="/legal/privacy">` etc., add tooltip components to jargon fields)

Files: `StepReview` agreements block, `DisclaimerStep` consent toggle label, new `Tooltip` component

---

**REC-9: Add save-and-resume with email handoff on the partner onboarding wizard**

The Leap: From state that lives entirely in React memory (lost on refresh, lost on tab close, lost when Maria steps away to ask her office manager) to a server-persisted draft with an email link that resumes the exact step.

Current State: `OnboardingWizard` holds all state in `useState`. The welcome wizard copy mentions "we'll email a resume link" — but no such mechanism is implemented. The apply pages have no save affordance at all.

Impact: Converts the "I'll come back to this" abandonment pattern into a completed submission. Stripe's onboarding emails a magic link within 30 seconds of the first field interaction.

Effort: Medium (draft endpoint, email trigger on step advance, resume token in URL)

Files: `OnboardingWizard`, new `/api/onboarding/draft` route, email template

---

**REC-10: Add amortization-correct monthly payment math to the offer cards**

The Leap: From `monthly = effectiveAmount / 100 / term` (principal-only division, ignores APR entirely) to standard amortization formula already implemented correctly in the landing page calculator.

Current State: The offer card shows `$250/mo · 48 mo` on a $12,000 loan while simultaneously displaying `APR 6.9% – 8.9%`. These numbers do not reconcile. The landing calculator already has the correct formula. It is not used in the offer step.

Impact: Removes consumer confusion and potential TILA "inaccurate payment disclosure" exposure. The fix is a one-line formula copy from the calculator component.

Effort: Trivially low (copy the amortization formula already written in `MedPayCalculator` into `OffersStep`)

Files: `OffersStep` in all three apply pages

---

### 3. The One Thing

**Fix the catch block in `OnboardingWizard.submit()`.**

Everything else in this codebase has a remediation path that takes days or weeks. This one takes 45 minutes. A single-line `router.push('/welcome/submitted')` in a bare `catch {}` is currently creating ghost applications — partners who believe they are enrolled but are not in any database. Every sales conversation that ends with "just go fill out the form" and a network hiccup produces a partner who will never follow up because they think they are done.

The bureau integration (REC-1) is the highest legal priority. The entry-point disambiguation (REC-5) is the highest conversion priority. But the catch block is the one thing that, if shipped today, stops the silent data-loss bleeding that makes every other metric untrustworthy.
