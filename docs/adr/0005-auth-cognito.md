# ADR-0005: AWS Cognito + custom session/device layer for consumer & merchant auth

- **Status:** ⚠️ **Superseded by implementation** — the shipped code uses an **own JWT/session** identity path (`jose` HS256 access tokens + opaque sha256-hashed refresh tokens, Argon2 password hashing, TOTP MFA) behind a swappable `IdentityProvider` port in `services/auth`, **not** Cognito. The fintech path chose own-identity for full control over device binding, refresh rotation, and risk-based step-up without a Cognito dependency. Cognito remains a possible future federation target (merchant SSO) but is **not current**. See [`docs/STACK.md`](../STACK.md) (Auth row) for the implemented reality. A future RS256+JWKS migration is tracked in `services/auth/src/internal/token.service.ts`.
- **Original status:** Accepted
- **Date:** 2026-05-02 · **Superseded:** documented during the 2026-06-10 doc-reconciliation pass
- **Deciders:** Brodie (founder/CTO)

## Context

Consumer + merchant auth must support OAuth2/OIDC, MFA (TOTP + SMS fallback), WebAuthn (V1), device-bound refresh tokens, anomaly detection, and merchant SSO (SAML/OIDC) at V1. We will not roll our own password hashing or OAuth — too much regulatory risk for too little upside.

## Decision

- AWS Cognito user pools for the heavy lifting (registration, OAuth2 flows, MFA, OIDC federation).
- Custom session service on top for: device binding, refresh-token rotation, risk-based step-up, just-in-time elevation for admin.
- Workforce auth (admin console) uses Okta or Google Workspace SSO — _not_ Cognito — with hardware keys for prod data access.

## Alternatives considered

- **Auth0:** more polished DX, but more expensive at scale and adds a critical-path third-party we can't fail-over from.
- **Clerk / Stytch:** moving fast, but neither has the regulatory pedigree we need on day one.
- **Roll-your-own:** rejected outright. Password hashing, OAuth, MFA are commodity; risk is our reason to outsource.

## Consequences

- Cognito has rough edges (custom claims, hosted UI styling, attribute updates) — we accept these in exchange for AWS-native posture.
- Migration off Cognito later is non-trivial; this is a deliberate lock-in.
- Workforce + customer auth domains are completely separate — no shared identity provider.

## Compliance / risk notes

GLBA Safeguards Rule + NYDFS Part 500 (if NY in scope) require MFA — Cognito gives us this out of the box. Session service writes every login + step-up to the audit log. Argon2id for any passwords we store ourselves outside Cognito (e.g. service accounts).
