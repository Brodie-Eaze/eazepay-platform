import type {
  ObjectStorage,
  ObjectStoragePutInput,
  ObjectStoragePutResult,
} from './object-storage.js';
import { InternalError, NotFound } from './problem.js';

/**
 * Production S3-backed ObjectStorage. Drop-in for LocalFsObjectStorage —
 * the ObjectStorage port is identical so callers never change.
 *
 * Posture (mirrors infra/terraform/modules/s3-bucket):
 *  - SSE is `aws:kms` on every PUT. The bucket also enforces a default
 *    SSE rule, but we set it explicitly so an object can never land
 *    unencrypted if the bucket policy is ever loosened. Optional
 *    S3_KMS_KEY_ID pins a specific CMK; absent, the bucket's default
 *    KMS key applies.
 *  - No ACLs are sent — the bucket has block-public-access on and is
 *    private by construction. Reads are served only via short-lived
 *    presigned GET URLs (presignedReadUrl), never public-read.
 *  - Keys are app-controlled and MUST be tenant-scoped by the caller
 *    (the port persists `key` on the Document row). We refuse empty
 *    keys and `..` traversal as defence-in-depth so a malformed key
 *    can't reach across prefixes.
 *
 * Optional-dependency pattern (mirrors apps/partner-portal/lib/server-sms.ts
 * + services/email Resend adapter): @aws-sdk/client-s3 and
 * @aws-sdk/s3-request-presigner are NOT workspace deps. They're loaded
 * lazily via dynamic import() the first time a method runs, so this file
 * compiles and the API boots without them. Unlike the SMS sender — which
 * degrades to a mock — a document store must NOT silently no-op: a
 * missing SDK throws InternalError so a misconfigured prod deploy fails
 * loud instead of dropping a bank statement on the floor.
 *
 * Deploy requirement:
 *   pnpm add @aws-sdk/client-s3 @aws-sdk/s3-request-presigner --filter @eazepay/shared-utils
 */

// Structural types for the slice of the SDK we touch — keeps this file
// `any`-free and compiling without @aws-sdk/* installed.
interface S3CommandCtor<TInput> {
  new (input: TInput): object;
}

interface S3ClientLike {
  send(command: object): Promise<{
    Body?: { transformToByteArray(): Promise<Uint8Array> };
  }>;
}

interface S3ClientCtor {
  new (config: {
    region: string;
    endpoint?: string;
    forcePathStyle?: boolean;
  }): S3ClientLike;
}

interface S3ClientModule {
  S3Client: S3ClientCtor;
  PutObjectCommand: S3CommandCtor<Record<string, unknown>>;
  GetObjectCommand: S3CommandCtor<Record<string, unknown>>;
  DeleteObjectCommand: S3CommandCtor<Record<string, unknown>>;
}

interface PresignerModule {
  getSignedUrl(
    client: S3ClientLike,
    command: object,
    options: { expiresIn: number },
  ): Promise<string>;
}

export interface S3ObjectStorageConfig {
  region: string;
  /** Optional CMK id/arn. Absent → bucket default KMS key applies. */
  kmsKeyId?: string;
  /** Optional override for LocalStack / MinIO (path-style addressing). */
  endpoint?: string;
}

export class S3ObjectStorage implements ObjectStorage {
  readonly storage = 's3';

  private client: S3ClientLike | undefined;
  private sdk: S3ClientModule | undefined;
  private presigner: PresignerModule | undefined;

  constructor(private readonly config: S3ObjectStorageConfig) {}

  async put(input: ObjectStoragePutInput): Promise<ObjectStoragePutResult> {
    this.assertKey(input.key);
    const { client, sdk } = await this.load();
    await client.send(
      new sdk.PutObjectCommand({
        Bucket: input.bucket,
        Key: input.key,
        Body: input.body,
        ContentType: input.contentType,
        ServerSideEncryption: 'aws:kms',
        ...(this.config.kmsKeyId ? { SSEKMSKeyId: this.config.kmsKeyId } : {}),
        ...(input.metadata ? { Metadata: input.metadata } : {}),
      }),
    );
    return {
      key: input.key,
      storage: this.storage,
      sizeBytes: input.body.length,
    };
  }

  async get(input: { bucket: string; key: string }): Promise<Buffer> {
    this.assertKey(input.key);
    const { client, sdk } = await this.load();
    let res: Awaited<ReturnType<S3ClientLike['send']>>;
    try {
      res = await client.send(
        new sdk.GetObjectCommand({ Bucket: input.bucket, Key: input.key }),
      );
    } catch (err) {
      if (isNoSuchKey(err)) throw NotFound({ code: 'object_not_found' });
      throw err;
    }
    if (!res.Body) throw NotFound({ code: 'object_not_found' });
    return Buffer.from(await res.Body.transformToByteArray());
  }

  async presignedReadUrl(input: {
    bucket: string;
    key: string;
    ttlSeconds: number;
    filename?: string;
  }): Promise<string> {
    this.assertKey(input.key);
    const { client, sdk, presigner } = await this.load();
    const command = new sdk.GetObjectCommand({
      Bucket: input.bucket,
      Key: input.key,
      // Force a download with the original filename rather than rendering
      // a PII PDF inline in the browser.
      ...(input.filename
        ? {
            ResponseContentDisposition: `attachment; filename="${sanitizeFilename(
              input.filename,
            )}"`,
          }
        : {}),
    });
    return presigner.getSignedUrl(client, command, {
      expiresIn: input.ttlSeconds,
    });
  }

  async delete(input: { bucket: string; key: string }): Promise<void> {
    this.assertKey(input.key);
    const { client, sdk } = await this.load();
    // S3 DeleteObject is idempotent — deleting a missing key returns 204.
    await client.send(
      new sdk.DeleteObjectCommand({ Bucket: input.bucket, Key: input.key }),
    );
  }

  /**
   * Lazily import + memoise the SDK and client. Throws InternalError if
   * the optional deps aren't installed — a document store must fail loud,
   * never degrade to a no-op.
   */
  private async load(): Promise<{
    client: S3ClientLike;
    sdk: S3ClientModule;
    presigner: PresignerModule;
  }> {
    if (!this.sdk || !this.presigner) {
      try {
        // Indirected specifiers: the SDK is an optional dep that isn't a
        // workspace dependency, so a static import literal would fail
        // typecheck (TS2307). Computing the path keeps this file
        // compiling without @aws-sdk/* installed; the cast below pins the
        // structural slice we use.
        const clientPkg = '@aws-sdk/client-s3';
        const presignPkg = '@aws-sdk/s3-request-presigner';
        this.sdk = (await import(clientPkg)) as unknown as S3ClientModule;
        this.presigner = (await import(presignPkg)) as unknown as PresignerModule;
      } catch {
        throw InternalError({
          code: 'object_storage_sdk_missing',
          detail:
            'OBJECT_STORAGE=s3 requires @aws-sdk/client-s3 and ' +
            '@aws-sdk/s3-request-presigner. Run: pnpm add @aws-sdk/client-s3 ' +
            '@aws-sdk/s3-request-presigner --filter @eazepay/shared-utils',
        });
      }
    }
    if (!this.client) {
      this.client = new this.sdk.S3Client({
        region: this.config.region,
        // LocalStack / MinIO need an explicit endpoint + path-style.
        ...(this.config.endpoint
          ? { endpoint: this.config.endpoint, forcePathStyle: true }
          : {}),
      });
    }
    return { client: this.client, sdk: this.sdk, presigner: this.presigner };
  }

  /** Defence-in-depth: caller owns key construction (tenant-scoped). */
  private assertKey(key: string): void {
    if (!key || key.includes('..') || key.startsWith('/')) {
      throw InternalError({
        code: 'object_storage_invalid_key',
        detail: 'object key must be non-empty, relative, and free of "..".',
      });
    }
  }
}

function isNoSuchKey(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const name = (err as { name?: string }).name;
  const status = (err as { $metadata?: { httpStatusCode?: number } }).$metadata
    ?.httpStatusCode;
  return name === 'NoSuchKey' || name === 'NotFound' || status === 404;
}

/** Strip CR/LF/quotes so a filename can't inject Content-Disposition headers. */
function sanitizeFilename(name: string): string {
  return name.replace(/["\r\n\\]/g, '_');
}
