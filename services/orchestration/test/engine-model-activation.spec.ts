import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PropensityModelRegistry,
  PROPENSITY_ACTIVATION_KIND,
  PROPENSITY_MODEL_VERSION_ENV,
  HEURISTIC_PROPENSITY_VERSION,
  resolveActiveVersion,
  type DisparateImpactResult,
  type PerLenderPropensity,
  type PropensityFeatures,
} from '../src/decision/engine/index.js';
import type { ModelActivationWriterPort } from '../src/decision/engine/persistence.port.js';
import { ModelActivationService } from '../src/decision/model-activation.service.js';

/**
 * ADR-0042 — persisted model-activation record. These specs hold the lane's two
 * load-bearing invariants:
 *
 *   1. `activateModel` is FAIL-CLOSED + auditable: it refuses to write a row for
 *      an unregistered version or a failed fairness gate, and the row it does
 *      write carries the version, actor, verdict (integer fixed point), and
 *      reason.
 *   2. The persisted record is AUTHORITATIVE; the env var is a break-glass
 *      override. `resolveActiveVersion` encodes that order; the service threads
 *      the persisted version into the registry.
 */

const FAKE_VERSION = 'fake-activation-v1';
class FakeModel implements PerLenderPropensity {
  readonly version = FAKE_VERSION;
  scoreFor(_features: PropensityFeatures, lenderId: string): number {
    return lenderId === 'l_alpha' ? 88 : 33;
  }
}

const GATE_PASS: DisparateImpactResult = {
  passes: true,
  adverseImpactRatio: 0.83,
  threshold: 0.8,
  rates: [],
  flaggedGroups: [],
};
const GATE_FAIL: DisparateImpactResult = {
  passes: false,
  adverseImpactRatio: 0.5,
  threshold: 0.8,
  rates: [],
  flaggedGroups: ['region_x'],
};

/** In-memory ModelActivationWriterPort double — append-only history. */
class InMemoryActivationWriter implements ModelActivationWriterPort {
  readonly rows: Array<Parameters<ModelActivationWriterPort['activate']>[0]> = [];
  async activate(write: Parameters<ModelActivationWriterPort['activate']>[0]): Promise<void> {
    this.rows.push(write);
  }
  async latestActiveVersion(kind: string): Promise<string | null> {
    for (let i = this.rows.length - 1; i >= 0; i -= 1) {
      if (this.rows[i]!.kind === kind) return this.rows[i]!.modelVersion;
    }
    return null;
  }
}

function makeService(): { service: ModelActivationService; writer: InMemoryActivationWriter } {
  const registry = new PropensityModelRegistry();
  registry.register(new FakeModel(), GATE_PASS);
  const writer = new InMemoryActivationWriter();
  const service = new ModelActivationService(writer, registry);
  return { service, writer };
}

afterEach(() => {
  delete process.env[PROPENSITY_MODEL_VERSION_ENV];
});

describe('resolveActiveVersion — resolution order (pure)', () => {
  it('prefers the explicit version over env and persisted', () => {
    expect(
      resolveActiveVersion({
        explicitVersion: 'explicit',
        envVersion: 'env',
        persistedActiveVersion: 'persisted',
      }),
    ).toBe('explicit');
  });

  it('prefers the env override over the persisted record (break-glass)', () => {
    expect(resolveActiveVersion({ envVersion: 'env', persistedActiveVersion: 'persisted' })).toBe(
      'env',
    );
  });

  it('falls back to the persisted record when no override is set (authoritative)', () => {
    expect(resolveActiveVersion({ persistedActiveVersion: 'persisted' })).toBe('persisted');
  });

  it('returns undefined when nothing is configured (caller → heuristic)', () => {
    expect(resolveActiveVersion({})).toBeUndefined();
  });

  it('treats empty strings as unset and falls through', () => {
    expect(
      resolveActiveVersion({ explicitVersion: '', envVersion: '', persistedActiveVersion: 'p' }),
    ).toBe('p');
  });
});

describe('ModelActivationService.activateModel — auditable write', () => {
  it('writes an append-only row with version, actor, verdict (bps), reason', async () => {
    const { service, writer } = makeService();
    await service.activateModel({
      modelVersion: FAKE_VERSION,
      actorType: 'operator',
      actorId: 'user_42',
      fairnessGateResult: GATE_PASS,
      reason: 'Q2 propensity refresh — cleared shadow + fairness',
    });

    expect(writer.rows).toHaveLength(1);
    const row = writer.rows[0]!;
    expect(row.kind).toBe(PROPENSITY_ACTIVATION_KIND);
    expect(row.modelVersion).toBe(FAKE_VERSION);
    expect(row.activatedByType).toBe('operator');
    expect(row.activatedById).toBe('user_42');
    expect(row.fairnessGatePassed).toBe(true);
    // 0.83 → 8300, 0.8 → 8000 (integer ×10000 fixed point, no floats persisted).
    expect(row.fairnessRatioBps).toBe(8300);
    expect(row.fairnessThresholdBps).toBe(8000);
    expect(row.reason).toContain('Q2 propensity refresh');
  });

  it('logs a structured activation event (no PII)', async () => {
    const { service } = makeService();
    const logSpy = vi
      .spyOn((service as unknown as { logger: { log: (...a: unknown[]) => void } }).logger, 'log')
      .mockImplementation(() => undefined);
    await service.activateModel({
      modelVersion: FAKE_VERSION,
      actorType: 'operator',
      actorId: 'user_42',
      fairnessGateResult: GATE_PASS,
      reason: 'activation',
    });
    expect(logSpy).toHaveBeenCalledTimes(1);
    const [payload] = logSpy.mock.calls[0]!;
    expect(payload).toMatchObject({
      event: 'model_activation',
      kind: PROPENSITY_ACTIVATION_KIND,
      modelVersion: FAKE_VERSION,
    });
  });
});

describe('ModelActivationService.activateModel — fails CLOSED (adversarial)', () => {
  it('refuses to activate an UNREGISTERED version', async () => {
    const { service, writer } = makeService();
    await expect(
      service.activateModel({
        modelVersion: 'never-registered',
        actorType: 'operator',
        actorId: 'user_42',
        fairnessGateResult: GATE_PASS,
        reason: 'x',
      }),
    ).rejects.toThrow(/propensity_model_unknown_version/);
    expect(writer.rows).toHaveLength(0);
  });

  it('refuses to activate a model whose fairness gate FAILED — no row written', async () => {
    const { service, writer } = makeService();
    await expect(
      service.activateModel({
        modelVersion: FAKE_VERSION,
        actorType: 'operator',
        actorId: 'user_42',
        fairnessGateResult: GATE_FAIL,
        reason: 'x',
      }),
    ).rejects.toThrow(/model_activation_fairness_gate_failed/);
    expect(writer.rows).toHaveLength(0);
  });

  it('a failed-gate refusal names the flagged groups', async () => {
    const { service } = makeService();
    await expect(
      service.activateModel({
        modelVersion: FAKE_VERSION,
        actorType: 'operator',
        actorId: 'user_42',
        fairnessGateResult: GATE_FAIL,
        reason: 'x',
      }),
    ).rejects.toThrow(/region_x/);
  });
});

describe('ModelActivationService — persisted record is authoritative', () => {
  it('resolveActiveModel returns the persisted active version', async () => {
    const { service } = makeService();
    await service.activateModel({
      modelVersion: FAKE_VERSION,
      actorType: 'operator',
      actorId: 'user_42',
      fairnessGateResult: GATE_PASS,
      reason: 'activate fake',
    });
    const active = await service.resolveActiveModel();
    expect(active.version).toBe(FAKE_VERSION);
  });

  it('falls back to the heuristic when nothing is activated', async () => {
    const { service } = makeService();
    const active = await service.resolveActiveModel();
    expect(active.version).toBe(HEURISTIC_PROPENSITY_VERSION);
  });

  it('the env override beats the persisted record (break-glass rollback)', async () => {
    const { service } = makeService();
    await service.activateModel({
      modelVersion: FAKE_VERSION,
      actorType: 'operator',
      actorId: 'user_42',
      fairnessGateResult: GATE_PASS,
      reason: 'activate fake',
    });
    // Operator break-glass: flip env back to the heuristic during an incident.
    process.env[PROPENSITY_MODEL_VERSION_ENV] = HEURISTIC_PROPENSITY_VERSION;
    const active = await service.resolveActiveModel();
    expect(active.version).toBe(HEURISTIC_PROPENSITY_VERSION);
  });

  it('the latest activation wins (append-only rollback is a new row)', async () => {
    const { service, writer } = makeService();
    await service.activateModel({
      modelVersion: FAKE_VERSION,
      actorType: 'operator',
      actorId: 'user_42',
      fairnessGateResult: GATE_PASS,
      reason: 'activate fake',
    });
    // Rollback to the heuristic = a NEW row, not an UPDATE.
    await service.activateModel({
      modelVersion: HEURISTIC_PROPENSITY_VERSION,
      actorType: 'operator',
      actorId: 'user_42',
      fairnessGateResult: GATE_PASS,
      reason: 'rollback to heuristic',
    });
    expect(writer.rows).toHaveLength(2);
    expect(await service.persistedActiveVersion()).toBe(HEURISTIC_PROPENSITY_VERSION);
  });
});
