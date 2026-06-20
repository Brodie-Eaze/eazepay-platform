import type { UserId, SessionId } from '@eazepay/shared-types';

export interface AuthTokens {
  accessToken: string;
  refreshToken: string;
  accessTokenExpiresAt: string; // ISO datetime
  refreshTokenExpiresAt: string; // ISO datetime
}

export interface AuthChallenge {
  challengeId: string;
  channel: 'sms' | 'email' | 'totp';
  expiresAt: string;
}

export interface RegisterResult {
  userId: UserId;
  requiresVerification: 'email' | 'phone';
  challenge: AuthChallenge;
}

export interface LoginResult {
  /** When MFA is required, no tokens are issued; the client must call verify-otp. */
  mfaRequired: boolean;
  challenge?: AuthChallenge;
  tokens?: AuthTokens;
  sessionId?: SessionId;
}

export interface VerifyOtpResult {
  tokens: AuthTokens;
  sessionId: SessionId;
}

export interface RefreshResult {
  tokens: AuthTokens;
  sessionId: SessionId;
}

export interface SessionContext {
  userId: UserId;
  sessionId: SessionId;
  /**
   * F-002 — tenant claim. The merchant this session is scoped to, when the
   * principal is a merchant-portal user. `null` for consumer-direct sessions
   * and platform-staff sessions that carry no single-merchant scope. Derived
   * from the `mid` access-JWT claim (set at mint time from the user's
   * MerchantUser membership), NEVER from a request body — every tenant-scoped
   * query and the per-request RLS GUC (ADR-0034) read this value, so trusting
   * the request would reopen the cross-tenant gap it closes.
   */
  merchantId?: string | null;
  deviceId?: string;
  ipAddress?: string;
  userAgent?: string;
}
