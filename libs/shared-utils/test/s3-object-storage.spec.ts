import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mockClient } from 'aws-sdk-client-mock';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { ProblemError } from '../src/problem.js';
import { S3ObjectStorage, loadS3ObjectStorageConfigFromEnv } from '../src/s3-object-storage.js';

/**
 * Acceptance (mirrors services/audit/test/s3-audit-worm.adapter.spec.ts):
 *   - put() sends PutObject with the right Bucket/Key/Body/ContentType,
 *     metadata round-trips, and SSE is ON — SSE-KMS with the configured
 *     key, or the SSE-S3 (AES256) floor when no key is set.
 *   - get() round-trips a stored body via GetObject.
 *   - An S3 failure is wrapped in the port's error contract
 *     (ProblemError) — never an unhandled SDK throw — and a missing
 *     object maps to a 404 object_not_found.
 *   - Object bodies are NEVER written to the logger.
 *   - loadS3ObjectStorageConfigFromEnv returns null when the bucket env
 *     is absent (the boundary the module uses to fall back to local-fs)
 *     and a populated config when present.
 */

const REGION = 'us-east-1';
const BUCKET = 'eaze-warehouse-export-test';
const KMS_KEY_ID = 'arn:aws:kms:us-east-1:111122223333:key/test-key';
const NDJSON = 'application/x-ndjson';

function buildAdapter(opts: { kmsKeyId?: string } = {}): {
  adapter: S3ObjectStorage;
  s3Mock: ReturnType<typeof mockClient>;
} {
  const client = new S3Client({ region: REGION });
  const s3Mock = mockClient(client);
  const adapter = new S3ObjectStorage({
    region: REGION,
    kmsKeyId: opts.kmsKeyId,
    client: client as unknown as S3Client,
  });
  return { adapter, s3Mock };
}

describe('S3ObjectStorage', () => {
  let envBackup: NodeJS.ProcessEnv;

  beforeEach(() => {
    envBackup = { ...process.env };
  });

  afterEach(() => {
    process.env = envBackup;
    vi.restoreAllMocks();
  });

  describe('put', () => {
    it('puts JSONL with the right bucket/key/body/content-type, metadata, and SSE-KMS when a key is configured', async () => {
      const { adapter, s3Mock } = buildAdapter({ kmsKeyId: KMS_KEY_ID });
      s3Mock.on(PutObjectCommand).resolves({ ETag: '"abc"' });

      const body = Buffer.from('{"a":1}\n{"b":2}\n', 'utf8');
      const result = await adapter.put({
        bucket: BUCKET,
        key: 'decision-events/v1/batch-001.jsonl',
        body,
        contentType: NDJSON,
        metadata: { rowCount: '2', schema: 'decision_events_v1' },
      });

      expect(result).toEqual({
        key: 'decision-events/v1/batch-001.jsonl',
        storage: 's3',
        sizeBytes: body.length,
      });

      const calls = s3Mock.commandCalls(PutObjectCommand);
      expect(calls).toHaveLength(1);
      const input = calls[0]!.args[0].input;
      expect(input.Bucket).toBe(BUCKET);
      expect(input.Key).toBe('decision-events/v1/batch-001.jsonl');
      expect(input.ContentType).toBe(NDJSON);
      expect(input.ServerSideEncryption).toBe('aws:kms');
      expect(input.SSEKMSKeyId).toBe(KMS_KEY_ID);
      expect(input.Metadata).toEqual({ rowCount: '2', schema: 'decision_events_v1' });
      // Body passed through verbatim.
      expect(Buffer.from(input.Body as Uint8Array)).toEqual(body);
    });

    it('falls back to the SSE-S3 AES256 floor (no KMS key id) when no key is configured', async () => {
      const { adapter, s3Mock } = buildAdapter();
      s3Mock.on(PutObjectCommand).resolves({ ETag: '"abc"' });

      await adapter.put({
        bucket: BUCKET,
        key: 'k.jsonl',
        body: Buffer.from('x'),
        contentType: NDJSON,
      });

      const input = s3Mock.commandCalls(PutObjectCommand)[0]!.args[0].input;
      expect(input.ServerSideEncryption).toBe('AES256');
      // No KMS key id on the AES256 path.
      expect(input.SSEKMSKeyId).toBeUndefined();
    });

    it('never writes the object body to the logger', async () => {
      const { adapter, s3Mock } = buildAdapter();
      s3Mock.on(PutObjectCommand).resolves({ ETag: '"abc"' });

      // Spy on every Logger method the adapter could plausibly use.
      const { Logger } = await import('@nestjs/common');
      const logSpy = vi.spyOn(Logger.prototype, 'log');
      const errSpy = vi.spyOn(Logger.prototype, 'error');

      const secretBody = 'SUPER_SECRET_FEATURE_VECTOR_PAYLOAD';
      await adapter.put({
        bucket: BUCKET,
        key: 'k.jsonl',
        body: Buffer.from(secretBody, 'utf8'),
        contentType: NDJSON,
      });

      const everythingLogged = [...logSpy.mock.calls, ...errSpy.mock.calls]
        .map((args) => JSON.stringify(args))
        .join('\n');
      expect(everythingLogged).not.toContain(secretBody);
    });

    it('wraps an S3 put failure in the port error contract (ProblemError), not an unhandled throw', async () => {
      const { adapter, s3Mock } = buildAdapter();
      const accessDenied = Object.assign(new Error('Access Denied'), {
        name: 'AccessDenied',
        $metadata: { httpStatusCode: 403 },
      });
      s3Mock.on(PutObjectCommand).rejects(accessDenied);

      const err = await adapter
        .put({ bucket: BUCKET, key: 'k.jsonl', body: Buffer.from('x'), contentType: NDJSON })
        .then(
          () => null,
          (e) => e,
        );
      expect(err).toBeInstanceOf(ProblemError);
      expect((err as ProblemError).problem.code).toBe('object_storage_error');
      expect((err as ProblemError).problem.status).toBe(500);
    });
  });

  describe('get', () => {
    it('round-trips a stored body via GetObject', async () => {
      const { adapter, s3Mock } = buildAdapter();
      const stored = Buffer.from('{"row":1}\n', 'utf8');
      s3Mock
        .on(GetObjectCommand, { Bucket: BUCKET, Key: 'k.jsonl' })
        .resolves({ Body: Readable.from([stored]) as never });

      const out = await adapter.get({ bucket: BUCKET, key: 'k.jsonl' });
      expect(out).toEqual(stored);
    });

    it('maps a missing object to a 404 object_not_found ProblemError', async () => {
      const { adapter, s3Mock } = buildAdapter();
      const noSuchKey = Object.assign(new Error('The specified key does not exist.'), {
        name: 'NoSuchKey',
        $metadata: { httpStatusCode: 404 },
      });
      s3Mock.on(GetObjectCommand).rejects(noSuchKey);

      const err = await adapter.get({ bucket: BUCKET, key: 'missing.jsonl' }).then(
        () => null,
        (e) => e,
      );
      expect(err).toBeInstanceOf(ProblemError);
      expect((err as ProblemError).problem.code).toBe('object_not_found');
      expect((err as ProblemError).problem.status).toBe(404);
    });
  });

  describe('delete', () => {
    it('sends DeleteObject for the bucket/key', async () => {
      const { adapter, s3Mock } = buildAdapter();
      s3Mock.on(DeleteObjectCommand).resolves({});

      await adapter.delete({ bucket: BUCKET, key: 'k.jsonl' });

      const calls = s3Mock.commandCalls(DeleteObjectCommand);
      expect(calls).toHaveLength(1);
      expect(calls[0]!.args[0].input).toMatchObject({ Bucket: BUCKET, Key: 'k.jsonl' });
    });
  });

  describe('presignedReadUrl', () => {
    it('throws a typed ProblemError (presigner not wired) rather than crashing', async () => {
      const { adapter } = buildAdapter();
      const err = await adapter
        .presignedReadUrl({ bucket: BUCKET, key: 'k.jsonl', ttlSeconds: 60 })
        .then(
          () => null,
          (e) => e,
        );
      expect(err).toBeInstanceOf(ProblemError);
      expect((err as ProblemError).problem.code).toBe('presign_not_supported');
    });
  });

  describe('loadS3ObjectStorageConfigFromEnv', () => {
    it('returns null when WAREHOUSE_S3_BUCKET is absent (module falls back to local-fs)', () => {
      expect(loadS3ObjectStorageConfigFromEnv({})).toBeNull();
      expect(loadS3ObjectStorageConfigFromEnv({ WAREHOUSE_S3_BUCKET: '   ' })).toBeNull();
    });

    it('returns region + kms config when the bucket env is present', () => {
      const cfg = loadS3ObjectStorageConfigFromEnv({
        WAREHOUSE_S3_BUCKET: BUCKET,
        AWS_REGION: REGION,
        WAREHOUSE_S3_KMS_KEY_ID: KMS_KEY_ID,
      });
      expect(cfg).toEqual({ region: REGION, kmsKeyId: KMS_KEY_ID });
    });

    it('returns an empty config (no region/kms) when only the bucket is set', () => {
      const cfg = loadS3ObjectStorageConfigFromEnv({ WAREHOUSE_S3_BUCKET: BUCKET });
      expect(cfg).toEqual({});
    });
  });
});
