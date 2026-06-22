import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import type {
  CreditDataProvider,
  CreditPullInput,
  CreditPullPort,
  CreditPullResult,
  PermissiblePurpose,
} from './credit-pull.port.js';

/**
 * CRS Credit (StitchCredit) soft-pull adapter — concrete CreditPullPort.
 *
 * Contract: `POST {CRS_BASE_URL}/v2/softpull`, authenticated with the CRS
 * API key, returns `{ fico, vantage, dti, openTradelines, mlaCovered }`.
 * FCRA §604(a)(3)(A) permissible purpose = pre-qualification. The soft pull
 * is a SOFT inquiry: it does NOT appear on the consumer report, does NOT
 * affect the score, and the adapter triggers NO consumer notification
 * (soft-pull-permissible-purpose: SOFT pull mechanics).
 *
 * ───────────────────────────────────────────────────────────────────────
 * PII BOUNDARY (read before extending — this is the load-bearing seam).
 *
 * `/v2/softpull` REQUIRES per-consumer PII to identify the subject of the
 * pull (SSN, DOB, legal name, address). The CreditPullInput contract the
 * engine passes carries ONLY an opaque `subjectRef` into the PII vault
 * (ADR-0016/0017) — raw identifiers never transit the port boundary.
 *
 * This adapter therefore takes a `CreditPullSubjectProvider`: a narrow async
 * port the orchestration/PII engineer wires to the vault. The provider is
 * the ONLY place a just-in-time unmask happens, under the existing vault
 * tenancy + access-audit controls — NEVER inside this adapter. Until it is
 * wired, the pull is unavailable and the adapter reports 'not_configured'
 * so the orchestrator falls back to the riskScore-derived path (mirrors the
 * CoveredCareLeadProvider seam in services/lender).
 *
 * LOGGING: we never log the request body, the resolved subject, or any
 * field of the decrypted consumer — only de-identified identifiers
 * (applicationId, snapshotId, provider, latencyMs, error codes, HTTP
 * status). The CRS payload (SSN/DOB/name) is never written to a log line.
 *
 * FAIR LENDING: the normalised result carries ONLY FICO / Vantage / DTI /
 * open tradelines / MLA coverage. It NEVER carries a prohibited-basis field
 * (race, sex, age, marital status). Do not add one (ADR-0029).
 * ───────────────────────────────────────────────────────────────────────
 */

/** CRS `/v2/softpull` response envelope — the subset we consume. */
interface CrsSoftPullResponse {
  fico?: number | null;
  vantage?: number | null;
  dti?: number | null;
  openTradelines?: number | null;
  mlaCovered?: boolean | null;
  /** CRS opaque request id, if the provider echoes one (de-identified). */
  requestId?: string | null;
  /** Up to four §615(a) key factors, ordered by impact, if supplied. */
  keyFactors?: string[] | null;
}

/**
 * The decrypted consumer identity required to perform the pull, resolved
 * from the PII vault by the orchestration/PII layer. Supplied to the adapter
 * so the decrypt stays inside the vault's tenancy + audit boundary, never in
 * the adapter. Mirrors CoveredCareLead in services/lender.
 *
 * Identity-only: the fields here are exactly what CRS needs to identify the
 * subject of the soft inquiry — never a prohibited-basis attribute.
 */
export interface CreditPullSubject {
  firstName: string;
  lastName: string;
  /** ISO 8601 date (YYYY-MM-DD). */
  dateOfBirth: string;
  ssn: string;
  addressLine1: string;
  city: string;
  /** 2-letter US state (uppercase). */
  state: string;
  zip: string;
}

export interface CreditPullSubjectProvider {
  /** Resolve the decrypted subject for a pull, or null if unavailable.
   *  Implemented by the orchestration/PII layer against the vault. */
  resolveSubject(input: CreditPullInput): Promise<CreditPullSubject | null>;
}

export const CREDIT_PULL_SUBJECT_PROVIDER = Symbol('CREDIT_PULL_SUBJECT_PROVIDER');

/**
 * The normalised, engine-facing projection of a CRS soft pull, plus the
 * FCRA permissible-purpose audit field. This is what the orchestrator reads
 * to build the CanonicalPrequal and derive the engine tier. It ALSO carries
 * the FCRA §615(a)(1) disclosure inputs (score, model range, ≤4 key factors,
 * bureau identity) so a score-driven decline can thread the statutory
 * credit-score disclosure into the adverse-action notice without an unmask
 * (ADR-0035 "Preferred" path / ADR-0045).
 *
 * NOTE the layering: `fico` is the engine-facing alias of `score` — the tier
 * derivation reads `pull.fico`. The §615(a) fields below are the consumer-
 * facing DISCLOSURE inputs; they are distinct from both the engine signals
 * and the Reg B principal-reason codes (ADR-0030). PII-first: these ride only
 * the in-process notice path; they are never logged or persisted to the
 * queryable spine (ADR-0035).
 */
export interface CrsSoftPull {
  fico: number | null;
  vantage: number | null;
  dti: number | null;
  openTradelines: number | null;
  mlaCovered: boolean;
  /** FCRA §604 permissible purpose this pull was performed under. Recorded
   *  for replay + governance; the soft pull triggers NO consumer notice. */
  permissiblePurpose: PermissiblePurpose;
  /** De-identified CRS/internal snapshot id for audit correlation. */
  snapshotId: string;

  // ── FCRA §615(a)(1)/§1100F disclosure inputs (ADR-0045) ──────────────────
  /** Stable bureau/aggregator identity of record for the score ('crs'). */
  bureauName: string | null;
  /** The numerical score the decision used (same value as `fico` for FICO). */
  score: number | null;
  /** e.g. 'fico'; null on a thin file. */
  scoreModel: string | null;
  /** Low/high of the score model's range (FICO = 300/850); null on thin file. */
  scoreRangeLow: number | null;
  scoreRangeHigh: number | null;
  /** ≤4 impact-ordered key factors (FCRA §609(f)); the adapter caps at 4. */
  keyFactors: string[];
}

/**
 * Throw-free outcome the orchestrator consumes. Mirrors the Covered Care
 * "clean per-lender error, never a crash" discipline:
 *   - 'ok'             → real pull; use the bureau signals.
 *   - 'not_configured' → env/provider/subject absent → fall back to riskScore.
 *   - 'error'          → network/timeout/non-2xx/parse → fall back to riskScore.
 * Only de-identified codes ride on 'error'; never PII, never a raw payload.
 */
export type CrsSoftPullAttempt =
  | { status: 'ok'; pull: CrsSoftPull }
  | { status: 'not_configured'; reason: string }
  | { status: 'error'; code: string };

@Injectable()
export class CrsCreditPullAdapter implements CreditPullPort {
  private readonly logger = new Logger(CrsCreditPullAdapter.name);
  readonly provider: CreditDataProvider = 'crs';

  /** Optional so the adapter is DI-constructable before the PII layer is
   *  wired; attemptPull() reports 'not_configured' if the subject provider
   *  is absent. */
  constructor(
    @Optional()
    @Inject(CREDIT_PULL_SUBJECT_PROVIDER)
    private readonly subjectProvider?: CreditPullSubjectProvider,
  ) {}

  /**
   * THROW-FREE entry point the orchestrator calls. Wraps the fail-closed
   * `pull()` contract so the evaluate() flow gets a clean fallback signal
   * instead of an exception — exactly the Covered Care fallback pattern.
   * Returns a 'not_configured' / 'error' discriminant rather than throwing
   * so the orchestrator can fall back to the existing riskScore path
   * byte-identically.
   */
  async attemptPull(
    input: CreditPullInput,
    opts: { signal: AbortSignal },
  ): Promise<CrsSoftPullAttempt> {
    const baseUrl = process.env.CRS_BASE_URL;
    const apiKey = process.env.CRS_API_KEY;
    if (!baseUrl || !apiKey) {
      // Soft-pull is optional; absence is graceful fallback, not an error.
      // No fetch is attempted, nothing is logged at error/warn — this is the
      // expected state until CRS credentials are provisioned.
      return { status: 'not_configured', reason: 'crs_credentials_absent' };
    }

    if (!this.subjectProvider) {
      // The consumer PII required to identify the pull subject is not
      // reachable at the adapter boundary by design. Until the PII layer
      // wires the provider, fall back rather than decrypt PII here.
      return { status: 'not_configured', reason: 'crs_subject_provider_not_wired' };
    }

    try {
      const result = await this.pull(input, opts);
      return {
        status: 'ok',
        pull: {
          fico: result.score,
          vantage: result.vantage,
          dti: result.dti,
          openTradelines: result.openTradelines,
          mlaCovered: result.mlaCovered,
          permissiblePurpose: result.permissiblePurpose,
          snapshotId: result.snapshotId,
          // §615(a)(1) disclosure inputs (ADR-0045). `mapResult()` already
          // computed and ≤4-capped these; surface them so a score-driven
          // decline can disclose the score, range, and key factors in the AAN.
          bureauName: result.bureauName,
          score: result.score,
          scoreModel: result.scoreModel,
          scoreRangeLow: result.scoreRangeLow,
          scoreRangeHigh: result.scoreRangeHigh,
          keyFactors: result.keyFactors,
        },
      };
    } catch (err) {
      // Fail-closed per the port contract (pull() throws), but the
      // orchestrator wants a clean fallback rather than an aborted
      // evaluate(). Translate to a de-identified error code; never log PII.
      const code = err instanceof CrsPullError ? err.code : 'crs_pull_exception';
      this.logger.error(
        { applicationId: input.applicationId, provider: this.provider, code },
        'crs soft-pull failed — falling back to riskScore path',
      );
      return { status: 'error', code };
    }
  }

  /**
   * Performs the pull. THROWS on any failure (provider down, timeout,
   * permissible-purpose failure, subject unavailable) — it NEVER returns a
   * synthetic result (port contract: fail-closed, never fail-open). The
   * throw-free `attemptPull()` wrapper is what the orchestrator calls.
   */
  async pull(
    input: CreditPullInput,
    opts: { signal: AbortSignal },
  ): Promise<CreditPullResult & { vantage: number | null; mlaCovered: boolean }> {
    const baseUrl = process.env.CRS_BASE_URL;
    const apiKey = process.env.CRS_API_KEY;
    if (!baseUrl || !apiKey) {
      throw new CrsPullError('crs_credentials_absent');
    }
    if (!this.subjectProvider) {
      throw new CrsPullError('crs_subject_provider_not_wired');
    }

    // FCRA §604 fail-closed re-check (port contract): a pull without a
    // permissible purpose is a violation, not a recoverable error.
    if (
      input.permissiblePurpose !== 'consumer_initiated_credit_transaction' &&
      input.permissiblePurpose !== 'written_instructions_of_consumer'
    ) {
      throw new CrsPullError('crs_no_permissible_purpose');
    }

    // Resolve the decrypted subject from the vault seam — the ONLY decrypt,
    // and it happens behind the vault's audit controls, not in this adapter.
    const subject = await this.subjectProvider.resolveSubject(input);
    if (subject === null) {
      throw new CrsPullError('crs_subject_unavailable');
    }

    const body = this.buildSoftPullBody(input, subject);

    let response: Response;
    try {
      response = await fetch(`${baseUrl.replace(/\/+$/, '')}/v2/softpull`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          // CRS API-key auth. The key is read from env, never hardcoded.
          Authorization: `Bearer ${apiKey}`,
        },
        // The body carries SSN/DOB/name to identify the subject — it is
        // NEVER logged (PII boundary above).
        body: JSON.stringify(body),
        signal: opts.signal,
      });
    } catch (err) {
      // Network / abort / timeout — operational, de-identified code only.
      this.logger.error(
        { applicationId: input.applicationId, provider: this.provider },
        'crs softpull request failed (network/abort)',
      );
      throw new CrsPullError('crs_network_error');
    }

    if (!response.ok) {
      this.logger.error(
        { applicationId: input.applicationId, provider: this.provider, status: response.status },
        'crs softpull returned non-2xx',
      );
      throw new CrsPullError('crs_http_error');
    }

    let parsed: CrsSoftPullResponse;
    try {
      parsed = (await response.json()) as CrsSoftPullResponse;
    } catch {
      this.logger.error(
        { applicationId: input.applicationId, provider: this.provider },
        'crs softpull response was not valid JSON',
      );
      throw new CrsPullError('crs_invalid_json');
    }

    return this.mapResult(input, parsed);
  }

  /**
   * Build the `/v2/softpull` request body from the input + resolved subject.
   * Identity-only — never a prohibited-basis attribute.
   */
  private buildSoftPullBody(
    input: CreditPullInput,
    subject: CreditPullSubject,
  ): Record<string, unknown> {
    return {
      // De-identified correlation handle back to our application.
      clientReferenceId: input.applicationId,
      // FCRA permissible purpose asserted to the bureau on every pull.
      permissiblePurpose: input.permissiblePurpose,
      inquiryType: 'soft',
      subject: {
        firstName: subject.firstName,
        lastName: subject.lastName,
        dateOfBirth: subject.dateOfBirth,
        ssn: subject.ssn,
        address: {
          line1: subject.addressLine1,
          city: subject.city,
          state: subject.state,
          zip: subject.zip,
        },
      },
    };
  }

  /** Map a parsed CRS response to the normalised, engine-facing result. */
  private mapResult(
    input: CreditPullInput,
    parsed: CrsSoftPullResponse,
  ): CreditPullResult & { vantage: number | null; mlaCovered: boolean } {
    const fico = numberOrNull(parsed.fico);
    const vantage = numberOrNull(parsed.vantage);
    const dti = numberOrNull(parsed.dti);
    const openTradelines = intOrNull(parsed.openTradelines);
    const mlaCovered = parsed.mlaCovered === true;
    // ≤4 key factors per FCRA §615(a); enforce the cap defensively.
    const keyFactors = Array.isArray(parsed.keyFactors) ? parsed.keyFactors.slice(0, 4) : [];

    const snapshotId =
      typeof parsed.requestId === 'string' && parsed.requestId.trim() !== ''
        ? parsed.requestId
        : `crs:${input.applicationId}`;

    this.logger.log(
      {
        applicationId: input.applicationId,
        provider: this.provider,
        snapshotId,
        permissiblePurpose: input.permissiblePurpose,
        // De-identified shape signal only — never the scores/PII themselves.
        hasFico: fico !== null,
        hasDti: dti !== null,
      },
      'crs soft-pull complete',
    );

    return {
      snapshotId,
      provider: this.provider,
      pulledAt: new Date().toISOString(),
      permissiblePurpose: input.permissiblePurpose,
      bureauName: 'crs',
      score: fico,
      scoreModel: fico !== null ? 'fico' : null,
      scoreRangeLow: fico !== null ? 300 : null,
      scoreRangeHigh: fico !== null ? 850 : null,
      keyFactors,
      dti,
      openTradelines,
      derogatoryMarks: null,
      vantage,
      mlaCovered,
    };
  }
}

/** De-identified, typed failure so the orchestrator never sees raw provider
 *  errors (which could embed PII) — only a stable error code. */
export class CrsPullError extends Error {
  constructor(public readonly code: string) {
    super(code);
    this.name = 'CrsPullError';
  }
}

function numberOrNull(v: unknown): number | null {
  if (typeof v !== 'number' || !Number.isFinite(v)) return null;
  return v;
}

function intOrNull(v: unknown): number | null {
  const n = numberOrNull(v);
  if (n === null) return null;
  return Math.trunc(n);
}
