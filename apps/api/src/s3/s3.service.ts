import { Injectable, ServiceUnavailableException, UnprocessableEntityException } from '@nestjs/common';
import { createHash } from 'crypto';
import type { Readable } from 'stream';
import { S3Client, PutObjectCommand, GetObjectCommand, CopyObjectCommand, DeleteObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

@Injectable()
export class S3Service {
  private readonly configured: S3Client;
  readonly bucket: string;
  readonly enabled: boolean;
  private readonly waitMs = 60_000;

  constructor() {
    this.bucket = process.env.AWS_S3_BUCKET ?? '';
    this.enabled = !!(
      process.env.AWS_REGION &&
      process.env.AWS_S3_BUCKET &&
      (process.env.AWS_ACCESS_KEY_ID || process.env.AWS_ROLE_ARN)
    );

    this.configured = new S3Client({
      region: process.env.AWS_REGION ?? 'eu-central-1',
      // Otherwise an upload address holds the checksum of an empty file, and the storage can refuse every real one.
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
      forcePathStyle: process.env.AWS_USE_PATH_STYLE_ENDPOINT === 'true', // MinIO and similar storages
      ...(process.env.AWS_ENDPOINT_URL ? { endpoint: process.env.AWS_ENDPOINT_URL } : {}),
    });
  }

  private get client(): S3Client {
    if (!this.enabled) throw new ServiceUnavailableException('File storage is not configured.');
    return this.configured;
  }

  /** Address to upload one file. The storage refuses a file of another size or type. */
  async presignUpload(key: string, contentType: string, size: number, expiresIn = 3600): Promise<string> {
    const command = new PutObjectCommand({ Bucket: this.bucket, Key: key, ContentType: contentType, ContentLength: size });
    return getSignedUrl(this.client, command, { expiresIn, signableHeaders: new Set(['host', 'content-type', 'content-length']) });
  }

  async presignDownload(key: string, expiresIn = 3600): Promise<string> {
    return getSignedUrl(this.client, new GetObjectCommand({ Bucket: this.bucket, Key: key }), { expiresIn });
  }

  /** A storage can keep a connection open and say nothing. Nobody may wait for that forever. */
  private async limited<T>(ms: number, work: (options: { abortSignal: AbortSignal }) => Promise<T>): Promise<T> {
    const abortSignal = AbortSignal.timeout(ms);
    try {
      return await work({ abortSignal });
    } catch (err) {
      if (abortSignal.aborted) throw new ServiceUnavailableException('The file storage does not answer. Please try again later.', { cause: err });
      throw err;
    }
  }

  private async open(key: string, options: { abortSignal: AbortSignal }) {
    try {
      return await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }), options);
    } catch (err: any) {
      if (err?.name === 'NoSuchKey' || err?.$metadata?.httpStatusCode === 404) return null;
      throw err;
    }
  }

  /** A whole object, or null when there is none. */
  async read(key: string, maxBytes: number): Promise<Buffer | null> {
    return this.limited(this.waitMs, async (options) => {
      const object = await this.open(key, options);
      if (!object) return null;
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of object.Body as Readable) {
        size += chunk.length;
        if (size > maxBytes) throw new UnprocessableEntityException(`The file is larger than ${Math.floor(maxBytes / 1024 / 1024)} MB.`);
        chunks.push(chunk);
      }
      return Buffer.concat(chunks);
    });
  }

  async write(key: string, bytes: Buffer, contentType: string, cacheControl?: string): Promise<void> {
    const command = new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: bytes, ContentType: contentType, CacheControl: cacheControl });
    await this.limited(this.waitMs, (options) => this.client.send(command, options));
  }

  /** Size, SHA-256 and version of a stored object, or null when there is none. Reads it as a stream. */
  async inspect(key: string, maxBytes: number): Promise<{ size: number; sha256: string; etag: string } | null> {
    return this.limited(10 * this.waitMs, async (options) => { // books are much larger than pictures
      const object = await this.open(key, options);
      if (!object) return null;
      const hash = createHash('sha256');
      let size = 0;
      for await (const chunk of object.Body as Readable) {
        size += chunk.length;
        if (size > maxBytes) break; // the caller compares the size and refuses the file
        hash.update(chunk);
      }
      return { size, sha256: hash.digest('hex'), etag: object.ETag ?? '' };
    });
  }

  /** Copies an object, only if it is still the version with this ETag. */
  async copy(fromKey: string, toKey: string, etag: string): Promise<void> {
    const command = new CopyObjectCommand({
      Bucket: this.bucket, Key: toKey, CopySource: `${this.bucket}/${encodeURI(fromKey)}`, CopySourceIfMatch: etag,
    });
    await this.limited(10 * this.waitMs, (options) => this.client.send(command, options));
  }

  async remove(key: string): Promise<void> {
    await this.limited(this.waitMs, (options) => this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }), options));
  }
}
