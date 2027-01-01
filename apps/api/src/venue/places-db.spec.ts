/**
 * Collections, institutions, exhibitions, venues and transfers of ownership, on a real MariaDB.
 *
 * Requires DATABASE_URL pointing to a migrated database named exactly arteuction_test.
 */
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import type { AuthenticatedUser } from '../auth/auth.types';
import { CollectionService } from '../collection/collection.service';
import { ExhibitionService } from '../exhibition/exhibition.service';
import { InstitutionService } from '../institution/institution.service';
import { OwnershipTransferService } from '../ownership-transfer/ownership-transfer.service';
import { PrismaService } from '../prisma.service';
import { ProfileService } from '../profile/profile.service';
import { VenueService } from './venue.service';

const describeWithDb = process.env.DATABASE_URL ? describe : describe.skip;
const P = 'placesdb'; // prefix of every row this suite creates
const NO_ID = 999_999_999;

describeWithDb('Collections and places on MariaDB', () => {
  let db: PrismaService; let collections: CollectionService; let institutions: InstitutionService; let exhibitions: ExhibitionService; let venues: VenueService;
  const id = {} as Record<'artist' | 'buyer' | 'admin' | 'staff' | 'sea' | 'draft' | 'deleted' | 'town' | 'hall', bigint>;
  const n = (key: keyof typeof id) => Number(id[key]);
  const as = (key: 'admin' | 'staff' | 'buyer', role: string) => ({ id: n(key), email: '', role, emailVerifiedAt: null }) as AuthenticatedUser;
  const refused = (work: Promise<unknown>, field: string | RegExp) => expect(work).rejects.toThrow(expect.objectContaining({ status: 422, message: expect.stringMatching(field) }));

  const withoutForeignKeys = <T>(work: (tx: any) => Promise<T>) => db.$transaction(async (tx) => {
    await tx.$executeRawUnsafe('SET FOREIGN_KEY_CHECKS = 0');
    try { return await work(tx); } finally { await tx.$executeRawUnsafe('SET FOREIGN_KEY_CHECKS = 1'); }
  }, { timeout: 30_000 });

  async function cleanup() {
    const users = `(SELECT id FROM users WHERE email LIKE '${P}-%')`;
    const works = `(SELECT id FROM artworks WHERE slug LIKE '${P}-%')`;
    const halls = `(SELECT id FROM venues WHERE slug LIKE '${P}-%')`;
    await withoutForeignKeys(async (tx) => {
      for (const sql of [
        `DELETE FROM collection_artworks WHERE collection_id IN (SELECT id FROM collections WHERE owner_id IN ${users})`, `DELETE FROM collections WHERE owner_id IN ${users}`,
        `DELETE FROM institution_artworks WHERE artwork_id IN ${works}`, `DELETE FROM institutions WHERE slug LIKE '${P}-%'`,
        `DELETE FROM artmetro_exhibition_sdg WHERE exhibition_id IN (SELECT id FROM exhibitions WHERE venue_id IN ${halls})`, `DELETE FROM exhibitions WHERE venue_id IN ${halls}`,
        `DELETE FROM ownership_transfers WHERE to_user_id IN ${users}`, `DELETE FROM art_lots WHERE artwork_id IN ${works}`,
        `DELETE FROM gallery_staff WHERE user_id IN ${users}`, `DELETE FROM galleries WHERE slug LIKE '${P}-%'`,
        `DELETE FROM venues WHERE slug LIKE '${P}-%'`, `DELETE FROM geo_localities WHERE slug LIKE '${P}-%'`,
        `DELETE FROM artworks WHERE slug LIKE '${P}-%'`, `DELETE FROM users WHERE email LIKE '${P}-%'`,
      ]) await tx.$executeRawUnsafe(sql);
    });
  }

  beforeAll(async () => {
    db = new PrismaService();
    await db.$connect();
    const [{ name }] = await db.$queryRaw<[{ name: string }]>`SELECT DATABASE() AS name`;
    if (name !== 'arteuction_test') throw new Error(`Refusing to write to database "${name}"`);
    await cleanup();
    collections = new CollectionService(db); institutions = new InstitutionService(db); exhibitions = new ExhibitionService(db); venues = new VenueService(db);

    for (const [key, role] of [['artist', 'artist'], ['buyer', 'buyer'], ['admin', 'admin'], ['staff', 'buyer']] as const)
      id[key] = (await db.user.create({ data: { name: `Name of ${key}`, email: `${P}-${key}@test.invalid`, password: 'x', role } as any })).id;
    const work = async (slug: string, data: object) => (await db.artworks.create({ data: { user_id: id.artist, title: slug, slug: `${P}-${slug}`, status: 'listed', ...data } })).id;
    id.sea = await work('sea', {}); id.draft = await work('draft', { status: 'draft' }); id.deleted = await work('deleted', { deleted_at: new Date() });
    await withoutForeignKeys(async (tx) => {
      id.town = (await tx.geo_localities.create({ data: { geo_municipality_id: 0n, name: 'Vidin', slug: `${P}-vidin`, ekatte: P } })).id;
      id.hall = (await tx.venues.create({ data: { name: `${P} hall`, slug: `${P}-hall`, geo_locality_id: id.town, latitude: '43.9961600', longitude: '22.8679300', opening_hours: '{"Mon":"10:00-18:00"}' } })).id;
      const gallery = await tx.galleries.create({ data: { name: 'G', slug: `${P}-gallery`, venue_id: id.hall, stripe_account_id: 'acct_kept' } });
      await tx.gallery_staff.create({ data: { gallery_id: gallery.id, user_id: id.staff, role: 'curator', status: 'active' } });
    });
  }, 60_000);
  afterAll(async () => { await cleanup(); await db.$disconnect(); }, 60_000);

  describe('collections', () => {
    it('a new one is private: only its owner finds and opens it', async () => {
      const mine = await collections.createCollection(n('buyer'), { title: 'Моите покупки' });
      expect(mine).toMatchObject({ title: 'Моите покупки', visibility: 'private', slug: expect.stringMatching(/^моите-покупки-[0-9a-f]{8}$/), created_at: expect.any(Date), updated_at: expect.any(Date) });
      const [byId, bySlug] = [String(mine.id), mine.slug];
      for (const key of [byId, bySlug]) {
        expect(await collections.getCollection(key, { id: n('buyer') })).toMatchObject({ id: mine.id, owner: { id: id.buyer, name: 'Name of buyer' }, artworks: [] });
        for (const viewer of [null, { id: n('artist') }, { id: n('admin') }]) await expect(collections.getCollection(key, viewer)).rejects.toThrow(NotFoundException);
      }
      const own = await new ProfileService(db).getUserCollections(n('buyer'));
      expect(own.data).toMatchObject([{ id: mine.id, artworks_count: 0 }]);
      expect((await collections.listPublicCollections({ perPage: 100 })).data.map((row) => row.id)).not.toContain(mine.id);
    });

    it('an unlisted one opens for whoever has its address, but not by its number', async () => {
      const shared = await collections.createCollection(n('buyer'), { title: 'Shared', visibility: 'unlisted', description: 'For friends' });
      expect(await collections.getCollection(shared.slug, null)).toMatchObject({ description: 'For friends' });
      await expect(collections.getCollection(String(shared.id), null)).rejects.toThrow(NotFoundException);
      expect((await collections.listPublicCollections({ perPage: 100 })).data.map((row) => row.id)).not.toContain(shared.id);
      expect(await collections.updateCollection(shared.slug, n('buyer'), { visibility: 'public', description: '' })).toMatchObject({ visibility: 'public', description: null, title: 'Shared' });
      expect(await collections.getCollection(String(shared.id), null)).toMatchObject({ id: shared.id });
      expect((await collections.listPublicCollections({ perPage: 100 })).data.map((row) => row.id)).toContain(shared.id);
    });

    it('keeps the works in order with their notes, and a draft only for its artist', async () => {
      const { slug } = await collections.createCollection(n('artist'), { title: 'Sea', visibility: 'public' });
      for (const [artwork_id, note] of [[n('draft'), 'Soon'], [n('sea'), 'The best one'], [n('sea'), 'again']] as const)
        expect(await collections.addArtwork(slug, n('artist'), { artwork_id, note })).toEqual({ added: true });
      const seen = async (viewer: { id: number } | null) => (await collections.getCollectionArtworks(slug, viewer)).map(({ id: work, position, note }) => ({ work, position, note }));
      const sea = { work: id.sea, position: 2, note: 'The best one' };
      expect(await seen({ id: n('artist') })).toEqual([{ work: id.draft, position: 1, note: 'Soon' }, sea]);
      expect(await seen(null)).toEqual([sea]);
      const count = async (page: Promise<{ data: { slug: string; artworks_count: number }[] }>) => (await page).data.find((row) => row.slug === slug)?.artworks_count;
      expect(await count(collections.listPublicCollections({ perPage: 100 }))).toBe(1);
      expect(await count(new ProfileService(db).getUserCollections(n('artist')))).toBe(2);

      for (const artwork of [`${P}-sea`, `${P}-sea`, String(id.draft)]) expect(await collections.removeArtwork(slug, n('artist'), artwork)).toEqual({ deleted: true });
      expect(await seen({ id: n('artist') })).toEqual([]);
    });

    it('nobody else changes one, not even an administrator, and learns only of a public one', async () => {
      const open = await collections.createCollection(n('buyer'), { title: 'Open', visibility: 'public' });
      const closed = await collections.createCollection(n('buyer'), { title: 'Closed' });
      const attempts = (key: string) => [
        () => collections.updateCollection(key, n('admin'), { visibility: 'public' }), () => collections.deleteCollection(key, n('admin')),
        () => collections.addArtwork(key, n('admin'), { artwork_id: n('sea') }), () => collections.removeArtwork(key, n('admin'), `${P}-sea`),
      ];
      for (const attempt of attempts(open.slug)) await expect(attempt()).rejects.toThrow(ForbiddenException);
      for (const attempt of attempts(String(closed.id))) await expect(attempt()).rejects.toThrow(NotFoundException);
      expect(await collections.deleteCollection(closed.slug, n('buyer'))).toEqual({ deleted: true });
      await expect(collections.deleteCollection(closed.slug, n('buyer'))).rejects.toThrow(NotFoundException);
    });

    it('refuses nonsense and names the field', async () => {
      const { slug } = await collections.createCollection(n('buyer'), { title: 'Checks' });
      for (const [dto, field] of [[{}, /^title/], [{ title: 5 }, /^title/], [{ title: 'x'.repeat(201) }, /^title/], [{ title: 'x', visibility: 'secret' }, /^visibility/], [{ title: 'x', description: 5 }, /^description/]] as const) {
        await refused(collections.createCollection(n('buyer'), dto), field);
        if (Object.keys(dto).length) await refused(collections.updateCollection(slug, n('buyer'), { ...dto }), field);
      }
      await refused(collections.updateCollection(slug, n('buyer'), { visibility: null }), /^visibility/);
      for (const artwork_id of [undefined, 'abc', NO_ID, n('deleted'), n('draft')]) await refused(collections.addArtwork(slug, n('buyer'), { artwork_id }), /^artwork_id/);
      await refused(collections.addArtwork(slug, n('buyer'), { artwork_id: n('sea'), note: 'x'.repeat(501) }), /^note/);
    });
  });

  describe('institutions', () => {
    const museum = { name: `${P} 1908`, type: 'museum', country_code: 'bg', website_url: 'https://museum.example', api_endpoint: 'https://api.museum.example', europeana_provider_id: `${P}-1`, contact_email: 'a@museum.example' };

    it('an administrator makes one, changes it and switches it off', async () => {
      const made = await institutions.createInstitution(museum);
      expect(made).toMatchObject({ slug: `${P}-1908`, type: 'museum', country_code: 'BG', europeana_provider_id: `${P}-1`, api_endpoint: 'https://api.museum.example/', is_active: true, created_at: expect.any(Date) });
      const listed = async (query: object) => (await institutions.listInstitutions({ per_page: 100, ...query })).data.map((row) => row.slug);
      expect(await listed({ type: 'museum', country_code: 'BG' })).toContain(made.slug);
      for (const query of [{ type: 'gallery' }, { country_code: 'FR' }]) expect(await listed(query)).not.toContain(made.slug);
      await refused(institutions.listInstitutions({ type: 'castle' }), /^type/);

      expect(await institutions.updateInstitution(made.slug, { type: 'foundation', website_url: null, is_active: false })).toMatchObject({ type: 'foundation', website_url: null, is_active: false, name: museum.name });
      expect(await listed({})).not.toContain(made.slug);
      expect(await institutions.getInstitution(String(made.id))).toMatchObject({ slug: made.slug, artworks: [] }); // who has the address still finds it
      await refused(institutions.createInstitution(museum), /^Another institution/);
      await refused(institutions.createInstitution({ ...museum, name: `${P} other` }), /^Another institution/); // the same Europeana number
    });

    it('a slug of digits is a slug, and any other text is not found', async () => {
      const { id: number } = await db.institutions.findFirstOrThrow({ where: { slug: `${P}-1908` } });
      const other = await db.institutions.create({ data: { name: 'Digits', slug: String(number), type: 'other' } });
      try { expect(await institutions.getInstitution(String(number))).toMatchObject({ id: other.id }); } finally { await db.institutions.delete({ where: { id: other.id } }); }
      for (const key of ['1.5', '1e400', 'nothing', String(NO_ID)]) await expect(institutions.getInstitution(key)).rejects.toThrow(NotFoundException);
    });

    it('links a work once in the same way, and shows the public ones without our notes', async () => {
      const key = `${P}-1908`;
      const link = { artwork_id: n('sea'), relationship: 'permanent_transfer', start_date: '2027-01-01', end_date: '2027-06-30', notes: 'Insured' };
      expect(await institutions.attachArtwork(key, link)).toMatchObject({ artwork_id: id.sea, relationship: 'permanent_transfer', notes: 'Insured' });
      await institutions.attachArtwork(key, { artwork_id: n('draft'), relationship: 'loan' });
      const { artworks } = await institutions.getInstitution(key);
      expect(artworks).toEqual([{ id: id.sea, title: 'sea', slug: `${P}-sea`, relationship: 'permanent_transfer', start_date: new Date('2027-01-01'), end_date: new Date('2027-06-30') }]);
      for (const again of [link, { artwork_id: n('draft'), relationship: 'loan' }]) await refused(institutions.attachArtwork(key, again), /already linked/);
      for (const [change, field] of [[{ relationship: undefined }, /^relationship/], [{ relationship: 'gift' }, /^relationship/], [{ artwork_id: NO_ID }, /^artwork_id/], [{ artwork_id: n('deleted') }, /^artwork_id/],
        [{ end_date: '2026-12-31' }, /^end_date/], [{ start_date: 'soon' }, /^start_date/]] as const) await refused(institutions.attachArtwork(key, { ...link, ...change }), field);
    });

    it('refuses nonsense and names the field', async () => {
      for (const [change, field] of [[{ name: '' }, /^name/], [{ name: '!!!' }, /^name/], [{ type: undefined }, /^type/], [{ type: 'castle' }, /^type/], [{ country_code: 'BGR' }, /^country_code/],
        [{ website_url: 'javascript:alert(1)' }, /^website_url/], [{ contact_email: 'abc' }, /^contact_email/], [{ is_active: 'yes' }, /^is_active/]] as const) {
        await refused(institutions.createInstitution(Object.assign({}, museum, { name: `${P} x` }, change)), field);
      }
      for (const change of [{ name: null }, { type: null }, { is_active: null }]) await refused(institutions.updateInstitution(`${P}-1908`, change), new RegExp(`^${Object.keys(change)[0]}`));
    });
  });

  describe('exhibitions', () => {
    const show = () => ({ title: 'Море', venue_id: n('hall'), starts_at: '2027-03-01', ends_at: '2027-04-01T18:00:00Z', description: 'Sea' });

    it('staff of a gallery at the venue prepare one, and it stays off until they say so', async () => {
      const staff = as('staff', 'buyer');
      const made = await exhibitions.createExhibition(staff, show());
      expect(made).toMatchObject({ title: 'Море', is_active: false, slug: expect.stringMatching(/^море-[0-9a-f]{8}$/), created_at: expect.any(Date) });
      expect(await exhibitions.updateExhibition(made.slug, staff, { is_active: true, description: '' })).toMatchObject({ is_active: true, description: null, title: 'Море' });
      const listed = await exhibitions.listExhibitions({ venue_id: String(id.hall) });
      expect(listed.data).toMatchObject([{ id: made.id, venue: { id: id.hall, slug: `${P}-hall` } }]);
      const buyer = as('buyer', 'buyer');
      for (const attempt of [() => exhibitions.createExhibition(buyer, show()), () => exhibitions.updateExhibition(made.slug, buyer, { title: 'x' }), () => exhibitions.tagSdgs(made.slug, buyer, { sdg_numbers: [] })])
        await expect(attempt()).rejects.toThrow(ForbiddenException);
    });

    it('a wrong list of goals leaves the old one in place', async () => {
      const [{ id: number }] = (await exhibitions.listExhibitions({ venue_id: String(id.hall) })).data; const key = String(number); const admin = as('admin', 'admin');
      const stored = async () => (await db.artmetro_exhibition_sdg.findMany({ where: { exhibition_id: number }, orderBy: { sdg_number: 'asc' } })).map((row) => row.sdg_number);
      expect(await exhibitions.tagSdgs(key, admin, { sdg_numbers: [7, 4, 7] })).toMatchObject({ sdg_numbers: [7, 4] });
      for (const sdg_numbers of [undefined, 7, ['x'], [18], [0], [300]]) await refused(exhibitions.tagSdgs(key, admin, { sdg_numbers }), /^sdg_numbers/);
      expect(await stored()).toEqual([4, 7]);
      await exhibitions.tagSdgs(key, admin, { sdg_numbers: [] });
      expect(await stored()).toEqual([]);
    });

    it('can last one day', async () => {
      expect(await exhibitions.createExhibition(as('admin', 'admin'), { ...show(), ends_at: '2027-03-01' })).toMatchObject({ title: 'Море' });
      const { slug } = await exhibitions.createExhibition(as('admin', 'admin'), { ...show(), starts_at: '2027-03-01T10:00:00Z' });
      expect(await exhibitions.updateExhibition(slug, as('admin', 'admin'), { ends_at: '2027-03-01' })).toMatchObject({ title: 'Море' });
      await refused(exhibitions.updateExhibition(slug, as('admin', 'admin'), { ends_at: '2027-03-01T09:00:00Z' }), /^ends_at/);
    });

    it('refuses nonsense and names the field', async () => {
      const admin = as('admin', 'admin');
      const { slug } = await exhibitions.createExhibition(admin, show());
      const wrong = [[{ title: '' }, /^title/], [{ title: null }, /^title/], [{ starts_at: 'soon' }, /^starts_at/], [{ ends_at: null }, /^ends_at/], [{ ends_at: '2027-02-01' }, /^ends_at/], [{ is_active: 'no' }, /^is_active/], [{ description: 5 }, /^description/]] as const;
      for (const [change, field] of wrong) {
        await refused(exhibitions.createExhibition(admin, { ...show(), ...change }), field);
        await refused(exhibitions.updateExhibition(slug, admin, change), field);
      }
      for (const venue_id of [undefined, 'abc', NO_ID]) await refused(exhibitions.createExhibition(admin, { ...show(), venue_id }), /^venue_id/);
      await expect(exhibitions.getExhibition('missing')).rejects.toThrow(NotFoundException);
    });
  });

  describe('venues', () => {
    it('the opening hours are a text for each day', async () => {
      const made = await venues.createVenue({ name: `${P} hours`, geo_locality_id: n('town'), opening_hours: { Sun: '', Tue: ' 10:00-18:00 ', Mon: 'closed' } });
      expect(made.opening_hours).toEqual({ Mon: 'closed', Tue: '10:00-18:00' });
      expect((await venues.updateVenue(made.slug, { opening_hours: null })).opening_hours).toBeNull();
      for (const opening_hours of ['10-18', ['10-18'], { Monday: '10-18' }, { Mon: 5 }, { Mon: 'x'.repeat(61) }]) await refused(venues.updateVenue(made.slug, { opening_hours }), /^opening_hours/);
      await db.venues.delete({ where: { id: made.id } });
    });

    it('a change reaches only the named fields of the venue', async () => {
      const before = await db.venues.findUniqueOrThrow({ where: { id: id.hall } });
      const changed = await venues.updateVenue(`${P}-hall`, {
        phone: '+359 94 600 000', website: 'https://hall.example', id: 1, slug: 'taken', geo_locality_id: n('town'), created_at: null, type: 'metro', unknown: 1,
        galleries: { updateMany: { where: {}, data: { stripe_account_id: 'acct_other' } } },
      });
      expect(changed).toMatchObject({ id: id.hall, slug: `${P}-hall`, phone: '+359 94 600 000', website_url: 'https://hall.example/', city: 'Vidin', opening_hours: { Mon: '10:00-18:00' } });
      expect(await db.venues.findUniqueOrThrow({ where: { id: id.hall } })).toEqual({ ...before, type: 'metro', phone: '+359 94 600 000', website: 'https://hall.example/', updated_at: expect.any(Date) });
      await refused(venues.updateVenue(`${P}-hall`, { type: 'castle' }), /^type/);
      await refused(venues.updateVenue(`${P}-hall`, { geo_locality_id: NO_ID }), /^geo_locality_id/);
      await venues.updateVenue(`${P}-hall`, { type: 'private' });
      expect((await db.galleries.findFirstOrThrow({ where: { slug: `${P}-gallery` } })).stripe_account_id).toBe('acct_kept');
    });

    it('a new one needs a name and a town, and is on the map while it is open', async () => {
      const made = await venues.createVenue({ name: `${P} конак`, geo_locality_id: n('town'), latitude: 43.99, longitude: 22.86 });
      expect(made).toMatchObject({ type: 'private', status: 'active', city: 'Vidin', lat: 43.99, lng: 22.86, created_at: expect.any(Date), opening_hours: null, slug: expect.stringMatching(new RegExp(`^${P}-конак-[0-9a-f]{8}$`)) });
      const pins = async () => (await venues.getVenueMap()).filter((pin) => pin.slug.startsWith(P)).map(({ id: pin, lat }) => ({ pin, lat }));
      expect(await pins()).toEqual([{ pin: id.hall, lat: 43.99616 }, { pin: made.id, lat: 43.99 }]);
      await venues.updateVenue(made.slug, { is_active: false });
      await venues.updateVenue(`${P}-hall`, { latitude: null });
      expect(await pins()).toEqual([]);
      const listed = async (type: string) => (await venues.listVenues({ type, per_page: 100 })).data.map((row) => row.id);
      expect(await listed('private')).toEqual(expect.arrayContaining([id.hall, made.id]));
      expect(await listed('metro')).not.toContain(made.id);
      await refused(venues.listVenues({ type: 'castle' }), /^type/);
    });

    it('refuses nonsense and names the field', async () => {
      const good = { name: `${P} x`, geo_locality_id: n('town') };
      for (const [change, field] of [[{ name: null }, /^name/], [{ phone: '1'.repeat(31) }, /^phone/], [{ email: 'abc' }, /^email/], [{ website: 'javascript:alert(1)' }, /^website/], [{ is_active: 'no' }, /^is_active/], [{ latitude: 91 }, /^latitude/], [{ longitude: 'x' }, /^longitude/]] as const) {
        await refused(venues.createVenue({ ...good, ...change }), field);
        await refused(venues.updateVenue(`${P}-hall`, change), field);
      }
      for (const geo_locality_id of [undefined, 'abc', NO_ID]) await refused(venues.createVenue({ ...good, geo_locality_id }), /^geo_locality_id/);
      await refused(venues.createVenue({ ...good, type: 'castle' }), /^type/);
      await expect(venues.updateVenue('missing', {})).rejects.toThrow(NotFoundException);
    });
  });

  it('both people see a transfer of ownership, and an administrator sees all', async () => {
    const service = new OwnershipTransferService(db);
    const lot = await db.art_lots.create({ data: { artwork_id: id.sea, status: 'sold' } });
    const transfer = await db.ownership_transfers.create({ data: { art_lot_id: lot.id, from_user_id: id.artist, to_user_id: id.buyer, transfer_price_cents: 100n, currency: 'EUR', channel: 'private', transferred_at: new Date() } });
    const seen = async (key: 'artist' | 'buyer' | 'staff' | 'admin', role = 'buyer', query = {}) => (await service.listTransfers(n(key), role, { art_lot_id: String(lot.id), ...query })).data;
    for (const key of ['artist', 'buyer'] as const) {
      expect(await seen(key)).toMatchObject([{ id: transfer.id, from_user_id: id.artist, to_user_id: id.buyer }]);
      expect(await service.getTransfer(Number(transfer.id), n(key), 'buyer')).toMatchObject({ id: transfer.id });
    }
    expect(await seen('admin', 'admin')).toHaveLength(1);
    expect([await seen('staff'), await seen('staff', 'operator'), await seen('buyer', 'buyer', { channel: 'auction' })]).toEqual([[], [], []]);
    await expect(service.getTransfer(Number(transfer.id), n('staff'), 'operator')).rejects.toThrow(ForbiddenException);
    await expect(service.getTransfer(NO_ID, n('admin'), 'admin')).rejects.toThrow(NotFoundException);
    await refused(service.listTransfers(n('buyer'), 'buyer', { channel: 'theft' }), /^channel/);
  });
});
