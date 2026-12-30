/**
 * The public search, on a real MariaDB with its full-text index.
 *
 * Requires DATABASE_URL pointing to a migrated database named exactly arteuction_test.
 */
import { NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { ArtworkService } from '../artwork/artwork.service';
import { ListQueryPipe } from '../common/list-query';
import { PrismaService } from '../prisma.service';
import { SearchService } from './search.service';

const describeWithDb = process.env.DATABASE_URL ? describe : describe.skip;
const P = 'searchdb'; // prefix of every row this suite creates
const WORD = 'Зюмбюлград'; // in no other row of the database

describeWithDb('Search in the catalogue, on MariaDB', () => {
  let db: PrismaService; let search: SearchService; let artworks: ArtworkService; let artist: bigint;
  const found = async (query: Record<string, unknown>) => (await search.searchArtworks(new ListQueryPipe().transform(query))).data.map((work) => work.slug.replace(`${P}-`, ''));

  async function cleanup() {
    const works = `(SELECT id FROM artworks WHERE slug LIKE '${P}-%')`;
    for (const sql of [
      `DELETE FROM artwork_sdg_claims WHERE artwork_id IN ${works}`, `DELETE FROM art_lots WHERE artwork_id IN ${works}`,
      `DELETE FROM artworks WHERE slug LIKE '${P}-%'`, `DELETE FROM artist_profiles WHERE slug LIKE '${P}-%'`, `DELETE FROM users WHERE email LIKE '${P}-%'`,
    ]) await db.$executeRawUnsafe(sql);
  }

  beforeAll(async () => {
    db = new PrismaService();
    await db.$connect();
    const [{ name }] = await db.$queryRaw<[{ name: string }]>`SELECT DATABASE() AS name`;
    if (name !== 'arteuction_test') throw new Error(`Refusing to write to database "${name}"`);
    await cleanup();
    artworks = new ArtworkService(db);
    search = new SearchService(db, artworks);

    artist = (await db.user.create({ data: { name: 'Vera', email: `${P}-artist@test.invalid`, password: 'x', role: 'artist' } as any })).id;
    await db.artist_profiles.create({ data: { user_id: artist, display_name: 'Vera', slug: `${P}-vera`, status: 'approved' } as any });
    let day = 1;
    const work = async (slug: string, data: object, lot?: { status: string; buy?: bigint; bid?: bigint }, sdg?: { sdg_number: number; status: string }) => {
      const { id } = await db.artworks.create({ data: {
        user_id: artist, title: `${WORD} ${slug}`, slug: `${P}-${slug}`, status: 'listed', medium: 'painting', created_at: new Date(Date.UTC(2026, 0, day++)), ...data,
      } as any });
      if (lot) await db.art_lots.create({ data: { artwork_id: id, consignor_id: artist, currency: 'EUR', status: lot.status, buy_now_price_cents: lot.buy, starting_bid_cents: lot.bid } as any });
      if (sdg) await db.artwork_sdg_claims.create({ data: { artwork_id: id, rationale: 'x', ...sdg } as any });
    };
    await work('oldest', { title: 'Изгрев', description: `Край ${WORD}.`, year_created: 1985, is_original: false, edition_total: 7 }, { status: 'active', buy: 30_000n, bid: 100n }, { sdg_number: 7, status: 'approved' });
    await work('cheap', { medium: 'sculpture', primary_image_status: 'confirmed', primary_image_key: 'quarantine/original.jpg', image_derivatives: '{"large":"copies/large.webp"}' }, { status: 'scheduled', bid: 10_000n }, { sdg_number: 7, status: 'pending' });
    await work('unpriced', {}, { status: 'sold', buy: 5n });
    await work('newest', {}, { status: 'active', buy: 20_000n });
    await work('draft', { status: 'draft' });
    await work('sold', { status: 'sold' });
    await work('deleted', { deleted_at: new Date() });
  }, 60_000);

  afterAll(async () => { await cleanup(); await db.$disconnect(); }, 60_000);

  it('finds a word in the title or the description, only in listed works, the newest first', async () => {
    expect(await found({ q: WORD })).toEqual(['newest', 'unpriced', 'cheap', 'oldest']);
    expect(await found({ q: ` ${WORD.toLowerCase()} `, medium: 'sculpture' })).toEqual(['cheap']);
    expect(await found({ q: `Няматакавадума, ${WORD}` })).toHaveLength(4); // any of the words, as in Laravel
    expect(await found({ q: 'Няматакавадума' })).toEqual([]);
  });

  it('a change is visible at once', async () => {
    await db.artworks.update({ where: { slug: `${P}-draft` }, data: { status: 'listed' } });
    expect(await found({ q: WORD })).toContain('draft');
    await db.artworks.update({ where: { slug: `${P}-draft` }, data: { status: 'draft' } });
    expect(await found({ q: WORD })).not.toContain('draft');
  });

  it('signs that MariaDB reads as operators are not an error', async () => {
    for (const q of ['+', '"', `"${WORD}`, `(${WORD}`, `+-${WORD}`, `${WORD}*@~<>`, `${WORD}'; DROP TABLE x; --`, '%', '@@@', '\\'])
      expect(await found({ q })).toEqual(q.includes(WORD) ? ['newest', 'unpriced', 'cheap', 'oldest'] : []);
  });

  it('filters and sorts by the price of the open lot', async () => {
    expect(await found({ q: WORD, sort: 'price_asc' })).toEqual(['cheap', 'newest', 'oldest', 'unpriced']);
    expect(await found({ q: WORD, sort: 'price_desc' })).toEqual(['oldest', 'newest', 'cheap', 'unpriced']);
    expect(await found({ q: WORD, min_price: '10000', max_price: '20000' })).toEqual(['newest', 'cheap']);
    expect(await found({ q: WORD, max_price: '9999' })).toEqual([]);
    expect(await found({ q: WORD, min_price: '0' })).not.toContain('unpriced');
  });

  it('only an approved goal of the United Nations counts', async () => {
    expect(await found({ q: WORD, sdg: '7' })).toEqual(['oldest']);
    expect(await found({ q: WORD, sdg: '8' })).toEqual([]);
  });

  it('pages do not overlap, and the numbers fit', async () => {
    const pages = await Promise.all(['1', '2', '3'].map((page) => search.searchArtworks(new ListQueryPipe().transform({ q: WORD, page, per_page: '3' }))));
    expect(pages.map(({ data }) => data.length)).toEqual([3, 1, 0]);
    expect(new Set(pages.flatMap(({ data }) => data.map((work) => work.id))).size).toBe(4);
    expect(pages[0].meta).toEqual({ current_page: 1, last_page: 2, per_page: 3, total: 4 });
  });

  it('without a filter it lists the catalogue; wrong values are refused', async () => {
    expect(await found({ per_page: '100', q: '', medium: '', sdg: '', sort: '' })).toEqual(expect.arrayContaining(['newest', 'oldest']));
    for (const wrong of [{ medium: 'marble' }, { sdg: '18' }, { sdg: '0' }, { sdg: 'x' }, { min_price: '-1' }, { max_price: '1.5' }, { sort: 'rating' }, { q: 'x'.repeat(201) }, { q: ['a', 'b'] }])
      await expect(search.searchArtworks(new ListQueryPipe().transform(wrong))).rejects.toThrow(UnprocessableEntityException);
  });

  it('shows one listed work, with its description for search engines', async () => {
    const [base, cdn] = [process.env.APP_URL, process.env.AWS_URL];
    Object.assign(process.env, { APP_URL: 'https://site.test', AWS_URL: 'https://cdn.test' });
    try {
      const { data, schema_org: old } = await search.getArtwork(`${P}-oldest`);
      expect(data).toMatchObject({ slug: `${P}-oldest`, artist: { name: 'Vera', profile_slug: `${P}-vera` } });
      expect(old).toEqual({
        '@context': 'https://schema.org', '@type': 'VisualArtwork', name: 'Изгрев', url: `https://site.test/artworks/${P}-oldest`,
        description: `Край ${WORD}.`, artMedium: 'painting', dateCreated: '1985', creator: { '@type': 'Person', name: 'Vera' },
        sameAs: [`https://site.test/api/v1/artworks/${P}-oldest/linked-art`], keywords: 'UN SDG 7', artEdition: 'edition of 7',
        additionalProperty: [{ '@type': 'PropertyValue', name: 'iiifManifest', value: `https://site.test/api/v1/artworks/${P}-oldest/iiif/manifest` }],
      });
      const cheap = await search.getArtwork(String(data.id + 1n));
      expect(cheap.schema_org).toMatchObject({ image: 'https://cdn.test/copies/large.webp', artEdition: 'original' });
      expect(cheap.schema_org).not.toHaveProperty('keywords');
      expect(cheap.data).not.toHaveProperty('primary_image_key');
    } finally {
      for (const [name, value] of [['APP_URL', base], ['AWS_URL', cdn]] as const) if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    for (const hidden of ['draft', 'sold', 'deleted', 'missing']) await expect(search.getArtwork(`${P}-${hidden}`)).rejects.toThrow(NotFoundException);
  });
});
