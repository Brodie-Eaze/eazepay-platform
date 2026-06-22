import type { Provider } from '@nestjs/common';
import {
  loadCensusProxyReferenceData,
  type ProxyReferenceDataPort,
} from '@eazepay/service-orchestration';
import type { Env } from '../config/env.js';
import { SealedProxyInputResolver } from './sealed-proxy-input-resolver.js';

/**
 * Production BISG wiring (ADR-0043) — apps/api composition root.
 *
 * The orchestration package stays standalone-pure (ADR-0027): it ships the
 * `CensusProxyReferenceData` adapter + the pure parser, but the FILE READ + the
 * PII-vault decrypt live here, in apps/api, where the IO + the vault belong.
 *
 * When BOTH `CENSUS_SURNAME_PATH` and `CENSUS_GEO_PATH` are configured, AppModule
 * binds:
 *   • `PROXY_REFERENCE_DATA_TOKEN` → a `CensusProxyReferenceData` loaded ONCE at
 *     startup from those public-domain (NOT committed) Census files; and
 *   • `SealedProxyInputResolver` → the sealed-path resolver that decrypts surname
 *     + geocode from the encrypted ConsumerProfile under the KMS envelope.
 * Together these flip the fair-lending monitor from `state_only` to `bisg_full`.
 * Unset → neither token is passed to `OrchestrationModule.forRoot`, so the monitor
 * keeps the bundled sample reference + stays `state_only` (and says so on every
 * log line). A bad path FAILS the load (loadCensusProxyReferenceData throws on a
 * 0-surname-row read) rather than silently degrading.
 */

/** DI token for the production Census BISG reference (apps/api-local). */
export const PROXY_REFERENCE_DATA_TOKEN = Symbol.for('eazepay.api.censusProxyReference');

/** True iff both Census reference paths are configured (the `bisg_full` switch). */
export function isCensusBisgConfigured(env: Env): boolean {
  return Boolean(env.CENSUS_SURNAME_PATH && env.CENSUS_GEO_PATH);
}

/**
 * The async factory provider for the Census reference. Loads + parses the two
 * files once at module init and caches the in-memory adapter. Only registered
 * when `isCensusBisgConfigured(env)` — the factory therefore always has both
 * paths defined when it runs.
 */
export function censusReferenceProvider(env: Env): Provider {
  return {
    provide: PROXY_REFERENCE_DATA_TOKEN,
    useFactory: async (): Promise<ProxyReferenceDataPort> =>
      loadCensusProxyReferenceData({
        surnamePath: env.CENSUS_SURNAME_PATH as string,
        geoPath: env.CENSUS_GEO_PATH as string,
      }),
  };
}

export { SealedProxyInputResolver };
