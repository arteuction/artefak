import { policy, prepareStorage } from './prepare-storage';

const refused = (httpStatusCode: number) => Object.assign(new Error('refused'), { $metadata: { httpStatusCode } });
const OPTIONS = { bucket: 'art', region: 'eu-central-1', origins: ['https://site.example'] };

/** A storage that answers each command with what `answers` has for it, otherwise with success. */
async function run(answers: Record<string, Error>, options = {}, lines: string[] = []) {
  const sent: { name: string; input: any }[] = [];
  const send = async (command: any) => {
    const name = command.constructor.name.replace('Command', '');
    sent.push({ name, input: command.input });
    if (answers[name]) throw answers[name];
    return {};
  };
  await prepareStorage(send, { ...OPTIONS, ...options }, (line) => lines.push(line));
  return { lines, input: (name: string) => sent.find((one) => one.name === name)?.input, writes: sent.map(({ name }) => name).filter((name) => /^(Put|Create)/.test(name)) };
}
const EMPTY = { GetBucketPolicy: refused(404), GetBucketCors: refused(404), GetBucketLifecycleConfiguration: refused(404) };

describe('prepare-storage', () => {
  it('makes a new bucket in which only the small copies are public', async () => {
    const { writes, input } = await run({ HeadBucket: refused(404), ...EMPTY });
    expect(writes).toEqual(['CreateBucket', 'PutPublicAccessBlock', 'PutBucketPolicy', 'PutBucketCors', 'PutBucketLifecycleConfiguration']);
    expect(input('CreateBucket').CreateBucketConfiguration).toEqual({ LocationConstraint: 'eu-central-1' });
    expect(input('PutPublicAccessBlock').PublicAccessBlockConfiguration).toEqual({ BlockPublicAcls: true, IgnorePublicAcls: true, BlockPublicPolicy: false, RestrictPublicBuckets: false });
    const { Statement } = JSON.parse(input('PutBucketPolicy').Policy);
    expect(Statement).toHaveLength(1);
    expect(Statement[0]).toMatchObject({ Action: 's3:GetObject', Resource: 'arn:aws:s3:::art/artworks/*/images/derivatives/*' });
    expect(input('PutBucketCors').CORSConfiguration.CORSRules).toEqual([expect.objectContaining({ AllowedOrigins: ['https://site.example'], AllowedMethods: ['PUT'] })]);
    expect(input('PutBucketLifecycleConfiguration').LifecycleConfiguration.Rules.map((rule: any) => rule.Filter.Prefix)).toEqual(['quarantine/', 'books/staging/']);
  });

  it('keeps the settings of a bucket that is in use, unless it is told to replace them', async () => {
    const kept = await run({});
    expect(kept.writes).toEqual([]);
    expect(kept.lines.filter((line) => line.includes('kept as it is'))).toHaveLength(3);
    expect((await run({}, { replace: true })).writes).toEqual(['PutPublicAccessBlock', 'PutBucketPolicy', 'PutBucketCors', 'PutBucketLifecycleConfiguration']);
  });

  it('stops at a bucket of somebody else', async () => {
    await expect(run({ HeadBucket: refused(403) })).rejects.toThrow('refused');
  });

  it('sets the rest when one setting fails, and says so at the end', async () => {
    const answers: Record<string, Error>[] = [{ PutBucketPolicy: refused(403) }, { PutBucketPolicy: refused(501) }, { GetBucketPolicy: refused(403) }];
    for (const answer of answers) {
      const lines: string[] = [];
      await expect(run({ ...EMPTY, ...answer }, {}, lines)).rejects.toThrow('Not set: Public reading of the small copies.');
      expect(lines.filter((line) => line.endsWith(': set.'))).toHaveLength(2);
    }
  });

  it('goes on where the storage does not have a setting', async () => {
    const { lines, writes } = await run({ HeadBucket: refused(404), ...EMPTY, PutPublicAccessBlock: refused(501), PutBucketCors: refused(501), GetBucketLifecycleConfiguration: refused(501) });
    expect(writes).toContain('PutBucketPolicy');
    expect(lines.filter((line) => line.includes('this storage does not have it'))).toHaveLength(3);
    expect(lines.join()).toContain('MINIO_API_CORS_ALLOW_ORIGIN');
  });

  it('writes the policy as text that a storage can read', () => expect(() => JSON.parse(policy('a-b.c'))).not.toThrow());
});
