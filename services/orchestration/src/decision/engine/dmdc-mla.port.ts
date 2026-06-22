import { Injectable, Logger } from '@nestjs/common';

/**
 * DMDC MLA Active-Duty Status verification port — STUB ONLY (no live creds).
 *
 * The Department of Defense's authoritative source of MLA coverage is the
 * DMDC MLA Active-Duty Status database (Covered Borrower Identification,
 * mla.dmdc.osd.mil). 10 U.S.C. §987 / 32 CFR 232 define an MLA-covered borrower
 * as an active-duty servicemember or a covered dependent; the DMDC service is
 * the safe-harbor source for that determination (32 CFR 232.5(b)).
 *
 * The bureau `mlaCovered` flag (CrsSoftPull) is a heuristic, NOT the
 * authoritative source. This port is the seam through which an authoritative
 * DMDC determination overrides the bureau flag when a real adapter is bound.
 *
 * When wired, a real adapter will:
 *   POST https://mla.dmdc.osd.mil/mla/...   (Covered Borrower request)
 *   Returns: an authoritative covered / not-covered determination + record id.
 *   Permissible use: MLA covered-borrower identification for credit origination.
 *
 * Until wired, the StubDmdcMlaAdapter returns 'not_configured' and the
 * orchestrator falls back to the bureau flag (default false). MLA-covered
 * lenders stay OFF by default; no civilian is over-blocked by the 36% cap.
 */

export const DMDC_MLA_PORT = Symbol.for('eazepay.decision.dmdcMlaPort');

/**
 * De-identified input for a DMDC coverage check. Mirrors the CreditPullInput
 * PII-free contract: the consumer PII the DMDC lookup needs (SSN, DOB, name) is
 * resolved behind the vault boundary inside a real adapter via this opaque
 * `subjectRef` — raw identifiers NEVER transit this contract (ADR-0016/0017).
 */
export interface DmdcMlaInput {
  applicationId: string;
  userId: string;
  /** Opaque vault reference; a real adapter resolves the decrypted subject. */
  subjectRef: string;
}

/**
 * Throw-free outcome the orchestrator consumes. Mirrors the CrsSoftPullAttempt
 * "clean discriminant, never a crash" discipline:
 *   - 'covered'        → authoritative DMDC determination: MLA-covered. Overrides
 *                        the bureau flag.
 *   - 'not_covered'    → authoritative DMDC determination: NOT covered. Overrides
 *                        the bureau flag.
 *   - 'not_configured' → no DMDC creds / subject provider → fall back to the
 *                        bureau flag. The stub's only outcome today.
 *   - 'error'          → network/timeout/non-2xx/parse → fall back to the bureau
 *                        flag. Only a de-identified code rides here; never PII.
 */
export type DmdcMlaResult =
  | { status: 'covered'; recordRef?: string }
  | { status: 'not_covered'; recordRef?: string }
  | { status: 'not_configured'; reason: string }
  | { status: 'error'; code: string };

export interface DmdcMlaPort {
  /**
   * THROW-FREE: returns a discriminated result, never throws. A real adapter
   * catches all failures and maps them to 'error' so the orchestrator can fall
   * back to the bureau flag instead of aborting the application.
   */
  verify(input: DmdcMlaInput, opts: { signal: AbortSignal }): Promise<DmdcMlaResult>;
}

/**
 * Stub DMDC adapter. No live DMDC credentials exist in this environment, so it
 * performs NO network call and always reports 'not_configured' — the expected
 * steady state until DMDC access is provisioned. Nothing is logged at warn/error
 * (graceful fallback, not a failure). Binding a real adapter to DMDC_MLA_PORT
 * is the only change needed to make coverage authoritative; no call site changes.
 */
@Injectable()
export class StubDmdcMlaAdapter implements DmdcMlaPort {
  private readonly logger = new Logger(StubDmdcMlaAdapter.name);

  async verify(_input: DmdcMlaInput, _opts: { signal: AbortSignal }): Promise<DmdcMlaResult> {
    // No DMDC credentials are bound. This is the expected state, not an error:
    // the orchestrator falls back to the bureau mlaCovered flag (default false).
    return { status: 'not_configured', reason: 'dmdc_credentials_absent' };
  }
}
