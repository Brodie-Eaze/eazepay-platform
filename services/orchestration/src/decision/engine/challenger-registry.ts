import type { EngineConfig } from './config.js';

/**
 * Champion-challenger registry (ADR-0047) — the controlled seam through which an
 * operator nominates a CHALLENGER engine config to shadow-run alongside the
 * served (champion) config on live `/v1/decide` traffic.
 *
 * It deliberately mirrors `propensityModelRegistry` / `lenderModelRegistry`
 * (model-registry.ts): a module singleton (not a Nest provider) so the engine
 * stays standalone-pure and importable without the DI container (ADR-0027), and
 * EMPTY by default — an unconfigured deploy registers no challenger, so the live
 * shadow runner is inert even when the module flag is on. Registering a
 * challenger is a deliberate, reviewed wire-time act, never a default.
 *
 * At most ONE challenger is active at a time: a champion-challenger comparison
 * has exactly two arms. Registering a second challenger REPLACES the first
 * (an operator swaps the candidate under test, not accumulates them) — distinct
 * from the version registry's fail-on-duplicate, because a challenger is not a
 * content-addressed replay artefact, it is the single current candidate.
 */
export class ChallengerConfigRegistry {
  private challenger: EngineConfig | null = null;

  /** Nominate the CHALLENGER config. Replaces any prior challenger. */
  register(config: EngineConfig): void {
    this.challenger = config;
  }

  /** Remove the active challenger (e.g. end a shadow soak). */
  clear(): void {
    this.challenger = null;
  }

  /** The active challenger config, or null when none is registered (inert). */
  active(): EngineConfig | null {
    return this.challenger;
  }
}

/**
 * Process-wide challenger registry singleton. Empty by default, so an
 * unconfigured deploy runs no shadow comparison. A challenger is nominated at
 * wire-time via `register()`; the live shadow runner reads `active()` per
 * request. Module singleton for the same standalone-pure reason as
 * `propensityModelRegistry` (ADR-0027).
 */
export const challengerConfigRegistry = new ChallengerConfigRegistry();
