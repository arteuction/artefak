import { Injectable, Logger } from '@nestjs/common';
import { createHash } from 'crypto';
import type { Readable } from 'stream';
import { S3Client, PutObjectCommand, GetObjectCommand, CopyObjectCommand, DeleteObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

@Injectable()
export class S3Service {
  private readonly logger = new Logger(S3Service.name);
  private readonly client: S3Client;
  readonly bucket: string;
  readonly enabled: boolean;

  constructor() {
    this.bucket = process.env.AWS_S3_BUCKET ?? '';
    this.enabled = !!(
      process.env.AWS_REGION &&
      process.env.AWS_S3_BUCKET &&
      (process.env.AWS_ACCESS_KEY_ID || process.env.AWS_ROLE_ARN)
    );

    this.client = new S3Client({
      region: process.env.AWS_REGION ?? 'eu-central-1',
      ...(process.env.AWS_ENDPOINT_URL ? { endpoint: process.env.AWS_ENDPOINT_URL } : {}),
    });
  }

  async presignUpload(key: string, contentType: string, expiresIn = 3600): Promise<string> {
    const cmd = new PutObjectCommand({ Bucket: this.bucket, Key: key, ContentType: contentType });
    return getSignedUrl(this.client, cmd, { expiresIn });
  }

  async presignDownload(key: string, expiresIn = 3600): Promise<string> {
    const cmd = new GetObjectCommand({ Bucket: this.bucket, Key: key });
    return getSignedUrl(this.client, cmd, { expiresIn });
  }

  /** Size, SHA-256 and version of a stored object, or null when there is none. Reads it as a stream. */
  async inspect(key: string, maxBytes: number): Promise<{ size: number; sha256: string; etag: string } | null> {
    let object;
    try {
      object = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
    } catch (err: any) {
      if (err?.name === 'NoSuchKey' || err?.$metadata?.httpStatusCode === 404) return null;
      throw err;
    }
    const hash = createHash('sha256');
    let size = 0;
    for await (const chunk of object.Body as Readable) {
      size += chunk.length;
      if (size > maxBytes) break; // the caller compares the size and refuses the file
      hash.update(chunk);
    }
    return { size, sha256: hash.digest('hex'), etag: object.ETag ?? '' };
  }

  /** Copies an object, only if it is still the version with this ETag. */
  async copy(fromKey: string, toKey: string, etag: string): Promise<void> {
    await this.client.send(new CopyObjectCommand({
      Bucket: this.bucket, Key: toKey, CopySource: `${this.bucket}/${encodeURI(fromKey)}`, CopySourceIfMatch: etag,
    }));
  }

  async remove(key: string): Promise<void> {
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
  }

  /** Stub URL used when S3 credentials are not configured (dev / test). */
  stubUploadUrl(key: string): string {
    return `https://stub-s3.local/presign?key=${encodeURIComponent(key)}`;
  }

  stubDownloadUrl(key: string): string {
    return `https://stub-s3.local/download?key=${encodeURIComponent(key)}`;
  }
}
