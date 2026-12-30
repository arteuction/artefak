/**
 * The import of artworks from a CSV file, on a real MariaDB.
 *
 * Requires DATABASE_URL pointing to a migrated database named exactly arteuction_test.
 */
import { PrismaService } from '../prisma.service';
import { importArtworks, parseCsv } from './import-artworks';

describe('CSV', () => {
  it('reads quotes, separators and line ends inside a cell, and files of Excel', () => {
    expect(parseCsv('a,b\r\n"x, ""y""\nz", w \n\nlast,')).toEqual([['a', 'b'], ['x, "y"\nz', 'w'], [''], ['last', '']]);
    expect(parseCsv('title;artist_email\nМоре, вятър;a@b.bg\n')).toEqual([['title', 'artist_email'], ['Море, вятър', 'a@b.bg']]);
    expect(parseCsv('')).toEqual([]);
    expect(parseCsv(`a\n"${'long "" text\n'.repeat(50_000)}"`)[1][0]).toHaveLength(600_000 - 1);
    for (const wrong of ['a\n"open', 'a\nx"y"', 'a\n"x"y']) expect(() => parseCsv(wrong)).toThrow('Row 2: a quote');
  });
});

const describeWithDb = process.env.DATABASE_URL ? describe : describe.skip;
const P = 'csvdb'; // prefix of every row this suite creates

describeWithDb('Import of artworks, on MariaDB', () => {
  let db: PrismaService; let artist: bigint;
  const works = () => db.artworks.findMany({ where: { user_id: artist }, orderBy: { id: 'asc' } });
  const logs = () => db.activity_log.count({ where: { subject_type: 'App\\Models\\Artwork', attribute_changes: { contains: P } } });

  async function cleanup() {
    for (const sql of [
      `DELETE FROM activity_log WHERE attribute_changes LIKE '%${P}%'`,
      `DELETE FROM artworks WHERE user_id IN (SELECT id FROM users WHERE email LIKE '${P}-%')`, `DELETE FROM users WHERE email LIKE '${P}-%'`,
    ]) await db.$executeRawUnsafe(sql);
  }

  beforeAll(async () => {
    db = new PrismaService();
    await db.$connect();
    const [{ name }] = await db.$queryRaw<[{ name: string }]>`SELECT DATABASE() AS name`;
    if (name !== 'arteuction_test') throw new Error(`Refusing to write to database "${name}"`);
    await cleanup();
    for (const role of ['artist', 'buyer'] as const) {
      const { id } = await db.user.create({ data: { name: role, email: `${P}-${role}@test.invalid`, password: 'x', role } as any });
      if (role === 'artist') artist = id;
    }
  }, 60_000);

  afterAll(async () => { await cleanup(); await db.$disconnect(); }, 60_000);

  const GOOD = `\uFEFFtitle,artist_email,medium,year_created,is_original,edition_number,edition_total,provenance,slug,country
"${P} Море, буря",${P}-ARTIST@test.invalid,painting,2001,не,2,10,Частна колекция,,BG
${P} second,${P}-artist@test.invalid,,,,,,,${P}-second,
,,,,,,,,,
`;

  it('a dry run and a file with a mistake write nothing', async () => {
    expect(await importArtworks(db, GOOD, { dryRun: true })).toEqual({ works: 2, ignored: ['country'], errors: [] });
    const { errors } = await importArtworks(db, `${GOOD}x,${P}-buyer@test.invalid
,${P}-artist@test.invalid
x,${P}-artist@test.invalid,oil
x,${P}-artist@test.invalid,,20O1
x,${P}-artist@test.invalid,,,maybe
x,${P}-artist@test.invalid,,,,5,4
x,${P}-artist@test.invalid,,,,,,,${P}-second
x,${P}-artist@test.invalid,,,,,,,Not A Slug
x,${P}-artist@test.invalid,,,,,,,,BG,extra
`);
    expect(errors).toEqual([
      /^Row 5: no artist has the e-mail/, /^Row 6: title/, /^Row 7: medium/, /^Row 8: year_created/, /^Row 9: is_original/, /^Row 10: edition_number/,
      /^Row 11: .* already used/, /^Row 12: slug/, /^Row 13: there are more cells/,
    ].map((text) => expect.stringMatching(text)));
    expect([await works(), await logs()]).toEqual([[], 0]);
    await expect(importArtworks(db, 'title\nx')).rejects.toThrow('artist_email');
    await expect(importArtworks(db, 'title,title,artist_email\nx')).rejects.toThrow('twice');
    await expect(importArtworks(db, '')).rejects.toThrow('title');
  });

  it('imports drafts with their log, and refuses the same slug again', async () => {
    expect(await importArtworks(db, GOOD)).toMatchObject({ works: 2, errors: [] });
    expect(await works()).toMatchObject([
      { title: `${P} Море, буря`, slug: expect.stringMatching(/^csvdb-море-буря-[0-9a-f]{8}$/), status: 'draft', medium: 'painting', year_created: 2001, is_original: false, edition_number: 2, edition_total: 10, provenance: 'Частна колекция' },
      { title: `${P} second`, slug: `${P}-second`, status: 'draft', medium: 'other', year_created: null, is_original: true, edition_number: null, provenance: null },
    ]);
    expect(await logs()).toBe(2);
    expect((await importArtworks(db, GOOD)).errors).toEqual([`Row 3: the slug "${P}-second" is already used.`]);
    expect(await works()).toHaveLength(2);
  });
});
