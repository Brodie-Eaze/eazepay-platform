/**
 * Adverse Action Notice — structured form. Independent of the render
 * target (text, HTML, PDF) so the same content can produce all three.
 *
 * The structure mirrors the consumer-facing notice required by:
 *  - ECOA / Reg B §1002.9 — notice of action taken, principal reasons,
 *    ECOA non-discrimination notice, federal-agency contact.
 *  - FCRA §615(a) — when consumer report info contributed to the
 *    adverse action: bureau identity + contact, score disclosure (if
 *    available), notice of right to free disclosure within 60 days,
 *    notice of right to dispute accuracy.
 *
 * Specific reasons (not generic "credit policy") protect ECOA
 * defensibility — codes flow from the Reg B taxonomy in
 * @eazepay/service-admin and are mapped to consumer-readable strings
 * here at render time.
 */
export interface AdverseActionRecipient {
  legalName: string;
  email?: string | null;
  phone?: string | null;
  address?: {
    line1: string;
    line2?: string;
    city: string;
    state: string;
    zip: string;
  };
}

export interface AdverseActionApplication {
  id: string;
  /** Consumer-facing display amount, e.g. "$10,000.00". */
  amountDisplay: string;
  /** Term shown e.g. "36 months". */
  termDisplay: string;
  /** "Personal", "Auto", etc. */
  categoryDisplay: string;
  decisionDate: string; // YYYY-MM-DD
}

export interface AdverseActionLenderOfRecord {
  legalName: string;
  /** Mailing address printed in the notice. */
  addressLine1: string;
  addressLine2?: string;
  city: string;
  state: string;
  zip: string;
  /** "EazePay (servicer for {legalName})" or similar. */
  servicerLine?: string;
}

export interface BureauContributor {
  /** "Experian", "Equifax", "TransUnion". */
  name: string;
  addressLine1: string;
  city: string;
  state: string;
  zip: string;
  phone: string;
  /** Score the bureau supplied (0-999), if available. */
  score?: number;
  /** Score range used for that bureau (e.g. "300-850"). */
  scoreRangeDisplay?: string;
  /** Up to 4 key factors (FCRA §609(f)) the bureau identified — not the
   *  Reg B reasons for the decision but the score-impacting factors. */
  keyFactors?: string[];
  /**
   * FCRA §615(a)(1)/§1100F: a numerical credit score was USED in taking the
   * adverse action. When true, the renderer MUST emit the credit-score
   * disclosure sub-block (score + range + key factors) and the builder
   * validates that `score` and `scoreRangeDisplay` are present — a notice that
   * asserts a score was used but omits it is a statutory defect (ADR-0035).
   * When false/undefined, the bureau block may still name the CRA but no score
   * is disclosed (none drove the decision; inventing one is itself a defect).
   */
  scoreWasUsed?: boolean;
}

/**
 * The §615(a)(1) credit-score disclosure as the orchestration layer holds it at
 * decline time — the bureau identity (a stable code, not free text), the
 * numeric score the decision used, the score model's range, and the ≤4
 * impact-ordered key factors (FCRA §609(f)). The CRA contact details are NOT
 * carried here: they are resolved from a vetted per-bureau registry in
 * `bureau-contributor.ts` so a consumer can never receive a blank or fabricated
 * CRA address (ADR-0035).
 *
 * `scoreWasUsed` is the load-bearing flag: when a numerical score drove the
 * decision it is true, and the score/range MUST be present. When the decision
 * ran on a thin file / fallback path no score is disclosed.
 */
export interface AanBureauDisclosure {
  /** Stable bureau identifier — e.g. 'crs', 'experian', 'equifax',
   *  'transunion'. Maps to the CRA registry for identity + contact. */
  bureauKey: string;
  /** FCRA §615(a)(1): a numerical credit score was used in the decision. */
  scoreWasUsed: boolean;
  /** The score the decision used. Required when `scoreWasUsed` is true. */
  score?: number | null;
  /** Low/high of the score model's range (FICO = 300/850). Required when
   *  `scoreWasUsed` is true. */
  scoreRangeLow?: number | null;
  scoreRangeHigh?: number | null;
  /** ≤4 impact-ordered key factors (FCRA §609(f)). */
  keyFactors?: string[];
}

export interface AdverseActionNoticeContent {
  recipient: AdverseActionRecipient;
  application: AdverseActionApplication;
  lenderOfRecord: AdverseActionLenderOfRecord;
  /** Specific Reg B reasons (consumer-readable lines). */
  reasons: string[];
  /** Pre-stamped reason codes for audit; not rendered in the body. */
  reasonCodes: string[];
  /** Populated when a consumer report contributed. */
  bureau?: BureauContributor;
  /** Static taxonomy version that produced this notice. */
  policyVersion: string;
  /** ISO datetime; rendered as the notice date. */
  generatedAt: string;
}
