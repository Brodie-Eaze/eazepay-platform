import { Logger } from '@nestjs/common';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
  type S3ClientConfig,
  type ServerSideEncryption,
} from '@aws-sdk/client-s3';
import type {
  ObjectStorage,
  ObjectStoragePutInput,
  ObjectStoragePutResult,
} from './object-storage.js';
import { InternalError, NotFound } from './problem.js';

/**
 * S3-backed ObjectStorage adapter.
 *
 * This is the production swap the LocalFs adapter's header promises: it
 * puts bytes via `PutObjectCommand` with server-side encryption on and
 * reads via `GetObjectCommand`. The interface is identical to
 * `LocalFsObjectStorage` so callers — most notably the DS/ML warehouse
 * export job (services/orchestration/src/decision/warehouse-export.job.ts),
 * which writes `application/x-ndjson` JSONL via `put()` — do not change.
 *
 * SDK usage, client construction, auth, region handling, SSE, and the
 * error-mapping shape deliberately MIRROR the existing audit WORM sink
 * (services/audit/src/adapters/s3-audit-worm.adapter.ts):
 *
 *   - Credentials: default AWS credential chain. We never pass keys to
 *     the client constructor — in prod the chain resolves an IAM role
 *     (instance / task / IRSA); in dev it reads AWS_ACCESS_KEY_ID /
 *     AWS_SECRET_ACCESS_KEY from env. Region comes from config (env
 *     AWS_REGION); when unset the chain reads AWS_REGION / instance
 *     metadata itself. Same approach as the audit adapter — no new
 *     auth path is invented here.
 *
 *   - Server-side encryption is ALWAYS on. With a customer-managed KMS
 *     key configured (WAREHOUSE_S3_KMS_KEY_ID) we use SSE-KMS exactly
 *     like the audit sink; without one we fall back to SSE-S3
 *     (`AES256`). The audit sink REQUIRES KMS because a BSA exam wants
 *     demonstrated key control over the audit trail; the warehouse
 *     export carries de-identified feature vectors (no raw PII by
 *     construction) so SSE-S3 is an acceptable floor, with KMS as the
 *     opt-in upgrade.
 *
 *   - Errors are wrapped in the port's error contract (ProblemError):
 *     a missing object is a 404 `object_not_found` (matching the
 *     LocalFs adapter's `get`), every other S3 failure is a 500
 *     `object_storage_error`. We never log object bodies — only
 *     bucket / key / operation / error code — because the JSONL body
 *     is feature-vector training substrate.
 */
export interface S3ObjectStorageConfig {
  /** AWS region the bucket lives in; from env AWS_REGION. Optional — when
   *  absent the SDK default credential/region chain resolves it. */
  readonly region?: string;
  /** Customer-managed KMS key id / arn / alias for SSE-KMS. When set the
   *  adapter writes with `aws:kms`; when absent it falls back to the
   *  SSE-S3 `AES256` floor. From env WAREHOUSE_S3_KMS_KEY_ID. */
  readonly kmsKeyId?: string;
  /** SDK client override for tests / mocks. Production constructs from
   *  {region}. Mirrors the audit adapter's `client` escape hatch. */
  readonly client?: S3Client;
}

export class S3ObjectStorage implements ObjectStorage {
  readonly storage = 's3';

  private readonly logger = new Logger(S3ObjectStorage.name);
  private readonly client: S3Client;
  private readonly kmsKeyId: string | undefined;

  constructor(config: S3ObjectStorageConfig = {}) {
    this.kmsKeyId = config.kmsKeyId;

    if (config.client) {
      this.client = config.client;
    } else {
      // Region-only config; credentials come from the default AWS
      // credential chain (IAM role in prod, env keys in dev) — never
      // passed explicitly. Same construction as the audit WORM sink.
      const clientConfig: S3ClientConfig = {};
      if (config.region) clientConfig.region = config.region;
      this.client = new S3Client(clientConfig);
    }
  }

  /** SSE-KMS when a key is configured, else the SSE-S3 `AES256` floor. */
  private get serverSideEncryption(): ServerSideEncryption {
    return this.kmsKeyId ? 'aws:kms' : 'AES256';
  }

  async put(input: ObjectStoragePutInput): Promise<ObjectStoragePutResult> {
    try {
      await this.client.send(
        new PutObjectCommand({
          Bucket: input.bucket,
          Key: input.key,
          Body: input.body,
          ContentType: input.contentType,
          ServerSideEncryption: this.serverSideEncryption,
          // SSEKMSKeyId is only meaningful for `aws:kms`; omit it for
          // the AES256 floor so the request stays valid.
          ...(this.kmsKeyId ? { SSEKMSKeyId: this.kmsKeyId } : {}),
          // Round-trip caller metadata where the backend supports it.
          // Never includes the body; keys/values are app-controlled
          // (e.g. rowCount, schema) — no PII.
          ...(input.metadata ? { Metadata: input.metadata } : {}),
        }),
      );
      this.logger.log(
        {
          event: 'object_storage.s3.put.ok',
          bucket: input.bucket,
          key: input.key,
          sizeBytes: input.body.length,
          sse: this.serverSideEncryption,
        },
        'object_storage.s3.put.ok',
      );
      return {
        key: input.key,
        storage: this.storage,
        sizeBytes: input.body.length,
      };
    } catch (err) {
      throw this.wrap('put', input.bucket, input.key, err);
    }
  }

  async get(input: { bucket: string; key: string }): Promise<Buffer> {
    try {
      const out = await this.client.send(
        new GetObjectCommand({ Bucket: input.bucket, Key: input.key }),
      );
      return await readBodyToBuffer(out.Body);
    } catch (err) {
      throw this.wrap('get', input.bucket, input.key, err);
    }
  }

  /**
   * Presigned reads require `@aws-sdk/s3-request-presigner`, which is
   * NOT a dependency of this package (the warehouse export path uses
   * only `put()`). Throw a clean, typed error rather than pull in a new
   * SDK package. Wire the presigner here when a download surface needs
   * S3-backed presigned URLs.
   */
  async presignedReadUrl(_input: {
    bucket: string;
    key: string;
    ttlSeconds: number;
    filename?: string;
  }): Promise<string> {
    throw InternalError({
      code: 'presign_not_supported',
      detail:
        's3-object-storage: presignedReadUrl requires @aws-sdk/s3-request-presigner, which is not wired for this adapter',
    });
  }

  async delete(input: { bucket: string; key: string }): Promise<void> {
    try {
      await this.client.send(new DeleteObjectCommand({ Bucket: input.bucket, Key: input.key }));
      this.logger.log(
        {
          event: 'object_storage.s3.delete.ok',
          bucket: input.bucket,
          key: input.key,
        },
        'object_storage.s3.delete.ok',
      );
    } catch (err) {
      throw this.wrap('delete', input.bucket, input.key, err);
    }
  }

  /**
   * Map an AWS SDK error to the port's error contract (ProblemError),
   * logging ONLY bucket / key / operation / error code — never the
   * object body. A missing object becomes a 404 `object_not_found`
   * (matching the LocalFs adapter); everything else is a 500
   * `object_storage_error`.
   */
  private wrap(operation: string, bucket: string, key: string, err: unknown): Error {
    const e = err as {
      name?: string;
      Code?: string;
      code?: string;
      $metadata?: { httpStatusCode?: number };
    };
    const errorCode = e.name ?? e.Code ?? e.code ?? 'unknown_s3_error';
    const status = e.$metadata?.httpStatusCode;
    const notFound = errorCode === 'NoSuchKey' || errorCode === 'NotFound' || status === 404;

    this.logger.error(
      {
        event: `object_storage.s3.${operation}.err`,
        bucket,
        key,
        operation,
        errorCode,
        httpStatus: status,
      },
      `object_storage.s3.${operation}.err`,
    );

    if (notFound) {
      return NotFound({ code: 'object_not_found', detail: `${operation} ${errorCode}` });
    }
    return InternalError({
      code: 'object_storage_error',
      detail: `s3 ${operation} failed: ${errorCode}`,
    });
  }
}

/**
 * Read S3-object-storage config from environment. Returns `null` when no
 * warehouse bucket is configured — the signal the wiring uses to fall
 * back to the LocalFs adapter. NEVER throws on absence: object storage
 * degrades gracefully (the warehouse export job itself no-ops when its
 * bucket env is unset), so a missing config is a fallback, not a fatal
 * misconfiguration.
 *
 * Env vars:
 *   WAREHOUSE_S3_BUCKET     — presence GATES the S3 adapter. (The actual
 *                             bucket per `put()` call is supplied by the
 *                             caller; the warehouse job passes
 *                             WAREHOUSE_EXPORT_BUCKET. This var is the
 *                             "use S3" switch.)
 *   AWS_REGION              — region for the S3 client (optional; SDK
 *                             chain resolves it when unset).
 *   WAREHOUSE_S3_KMS_KEY_ID — customer-managed KMS key for SSE-KMS
 *                             (optional; SSE-S3 AES256 floor otherwise).
 */
export function loadS3ObjectStorageConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): S3ObjectStorageConfig | null {
  const bucket = env['WAREHOUSE_S3_BUCKET'];
  if (!bucket || bucket.trim() === '') {
    return null;
  }
  const region = env['AWS_REGION'];
  const kmsKeyId = env['WAREHOUSE_S3_KMS_KEY_ID'];
  return {
    ...(region ? { region } : {}),
    ...(kmsKeyId ? { kmsKeyId } : {}),
  };
}

/** Drain an AWS SDK v3 GetObject body (Node stream / Uint8Array / Web
 *  stream / string) into a Buffer. Mirrors the audit adapter's
 *  `readBodyToString`, returning a Buffer to match the port's `get`. */
async function readBodyToBuffer(body: unknown): Promise<Buffer> {
  if (body === null || body === undefined) return Buffer.alloc(0);
  if (typeof body === 'string') return Buffer.from(body);
  if (body instanceof Uint8Array) return Buffer.from(body);
  // Node Readable stream (common path in production).
  const maybeNodeStream = body as {
    [Symbol.asyncIterator]?: () => AsyncIterator<unknown>;
  };
  if (typeof maybeNodeStream[Symbol.asyncIterator] === 'function') {
    const chunks: Buffer[] = [];
    for await (const chunk of maybeNodeStream as AsyncIterable<unknown>) {
      if (chunk instanceof Uint8Array) {
        chunks.push(Buffer.from(chunk));
      } else if (typeof chunk === 'string') {
        chunks.push(Buffer.from(chunk));
      }
    }
    return Buffer.concat(chunks);
  }
  // Web ReadableStream — fall back to .arrayBuffer()/.text() if present.
  const maybeBlob = body as {
    arrayBuffer?: () => Promise<ArrayBuffer>;
    text?: () => Promise<string>;
  };
  if (typeof maybeBlob.arrayBuffer === 'function') {
    return Buffer.from(await maybeBlob.arrayBuffer());
  }
  if (typeof maybeBlob.text === 'function') {
    return Buffer.from(await maybeBlob.text());
  }
  throw InternalError({
    code: 'object_storage_error',
    detail: 's3 get: response body is not a stream / Uint8Array / string',
  });
}
