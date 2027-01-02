/**
 * What search engines and link previews get, on a real MariaDB.
 *
 * Requires DATABASE_URL pointing to a migrated database named exactly arteuction_test.
 */
import { NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma.service';
import { SiteService } from './site.service';

const describeWithDb = process.env.DATABASE_URL ? describe : describe.skip;
const P = 'sitedb'; // prefix of every row this suite creates

describeWithDb('Search engines and link previews, on MariaDB', () => {
  let db: PrismaService; let site: SiteService; const before = { ...process.env };
  const made: Record<string, bigint> = {};
  const fileOf = async (kind: string, id: bigint) => site.file(`${kind}-${(id - 1n) / 10_000n + 1n}.xml`);

  async function cleanup() {
    for (const sql of [
      `DELETE FROM artworks WHERE slug LIKE '${P}-%'`, `DELETE FROM artist_profiles WHERE slug LIKE '${P}-%'`, `DELETE FROM books WHERE slug LIKE '${P}-%'`,
      `DELETE FROM galleries WHERE slug LIKE '${P}-%'`, `DELETE FROM artmetro_routes WHERE slug LIKE '${P}-%'`, `DELETE FROM auctions WHERE slug LIKE '${P}-%'`, `DELETE FROM users WHERE email LIKE '${P}-%'`,
    ]) await db.$executeRawUnsafe(sql);
  }

  beforeAll(async () => {
    process.env.APP_URL = 'https://art.test/'; process.env.AWS_URL = 'https://cdn.test';
    db = new PrismaService();
    await db.$connect();
    const [{ name }] = await db.$queryRaw<[{ name: string }]>`SELECT DATABASE() AS name`;
    if (name !== 'arteuction_test') throw new Error(`Refusing to write to database "${name}"`);
    await cleanup();
    site = new SiteService(db);
    const people = [];
    for (const k of ['ana', 'bob']) people.push((await db.user.create({ data: { name: 'Ана <b>', email: `${P}-${k}@test.invalid`, password: 'x', role: 'artist' } as any })).id);
    const [ana, bob] = people as [bigint, bigint];
    await db.artist_profiles.create({ data: { user_id: ana, display_name: 'Ana', slug: `${P}-ana`, status: 'approved' } as any });
    await db.artist_profiles.create({ data: { user_id: bob, display_name: 'Bob', slug: `${P}-bob`, status: 'pending' } as any });
    const work = async (slug: string, data: object) => { made[slug] = (await db.artworks.create({ data: { user_id: ana, title: slug, slug: `${P}-${slug}`, medium: 'painting', status: 'listed', ...data } as any })).id; };
    await work('море', { title: 'A "sea" & </title><script>', description: `First line.\n\n${'дълго '.repeat(100)}`, image_derivatives: '{"large":"copies/a b.webp"}', updated_at: new Date('2026-05-04T03:02:01Z') });
    await work('sold', { status: 'sold' });
    await work('draft', { status: 'draft' });
    await work('deleted', { deleted_at: new Date() });
    for (const status of ['published', 'draft'] as const) {
      made[`auction-${status}`] = (await db.auction.create({ data: { title: status, slug: `${P}-${status}`, status, starts_at: new Date(), ends_at: new Date() } })).id;
      made[`book-${status}`] = (await db.book.create({ data: { owner_id: ana, title: status, slug: `${P}-${status}`, status, price_cents: 0 } as any })).id;
      const open = status === 'published';
      made[`gallery-${status}`] = (await db.galleries.create({ data: { name: status, slug: `${P}-${status}`, status: open ? 'active' : 'inactive' } })).id;
      made[`route-${status}`] = (await db.artmetro_routes.create({ data: { title: status, slug: `${P}-${status}`, is_published: open } })).id;
    }
  });
  afterAll(async () => {
    for (const key of ['APP_URL', 'AWS_URL']) if (before[key] === undefined) delete process.env[key]; else process.env[key] = before[key];
    await cleanup(); await db.$disconnect();
  });

  it('lists every page that the public can open, and no other', async () => {
    const index = await site.index();
    for (const kind of ['artworks', 'artists', 'books', 'auctions']) expect(index).toContain(`<loc>https://art.test/sitemaps/${kind}-`);
    expect(index).toContain('<loc>https://art.test/sitemaps/pages.xml</loc>');

    const works = await fileOf('artworks', made['море']!);
    expect(works).toContain(`<url><loc>${encodeURI(`https://art.test/artworks/${P}-море`)}</loc><lastmod>2026-05-04T03:02:01.000Z</lastmod></url>`);
    expect(works).toContain(`/${P}-sold<`);
    expect(works).not.toMatch(new RegExp(`${P}-(draft|deleted)`));
    const { id } = await db.artist_profiles.findFirstOrThrow({ where: { slug: `${P}-ana` } });
    const artists = await fileOf('artists', id);
    expect(artists).toContain(`https://art.test/artists/${P}-ana<`);
    expect(artists).not.toContain(`${P}-bob`);
    const auctions = await fileOf('auctions', made['auction-published']!);
    expect(auctions).toContain(`/auctions/${made['auction-published']}<`);
    expect(auctions).not.toContain(`/auctions/${made['auction-draft']}<`);
    expect(await fileOf('books', made['book-published']!)).toContain(`/library/${P}-published<`);
    expect(await fileOf('books', made['book-draft']!)).not.toContain(`/library/${P}-draft<`);
    expect(await fileOf('galleries', made['gallery-published']!)).toContain(`/galleries/${P}-published<`);
    expect(await fileOf('galleries', made['gallery-draft']!)).not.toContain(`/galleries/${P}-draft<`);
    expect(await fileOf('routes', made['route-published']!)).toContain(`/metro/routes/${made['route-published']}<`);
    expect(await fileOf('routes', made['route-draft']!)).not.toContain(`/metro/routes/${made['route-draft']}<`);
    for (const path of ['artists', 'galleries']) expect(await site.file('pages.xml')).toContain(`<loc>https://art.test/${path}</loc>`);
    for (const wrong of ['users-1.xml', 'artworks-0.xml', 'artworks-1', 'constructor-1.xml', 'artworks-9999999999.xml']) await expect(site.file(wrong)).rejects.toThrow(NotFoundException);
  });

  it('a shared link has a title, a text and a picture, and nobody can put code into it', async () => {
    const page = await site.preview('artworks', `${P}-море`);
    expect(page).toContain('<meta property="og:title" content="A &#34;sea&#34; &#38; &#60;/title&#62;&#60;script&#62;, Ана &#60;b&#62;">');
    expect(page).not.toContain('<script>');
    expect(page).toContain(`<link rel="canonical" href="${encodeURI(`https://art.test/artworks/${P}-море`)}">`);
    expect(page).toContain('<meta property="og:image" content="https://cdn.test/copies/a%20b.webp">');
    const text = /og:description" content="([^"]*)"/.exec(page)![1]!;
    expect([...text].length).toBeLessThanOrEqual(200);
    expect(text).toMatch(/^First line\. дълго .*…$/);
    expect(await site.preview('auctions', String(made['auction-published']))).toContain('og:title" content="published"');
    expect(await site.preview('artists', `${P}-ana`)).toContain('og:type" content="profile"');
    expect(await site.preview('library', `${P}-published`)).toContain('og:type" content="book"');
    for (const [section, key] of [['artworks', `${P}-draft`], ['artworks', `${P}-deleted`], ['artists', `${P}-bob`], ['library', `${P}-draft`], ['auctions', String(made['auction-draft'])], ['metro', 'scan'], ['users', '1']] as const)
      await expect(site.preview(section, key)).rejects.toThrow(NotFoundException);
  });

  it('tells search engines where the list is, and keeps an installation for trying out away from them', () => {
    expect(site.robots({})).toContain('Sitemap: https://art.test/sitemap.xml');
    expect(site.robots({})).toContain('Disallow: /admin\n');
    expect(site.robots({ SEARCH_INDEXING: 'false' })).toBe('User-agent: *\nDisallow: /\n');
  });
});
