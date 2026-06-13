import { Injectable } from '@nestjs/common';
// Value import (NOT `import type`): with emitDecoratorMetadata, NestJS reads the
// constructor param's runtime type to resolve the dependency. `import type` would
// erase that reference and inject `undefined`. Mirrors the sibling DI adapters
// (post-submit/contracted-hook). eslint's consistent-type-imports can't see the
// decorator-metadata usage, so disable it for this line only.
// eslint-disable-next-line @typescript-eslint/consistent-type-imports
import { PiiVaultService } from '@eazepay/service-user';
import type { AadContext, BasisCipherPort } from '@eazepay/service-orchestration';

/**
 * Bridges the decision engine's BasisCipherPort to service-user's
 * PiiVaultService opaque-envelope path. Lives in apps/api so neither
 * service depends on the other: service-orchestration never imports
 * service-user (ADR-0027), and the DI boundary is crossed only here at
 * the composition root.
 *
 * Why an adapter rather than binding PiiVaultService directly: the port
 * is string-oriented (`seal(plaintext, aad) -> string`,
 * `open(ciphertext, aad) -> string`) while the vault exposes a different
 * surface. `PiiVaultService.seal(userId, pii)` is the STRUCTURED PII path
 * (validates a PiiV1 object) — binding it to the token would dispatch the
 * engine's `seal(plaintext, aad)` onto the wrong method and corrupt every
 * persisted DecisionBasis / DecisionDlq row. The correct target is the
 * opaque path: `sealOpaque(plaintext, aadContext)` / `openOpaque(...)`.
 *
 * The port's `AadContext` is structurally identical to the vault's
 * `aadContext` (both `Record<string, string>`), and `opaqueAad` sorts keys
 * internally, so the engine's `{ entity, applicationId, idempotencyKey }`
 * context flows through unchanged and binds the ciphertext to the decision.
 * `openOpaque` returns a Buffer (the raw plaintext bytes); we decode it
 * back to the UTF-8 string the port contract requires.
 */
@Injectable()
export class BasisCipherPiiVaultAdapter implements BasisCipherPort {
  constructor(private readonly vault: PiiVaultService) {}

  seal(plaintext: string, aad: AadContext): Promise<string> {
    return this.vault.sealOpaque(plaintext, aad);
  }

  async open(ciphertext: string, aad: AadContext): Promise<string> {
    const plaintext = await this.vault.openOpaque(ciphertext, aad);
    return plaintext.toString('utf8');
  }
}
