import { Inject, Injectable, Logger } from '@nestjs/common';
import { SignJWT, jwtVerify } from 'jose';
import { randomBytes } from 'node:crypto';
import { sha256Hex } from '@eazepay/shared-utils';
import type { SessionId, UserId } from '@eazepay/shared-types';

export const AUTH_CONFIG = Symbol('AUTH_CONFIG');

export interface AuthConfig {
  jwtIssuer: string;
  jwtAudience: string;
  jwtAccessSecret: string; // dev-only; prod uses Cognito-issued JWTs verified via JWKS
  accessTokenTtlSeconds: number;
  refreshTokenTtlSeconds: number;
}

export interface AccessTokenClaims {
  sub: UserId;
  sid: SessionId;
  /**
   * F-002 — tenant claim. The merchant this access token is scoped to, or
   * `null` for consumer-direct / unscoped platform sessions. Carried in the
   * `mid` claim so the guard can attach it to SessionContext without a DB
   * round-trip; every tenant-scoped read + the RLS GUC (ADR-0034) derive
   * tenancy from HERE, never from a request body.
   */
  mid: string | null;
}

export interface MintedTokens {
  accessToken: string;
  accessTokenExpiresAt: string;
  refreshToken: string; // opaque, returned once
  refreshTokenHash: string; // what we persist
  refreshTokenExpiresAt: string;
}

/**
 * MVP token service: HS256 access JWTs signed with a dev secret + opaque
 * refresh tokens whose SHA-256 hashes are stored in Postgres for rotation.
 *
 * Production swap: access tokens are issued by Cognito (RS256, JWKS); we
 * verify locally using cached JWKS. Refresh tokens remain ours so we can
 * enforce device binding + rotation independently of Cognito's lifetime.
 */
@Injectable()
export class TokenService {
  private readonly logger = new Logger(TokenService.name);
  private readonly accessKey: Uint8Array;

  constructor(@Inject(AUTH_CONFIG) private readonly config: AuthConfig) {
    this.accessKey = new TextEncoder().encode(this.config.jwtAccessSecret);
  }

  /**
   * Mint an access + refresh pair.
   *
   * F-002 — `merchantId` is the tenant the session is scoped to. It is OPTIONAL
   * (defaults null) so existing callers compile unchanged: a consumer-direct
   * login mints `mid: null`, and a merchant-portal login passes the user's
   * resolved MerchantUser.merchantId. The value is derived server-side at login
   * from the user's membership — NEVER from a request — so the `mid` claim is a
   * trustworthy tenant assertion the RLS GUC (ADR-0034) and every tenant-scoped
   * query can rely on.
   */
  async mint(
    userId: UserId,
    sessionId: SessionId,
    merchantId: string | null = null,
  ): Promise<MintedTokens> {
    const now = Math.floor(Date.now() / 1000);
    const accessExp = now + this.config.accessTokenTtlSeconds;
    const refreshExp = now + this.config.refreshTokenTtlSeconds;

    const accessToken = await new SignJWT({ sid: sessionId, mid: merchantId } as Record<
      string,
      unknown
    >)
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setSubject(userId)
      .setIssuer(this.config.jwtIssuer)
      .setAudience(this.config.jwtAudience)
      .setIssuedAt(now)
      .setExpirationTime(accessExp)
      .sign(this.accessKey);

    const refreshToken = randomBytes(48).toString('base64url');
    const refreshTokenHash = sha256Hex(refreshToken);

    return {
      accessToken,
      accessTokenExpiresAt: new Date(accessExp * 1000).toISOString(),
      refreshToken,
      refreshTokenHash,
      refreshTokenExpiresAt: new Date(refreshExp * 1000).toISOString(),
    };
  }

  async verifyAccess(token: string): Promise<AccessTokenClaims> {
    // SEC-113 (defense in depth): pin `algorithms` to the exact set we
    // mint with. jose's default infers algorithms from the key material
    // (Uint8Array → HMAC-* only, so `alg:none` is already blocked), but
    // an explicit pin protects us from the Cognito swap — when this
    // file moves to RS256 + JWKS, the dev who removes the HS256 mint
    // path MUST also widen this list, which surfaces the change in
    // code review instead of silently inheriting jose's default.
    const { payload } = await jwtVerify(token, this.accessKey, {
      issuer: this.config.jwtIssuer,
      audience: this.config.jwtAudience,
      algorithms: ['HS256'],
    });
    // F-002: `mid` is the tenant claim. A token minted before this claim
    // existed (pre-rotation) has no `mid` → normalise undefined to null so the
    // guard attaches an explicit "no merchant scope" rather than `undefined`.
    const rawMid = (payload as { mid?: unknown }).mid;
    const mid = typeof rawMid === 'string' ? rawMid : null;
    return { sub: payload.sub as UserId, sid: (payload as { sid: SessionId }).sid, mid };
  }
}
