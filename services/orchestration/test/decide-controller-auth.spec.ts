import 'reflect-metadata';
import { describe, expect, it } from 'vitest';
import { JwtAuthGuard } from '@eazepay/service-auth';
import { DecideController } from '../src/decide.controller.js';

/**
 * P0 #5 (DECISION-ENGINE-GAP-AUDIT §7): /v1/decide consumes and persists
 * consumer financial PII and must not be reachable unauthenticated.
 *
 * These specs assert the platform's standard bearer guard (`JwtAuthGuard`)
 * is bound to the controller via `@UseGuards`, so any request without a
 * valid session is rejected by the guard before the handler runs. We assert
 * on the Nest guard metadata rather than booting the full app because the
 * engine package is a standalone, DB-free unit (ADR-0027) — wiring
 * TokenService + Prisma here would pull the whole auth stack into a pure
 * unit suite. The guard's own rejection behaviour (missing_bearer /
 * invalid_token / session_revoked) is covered in service-auth's suite.
 *
 * `@UseGuards` stores its guards under the framework `__guards__` metadata
 * key on the controller class; this is the same key Nest reads at request
 * time to build the guard chain.
 */
const GUARDS_METADATA_KEY = '__guards__';

describe('DecideController auth guard', () => {
  it('binds JwtAuthGuard to the controller', () => {
    const guards = Reflect.getMetadata(GUARDS_METADATA_KEY, DecideController) as
      | unknown[]
      | undefined;

    expect(guards).toBeDefined();
    expect(guards).toContain(JwtAuthGuard);
  });

  it('does not opt the controller out of auth via @Public()', () => {
    // @Public() sets `is_public` metadata that JwtAuthGuard honours to skip
    // auth. The PII path must never carry it — assert it is absent at both
    // the class and the handler level.
    const classPublic = Reflect.getMetadata('is_public', DecideController);
    const handlerPublic = Reflect.getMetadata('is_public', DecideController.prototype.decide);

    expect(classPublic).toBeUndefined();
    expect(handlerPublic).toBeUndefined();
  });
});
