import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { lastValueFrom, of } from 'rxjs';
import { PrismaService } from '../prisma.service';
import { ArtworkService } from '../artwork/artwork.service';
import { ActorInterceptor, logged, loggedCreate } from './activity-log';

describe('Activity log', () => {
  // A change that does not go through logged() would be missing from the log without anybody noticing.
  it('no code writes to a logged model directly', () => {
    const files = readdirSync('src', { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.ts') && !f.endsWith('.spec.ts'));
    expect(files.length).toBeGreaterThan(100);
    const direct = files.flatMap((file) => {
      const code = readFileSync(join('src', file), 'utf8');
      return [...code.matchAll(/\.(artworks|art_lots|auction|galleries)\.(create|update|upsert|delete)\w*\(|(INSERT INTO|UPDATE|DELETE FROM) (artworks|art_lots|auctions|galleries)\b/g)]
        .filter((match) => !/logged(Create)?\([^;]{0,60}=> tx$|logged\([^;]{0,60}=> \{\s+const auction = await tx$/.test(code.slice(Math.max(0, match.index - 160), match.index)))
        .map((match) => `${file}: ${match[0]}`);
    });
    expect(direct).toEqual([]);
  });
});

const describeWithDb = process.env.DATABASE_URL ? describe : describe.skip;
const P = 'activity'; // prefix of every row this suite creates

describeWithDb('Activity log on MariaDB', () => {
  let db: PrismaService; let user: bigint;
  const by = <T>(id: number | null, work: () => Promise<T>) => {
    const request = { getType: () => 'http', switchToHttp: () => ({ getRequest: () => (id === null ? {} : { user: { id } }) }) };
    return lastValueFrom(new ActorInterceptor().intercept(request as any, { handle: () => of(null) })).then(() =>
      new Promise<T>((resolve, reject) => new ActorInterceptor().intercept(request as any, { handle: () => { work().then(resolve, reject); return of(null); } }).subscribe()));
  };
  const entries = async (id: bigint, type = 'Artwork') => (await db.activity_log.findMany({ where: { subject_type: `App\\Models\\${type}`, subject_id: id }, orderBy: { id: 'asc' } }))
    .map((e) => ({ ...e, attribute_changes: JSON.parse(e.attribute_changes!) }));

  async function cleanup() {
    const users = `(SELECT id FROM users WHERE email LIKE '${P}-%')`;
    for (const sql of [
      `DELETE l FROM activity_log l JOIN artworks a ON a.id = l.subject_id WHERE l.subject_type LIKE '%Artwork' AND a.user_id IN ${users}`,
      `DELETE l FROM activity_log l JOIN auctions a ON a.id = l.subject_id WHERE l.subject_type LIKE '%Auction' AND a.slug LIKE '${P}-%'`,
      `DELETE FROM artworks WHERE user_id IN ${users}`, `DELETE FROM auctions WHERE slug LIKE '${P}-%'`, `DELETE FROM users WHERE email LIKE '${P}-%'`,
    ]) await db.$executeRawUnsafe(sql);
  }
  beforeAll(async () => {
    db = new PrismaService();
    await db.$connect();
    const [{ name }] = await db.$queryRaw<[{ name: string }]>`SELECT DATABASE() AS name`;
    if (name !== 'arteuction_test') throw new Error(`Refusing to write to database "${name}"`);
    await cleanup();
    user = (await db.user.create({ data: { name: 'Ana', email: `${P}-ana@test.invalid`, password: 'x', role: 'artist' } as any })).id;
  }, 60_000);
  afterAll(async () => { await cleanup(); await db.$disconnect(); }, 60_000);

  it('keeps who changed what, in the format of Laravel', async () => {
    const artworks = new ArtworkService(db);
    const { id } = await by(Number(user), () => artworks.createArtwork(Number(user), { title: 'Sea', medium: 'painting' }));
    const { slug } = await db.artworks.findUniqueOrThrow({ where: { id } });
    await by(Number(user), () => artworks.updateArtwork(String(id), Number(user), 'artist', { title: 'The sea', description: 'Oil' }));
    await by(Number(user), () => artworks.updateArtwork(String(id), Number(user), 'artist', { resale_royalty_bps: 300 })); // no logged field
    expect(await entries(id)).toMatchObject([
      {
        log_name: 'artwork', description: 'created', event: 'created', subject_type: 'App\\Models\\Artwork', causer_type: 'App\\Models\\User', causer_id: user, properties: '[]',
        attribute_changes: { attributes: { title: 'Sea', slug, medium: 'painting', status: 'draft', primary_image_status: null, description: null, dimensions: null, year_created: null, primary_image_key: null } },
      },
      { description: 'updated', event: 'updated', causer_id: user, attribute_changes: { attributes: { title: 'The sea', description: 'Oil' }, old: { title: 'Sea', description: null } } },
    ]);
  });

  it('has nobody for a job, and writes dates as Laravel does', async () => {
    const data = { title: 'A', slug: `${P}-1`, status: 'draft' as const, starts_at: new Date('2027-01-01T10:00:00Z'), ends_at: new Date('2027-01-02T10:00:00Z') };
    const { id } = await loggedCreate(db, 'auction', (tx) => tx.auction.create({ data }));
    await logged(db, 'auction', id, (tx) => tx.auction.update({ where: { id }, data: { ends_at: new Date('2027-01-03T10:00:00Z') } }));
    const [, change] = await entries(id, 'Auction');
    expect(change).toMatchObject({ causer_type: null, causer_id: null, attribute_changes: { attributes: { ends_at: '2027-01-03T10:00:00.000000Z' }, old: { ends_at: '2027-01-02T10:00:00.000000Z' } } });
  });

  it('a change that somebody else saves at the same moment is not logged twice', async () => {
    const artworks = new ArtworkService(db);
    const { id } = await db.artworks.create({ data: { user_id: user, title: 'Wood', slug: `${P}-wood`, medium: 'sculpture', status: 'listed' } as any });
    let edit!: Promise<unknown>;
    await db.$transaction(async (tx) => {
      await tx.artworks.findUnique({ where: { id } });
      await db.artworks.update({ where: { id }, data: { medium: 'mixed' } }); // not in the entry of the sale
      await logged(tx, 'artworks', id, () => tx.artworks.update({ where: { id }, data: { status: 'sold' } }));
      edit = by(Number(user), () => artworks.updateArtwork(String(id), Number(user), 'artist', { title: 'Old wood' }));
      await new Promise((done) => setTimeout(done, 500)); // the edit waits for the sale
    }, { isolationLevel: 'ReadCommitted', timeout: 20_000 });
    await edit;
    expect((await entries(id)).map((entry) => [entry.causer_id, entry.attribute_changes])).toEqual([
      [null, { attributes: { status: 'sold' }, old: { status: 'listed' } }],
      [user, { attributes: { title: 'Old wood' }, old: { title: 'Wood' } }],
    ]);
  });

  it('a change that fails leaves no entry, also inside a larger transaction', async () => {
    const { id } = await db.artworks.create({ data: { user_id: user, title: 'Stone', slug: `${P}-stone`, medium: 'sculpture', status: 'draft' } as any });
    await expect(db.$transaction(async (tx) => {
      await logged(tx, 'artworks', id, () => tx.artworks.update({ where: { id }, data: { status: 'listed' } }));
      expect(await tx.activity_log.count({ where: { subject_type: 'App\\Models\\Artwork', subject_id: id } })).toBe(1);
      throw new Error('stop');
    })).rejects.toThrow('stop');
    expect(await entries(id)).toEqual([]);
  });
});
