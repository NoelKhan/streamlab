import { createReadStream, createWriteStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import type { Readable } from 'node:stream';
import {
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import type { Config } from './config.js';

/** `uploads` is the private bucket for raw sources, `media` the anonymous-read output bucket. */
export type BucketName = 'uploads' | 'media';

export interface PresignedPut {
  url: string;
  headers: Record<string, string>;
}

export interface Storage {
  ping(): Promise<boolean>;
  /** URL the browser PUTs the source to; signed for exactly `contentLength` bytes. */
  presignPut(
    bucket: BucketName,
    key: string,
    contentLength: number,
    ttlSec?: number,
  ): Promise<PresignedPut>;
  head(bucket: BucketName, key: string): Promise<{ size: number } | null>;
  putFile(bucket: BucketName, key: string, path: string, contentType: string): Promise<void>;
  getToFile(bucket: BucketName, key: string, path: string): Promise<void>;
  /** Deletes every object whose key starts with `prefix`. */
  deletePrefix(bucket: BucketName, prefix: string): Promise<void>;
  /** Public URL of an object in the media bucket. */
  publicUrl(key: string): string;
}

/**
 * Lifetime of a presigned upload PUT. S3 checks the signature when the request starts, so a
 * running upload is not cut off at expiry; 15 min is ample to start one (a 2 GB file at
 * 10 Mbps takes about 27 min to send) and keeps a leaked or stale URL from outliving the
 * upload by much.
 */
export const UPLOAD_URL_TTL_S = 900;

export function sourceKey(videoId: string): string {
  return `${videoId}/source`;
}

export function mediaPrefix(videoId: string): string {
  return `videos/${videoId}/`;
}

function isNotFound(err: unknown): boolean {
  const e = err as { name?: string; $metadata?: { httpStatusCode?: number } };
  return e.name === 'NotFound' || e.name === 'NoSuchKey' || e.$metadata?.httpStatusCode === 404;
}

export function createStorage(cfg: Config): Storage {
  const { s3 } = cfg;
  const base = {
    region: s3.region,
    forcePathStyle: true,
    // the SDK would otherwise sign a CRC32 of an empty body into presigned PUT URLs
    requestChecksumCalculation: 'WHEN_REQUIRED' as const,
    responseChecksumValidation: 'WHEN_REQUIRED' as const,
    credentials: { accessKeyId: s3.accessKey, secretAccessKey: s3.secretKey },
  };
  const client = new S3Client({ ...base, endpoint: s3.endpoint });
  // presigned URLs must be signed for the host the browser will call
  const signer = new S3Client({ ...base, endpoint: s3.publicUrl });
  const bucketOf = (b: BucketName): string => (b === 'uploads' ? s3.uploadsBucket : s3.mediaBucket);

  return {
    async ping() {
      await Promise.all(
        [s3.uploadsBucket, s3.mediaBucket].map((Bucket) =>
          client.send(new HeadBucketCommand({ Bucket })),
        ),
      );
      return true;
    },

    async presignPut(bucket, key, contentLength, ttlSec = UPLOAD_URL_TTL_S) {
      const url = await getSignedUrl(
        signer,
        new PutObjectCommand({
          Bucket: bucketOf(bucket),
          Key: key,
          ContentLength: contentLength,
        }),
        { expiresIn: ttlSec },
      );
      return { url, headers: {} };
    },

    async head(bucket, key) {
      try {
        const out = await client.send(
          new HeadObjectCommand({ Bucket: bucketOf(bucket), Key: key }),
        );
        return { size: out.ContentLength ?? 0 };
      } catch (err) {
        if (isNotFound(err)) return null;
        throw err;
      }
    },

    async putFile(bucket, key, path, contentType) {
      const { size } = await stat(path);
      await client.send(
        new PutObjectCommand({
          Bucket: bucketOf(bucket),
          Key: key,
          Body: createReadStream(path),
          ContentLength: size,
          ContentType: contentType,
        }),
      );
    },

    async getToFile(bucket, key, path) {
      const out = await client.send(new GetObjectCommand({ Bucket: bucketOf(bucket), Key: key }));
      await pipeline(out.Body as Readable, createWriteStream(path));
    },

    async deletePrefix(bucket, prefix) {
      const Bucket = bucketOf(bucket);
      let token: string | undefined;
      do {
        const page = await client.send(
          new ListObjectsV2Command({ Bucket, Prefix: prefix, ContinuationToken: token }),
        );
        const keys = (page.Contents ?? []).flatMap((o) => (o.Key ? [{ Key: o.Key }] : []));
        if (keys.length > 0) {
          const res = await client.send(
            new DeleteObjectsCommand({ Bucket, Delete: { Objects: keys, Quiet: true } }),
          );
          if (res.Errors && res.Errors.length > 0) {
            throw new Error(`failed to delete ${res.Errors.length} objects under ${prefix}`);
          }
        }
        token = page.IsTruncated ? page.NextContinuationToken : undefined;
      } while (token);
    },

    publicUrl(key) {
      return `${s3.publicUrl}/${s3.mediaBucket}/${key}`;
    },
  };
}
