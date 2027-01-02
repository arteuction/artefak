/**
 * Creates the bucket for images and books, if it is missing, and gives it the settings of S3_SECURITY_VALIDATION.md.
 *
 *   node dist/commands/prepare-storage.js              keeps settings that are already there, and says so
 *   node dist/commands/prepare-storage.js --replace    puts these settings in their place
 *
 * Reads AWS_S3_BUCKET, AWS_REGION, AWS_ENDPOINT_URL, AWS_USE_PATH_STYLE_ENDPOINT, the keys, and CORS_ORIGINS.
 */
import {
  CreateBucketCommand, GetBucketCorsCommand, GetBucketLifecycleConfigurationCommand, GetBucketPolicyCommand, HeadBucketCommand,
  PutBucketCorsCommand, PutBucketLifecycleConfigurationCommand, PutBucketPolicyCommand, PutPublicAccessBlockCommand, S3Client,
} from '@aws-sdk/client-s3';

type Send = (command: any) => Promise<any>;

/** Only the small copies are public. Originals, uploads that nobody checked yet, and books stay private. */
export const policy = (bucket: string) => JSON.stringify({
  Version: '2012-10-17',
  Statement: [{ Sid: 'PublicCopiesOfImages', Effect: 'Allow', Principal: '*', Action: 's3:GetObject', Resource: `arn:aws:s3:::${bucket}/artworks/*/images/derivatives/*` }],
});

const status = (error: any): number | undefined => error?.$metadata?.httpStatusCode;

export async function prepareStorage(
  send: Send, { bucket, region, origins, replace = false }: { bucket: string; region: string; origins: string[]; replace?: boolean }, say: (line: string) => void,
): Promise<void> {
  const Bucket = bucket;
  let created = false;
  try {
    await send(new HeadBucketCommand({ Bucket }));
    say(`The bucket "${bucket}" exists.`);
  } catch (error) {
    if (status(error) !== 404) throw error; // for example 403: it belongs to somebody else
    await send(new CreateBucketCommand({ Bucket, ...(region !== 'us-east-1' && { CreateBucketConfiguration: { LocationConstraint: region as any } }) }));
    created = true;
    say(`The bucket "${bucket}" was created.`);
  }

  /** `without`: what it means when the storage does not have this setting (501). A setting that fails does not stop the others. */
  const failed: string[] = [];
  const setting = async (name: string, read: any, write: any, without?: string) => {
    try {
      if (read && !replace) {
        const there = await send(read).then(() => true, (error) => { if (status(error) === 404) return false; throw error; });
        if (there) return say(`${name}: kept as it is. Compare it with S3_SECURITY_VALIDATION.md, or use --replace.`);
      }
      await send(write);
      say(`${name}: set.`);
    } catch (error) {
      if (without && status(error) === 501) return say(`${name}: this storage does not have it. ${without}`);
      failed.push(name);
      say(`${name}: FAILED, ${(error as Error).name}: ${(error as Error).message}`);
    }
  };
  // Amazon refuses every public policy until these two are off. Public ACLs stay blocked.
  if (created || replace) await setting('Allowing a public policy', null, new PutPublicAccessBlockCommand({
    Bucket, PublicAccessBlockConfiguration: { BlockPublicAcls: true, IgnorePublicAcls: true, BlockPublicPolicy: false, RestrictPublicBuckets: false },
  }), 'It does not need it.');
  await setting('Public reading of the small copies', new GetBucketPolicyCommand({ Bucket }), new PutBucketPolicyCommand({ Bucket, Policy: policy(bucket) }));
  await setting('Uploads from the website', new GetBucketCorsCommand({ Bucket }), new PutBucketCorsCommand({
    Bucket, CORSConfiguration: { CORSRules: [{ AllowedOrigins: origins, AllowedMethods: ['PUT'], AllowedHeaders: ['content-type'], MaxAgeSeconds: 3600 }] },
  }), 'Allow the address of the website in the settings of the storage itself (MinIO: MINIO_API_CORS_ALLOW_ORIGIN).');
  await setting('Deleting uploads that nobody confirmed', new GetBucketLifecycleConfigurationCommand({ Bucket }), new PutBucketLifecycleConfigurationCommand({
    Bucket, LifecycleConfiguration: { Rules: ['quarantine/', 'books/staging/'].map((Prefix) => ({ ID: `old-${Prefix.replace(/\W+/g, '-')}`, Status: 'Enabled', Filter: { Prefix }, Expiration: { Days: 1 } })) },
  }), 'Delete old files in quarantine/ and books/staging/ in another way.');
  if (failed.length) throw new Error(`Not set: ${failed.join(', ')}. See S3_SECURITY_VALIDATION.md.`);
}

async function main(): Promise<void> {
  const { AWS_S3_BUCKET: bucket, AWS_REGION: region, AWS_ENDPOINT_URL: endpoint, AWS_USE_PATH_STYLE_ENDPOINT, CORS_ORIGINS } = process.env;
  const origins = (CORS_ORIGINS ?? '').split(',').map((origin) => origin.trim()).filter(Boolean);
  if (!bucket || !region || origins.length === 0) throw new Error('Set AWS_S3_BUCKET, AWS_REGION and CORS_ORIGINS (the address of the website) first.');
  // More attempts than usual: in a new installation the storage may still be starting.
  const client = new S3Client({ region, maxAttempts: 10, forcePathStyle: AWS_USE_PATH_STYLE_ENDPOINT === 'true', ...(endpoint ? { endpoint } : {}) });
  await prepareStorage((command) => client.send(command), { bucket, region, origins, replace: process.argv.includes('--replace') }, console.log);
}

if (/prepare-storage(\.js)?$/.test(process.argv[1] ?? '')) main().catch((error: Error) => { console.error(`${error.name}: ${error.message}`); process.exitCode = 1; });
