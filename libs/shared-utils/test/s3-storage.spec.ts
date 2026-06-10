import { describe, expect, it } from 'vitest';
import { S3ObjectStorage } from '../src/s3-storage.js';

/**
 * The AWS SDK is an optional, lazily-imported dep that isn't installed in
 * the workspace. These tests inject a fake SDK + presigner via the private
 * memo fields so we can assert command shape (SSE, keys, disposition)
 * without real AWS or the package. The missing-SDK path is exercised
 * separately by leaving the fields unset.
 */

interface Capture {
  put: Record<string, unknown>[];
  get: Record<string, unknown>[];
  del: Record<string, unknown>[];
  presigned: object[];
}

function fakeStorage(getBody?: Uint8Array): {
  storage: S3ObjectStorage;
  cap: Capture;
} {
  const cap: Capture = { put: [], get: [], del: [], presigned: [] };

  class PutObjectCommand {
    constructor(public input: Record<string, unknown>) {
      cap.put.push(input);
    }
  }
  class GetObjectCommand {
    constructor(public input: Record<string, unknown>) {
      cap.get.push(input);
    }
  }
  class DeleteObjectCommand {
    constructor(public input: Record<string, unknown>) {
      cap.del.push(input);
    }
  }
  class S3Client {
    async send(): Promise<{
      Body?: { transformToByteArray(): Promise<Uint8Array> };
    }> {
      if (getBody) {
        return { Body: { transformToByteArray: async () => getBody } };
      }
      return {};
    }
  }

  const storage = new S3ObjectStorage({ region: 'us-east-1', kmsKeyId: 'cmk-1' });
  // Inject the lazily-loaded deps so load() short-circuits.
  Object.assign(storage as unknown as Record<string, unknown>, {
    sdk: { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand },
    presigner: {
      getSignedUrl: async (_c: unknown, command: object) => {
        cap.presigned.push(command);
        return 'https://signed.example/object?sig=x';
      },
    },
  });
  return { storage, cap };
}

describe('S3ObjectStorage', () => {
  it('reports storage backend id', () => {
    const { storage } = fakeStorage();
    expect(storage.storage).toBe('s3');
  });

  it('put encrypts with aws:kms and the pinned CMK', async () => {
    const { storage, cap } = fakeStorage();
    const res = await storage.put({
      bucket: 'docs',
      key: 'org-123/documents/abc.pdf',
      body: Buffer.from('pdf-bytes'),
      contentType: 'application/pdf',
      metadata: { sha256: 'deadbeef' },
    });
    expect(res).toEqual({
      key: 'org-123/documents/abc.pdf',
      storage: 's3',
      sizeBytes: 9,
    });
    expect(cap.put[0]).toMatchObject({
      Bucket: 'docs',
      Key: 'org-123/documents/abc.pdf',
      ContentType: 'application/pdf',
      ServerSideEncryption: 'aws:kms',
      SSEKMSKeyId: 'cmk-1',
      Metadata: { sha256: 'deadbeef' },
    });
  });

  it('get returns the object bytes as a Buffer', async () => {
    const { storage } = fakeStorage(new Uint8Array([1, 2, 3]));
    const buf = await storage.get({ bucket: 'docs', key: 'org-1/x.pdf' });
    expect(Buffer.isBuffer(buf)).toBe(true);
    expect([...buf]).toEqual([1, 2, 3]);
  });

  it('get throws NotFound (404) when the object has no body', async () => {
    const { storage } = fakeStorage();
    await expect(
      storage.get({ bucket: 'docs', key: 'org-1/missing.pdf' }),
    ).rejects.toMatchObject({ problem: { status: 404, code: 'object_not_found' } });
  });

  it('presignedReadUrl forces an attachment download with a sanitized filename', async () => {
    const { storage, cap } = fakeStorage();
    const url = await storage.presignedReadUrl({
      bucket: 'docs',
      key: 'org-1/x.pdf',
      ttlSeconds: 900,
      filename: 'bank"\r\nstatement.pdf',
    });
    expect(url).toContain('https://');
    expect(cap.presigned[0]).toMatchObject({
      input: {
        // The 3 unsafe chars (" \r \n) each map to one underscore.
        ResponseContentDisposition: 'attachment; filename="bank___statement.pdf"',
      },
    });
  });

  it('rejects empty, traversal, and absolute keys (cross-tenant defence)', async () => {
    const { storage } = fakeStorage();
    const base = { bucket: 'docs', body: Buffer.from('x'), contentType: 'text/plain' };
    await expect(storage.put({ ...base, key: '' })).rejects.toMatchObject({
      problem: { code: 'object_storage_invalid_key' },
    });
    await expect(
      storage.put({ ...base, key: 'org-1/../org-2/secret.pdf' }),
    ).rejects.toMatchObject({ problem: { code: 'object_storage_invalid_key' } });
    await expect(
      storage.get({ bucket: 'docs', key: '/etc/passwd' }),
    ).rejects.toMatchObject({ problem: { code: 'object_storage_invalid_key' } });
  });

  it('throws object_storage_sdk_missing when the AWS SDK is not installed', async () => {
    // No injected sdk → load() attempts the real dynamic import, which
    // is absent from the workspace, and must fail loud (not no-op).
    const storage = new S3ObjectStorage({ region: 'us-east-1' });
    await expect(
      storage.put({
        bucket: 'docs',
        key: 'org-1/x.pdf',
        body: Buffer.from('x'),
        contentType: 'text/plain',
      }),
    ).rejects.toMatchObject({ problem: { code: 'object_storage_sdk_missing', status: 500 } });
  });
});
