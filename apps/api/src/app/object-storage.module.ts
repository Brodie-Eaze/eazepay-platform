import { Global, Module, type Provider } from '@nestjs/common';
import {
  LocalFsObjectStorage,
  OBJECT_STORAGE,
  S3ObjectStorage,
  loadS3ObjectStorageConfigFromEnv,
  type ObjectStorage,
} from '@eazepay/shared-utils';
import { loadEnv } from '../config/env.js';

const env = loadEnv();

/**
 * Selection logic (kept deliberately simple — documented here so the
 * "why" is one place):
 *
 *   1. S3 first. If `WAREHOUSE_S3_BUCKET` is set (the "use S3" switch),
 *      OR the operator pinned `OBJECT_STORAGE=s3`, build the S3 adapter.
 *      Credentials come from the default AWS credential chain (IAM role
 *      in prod, env keys in dev); region from AWS_REGION; SSE-KMS when
 *      WAREHOUSE_S3_KMS_KEY_ID is set, else the SSE-S3 AES256 floor.
 *
 *   2. Otherwise local-fs (dev). In production local-fs is refused
 *      ONLY when the operator explicitly asked for it
 *      (OBJECT_STORAGE=local-fs) — that's a misconfiguration. We do NOT
 *      hard-fail prod merely because S3 isn't configured: the warehouse
 *      export job itself no-ops when its bucket env is unset, and other
 *      object-storage callers degrade to local-fs gracefully. This keeps
 *      the platform bootable without forcing every deploy to provision a
 *      bucket before any object-storage feature is switched on.
 */
function buildObjectStorage(): ObjectStorage {
  const s3Config = loadS3ObjectStorageConfigFromEnv(process.env);
  const wantS3 = s3Config !== null || env.OBJECT_STORAGE === 's3';

  if (wantS3) {
    // When OBJECT_STORAGE=s3 was pinned but no WAREHOUSE_S3_BUCKET is
    // present, build with region/KMS from env (s3Config may be null →
    // default chain resolves region). The per-call bucket is supplied
    // by the caller (e.g. the warehouse job's WAREHOUSE_EXPORT_BUCKET).
    return new S3ObjectStorage(s3Config ?? {});
  }

  if (env.NODE_ENV === 'production') {
    throw new Error(
      'OBJECT_STORAGE=local-fs is dev-only — set WAREHOUSE_S3_BUCKET (or OBJECT_STORAGE=s3) to wire S3 in production.',
    );
  }
  return new LocalFsObjectStorage(
    env.LOCAL_FS_STORAGE_ROOT,
    env.LOCAL_FS_STORAGE_SIGNING_SECRET,
    env.LOCAL_FS_STORAGE_PUBLIC_URL,
  );
}

const storageProvider: Provider = {
  provide: OBJECT_STORAGE,
  useFactory: (): ObjectStorage => buildObjectStorage(),
};

@Global()
@Module({
  providers: [storageProvider],
  exports: [OBJECT_STORAGE],
})
export class ObjectStorageModule {}
