/**
 * Galleries and who works there, what artists, authors and galleries earned, and the watchlist, on a real MariaDB.
 *
 * Requires DATABASE_URL pointing to a migrated database named exactly arteuction_test.
 */
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { settlement_lines_status } from '@prisma/client';
import { PayoutService } from '../payout/payout.service';
import { PrismaService } from '../prisma.service';
import { ProfileService } from '../profile/profile.service';
import { GalleryService } from './gallery.service';

const describeWithDb = process.env.DATABASE_URL ? describe : describe.skip;
const P = 'gallerydb'; // prefix of every row this suite creates
const NO_ID = 999_999_999;

describeWithDb('Galleries, payouts and the watchlist on MariaDB', () => {
  let db: PrismaService; let galleries: GalleryService; let payouts: PayoutService; let profile: ProfileService;
  const id = {} as Record<'artist' | 'owner' | 'second' | 'manager' | 'finance' | 'buyer' | 'admin' | 'hall' | 'house' | 'sea' | 'draft' | 'deleted' | 'lot' | 'secretLot' | 'item' | 'secretItem', bigint>;
  const n = (key: keyof typeof id) => Number(id[key]);
  const refused = (work: Promise<unknown>, field: string | RegExp) => expect(work).rejects.toThrow(expect.objectContaining({ status: 422, message: expect.stringMatching(field) }));
  const house = () => String(id.house);

  const withoutForeignKeys = <T>(work: (tx: any) => Promise<T>) => db.$transaction(async (tx) => {
    await tx.$executeRawUnsafe('SET FOREIGN_KEY_CHECKS = 0');
    try { return await work(tx); } finally { await tx.$executeRawUnsafe('SET FOREIGN_KEY_CHECKS = 1'); }
  }, { timeout: 30_000 });

  async function cleanup() {
    const users = `(SELECT id FROM users WHERE email LIKE '${P}-%')`;
    const works = `(SELECT id FROM artworks WHERE slug LIKE '${P}-%')`;
    const lots = `(SELECT id FROM art_lots WHERE artwork_id IN ${works})`;
    const houses = `(SELECT id FROM galleries WHERE slug LIKE '${P}-%' OR name LIKE '${P}%')`;
    const sales = `(SELECT id FROM settlements WHERE stripe_payment_intent_id LIKE 'pi_${P}_%')`;
    await withoutForeignKeys(async (tx) => {
      for (const sql of [
        `DELETE FROM refund_lines WHERE settlement_line_id IN (SELECT id FROM settlement_lines WHERE settlement_id IN ${sales})`, `DELETE FROM settlement_lines WHERE settlement_id IN ${sales}`,
        `DELETE FROM settlements WHERE stripe_payment_intent_id LIKE 'pi_${P}_%'`, `DELETE FROM watchlist WHERE user_id IN ${users}`,
        `DELETE FROM bids WHERE auction_item_id IN (SELECT id FROM auction_items WHERE art_lot_id IN ${lots})`, `DELETE FROM sell_now_offers WHERE art_lot_id IN ${lots}`,
        `DELETE FROM book_purchases WHERE idempotency_key LIKE '${P}-%'`, `DELETE FROM books WHERE slug LIKE '${P}-%'`, `DELETE FROM auction_items WHERE art_lot_id IN ${lots}`, `DELETE FROM auctions WHERE slug LIKE '${P}-%'`, `DELETE FROM art_lots WHERE artwork_id IN ${works}`,
        `DELETE FROM activity_log WHERE subject_type = 'App\\\\Models\\\\Gallery' AND subject_id IN ${houses}`, `DELETE FROM gallery_staff WHERE gallery_id IN ${houses}`,
        `DELETE FROM galleries WHERE slug LIKE '${P}-%' OR name LIKE '${P}%'`, `DELETE FROM exhibitions WHERE slug LIKE '${P}-%'`, `DELETE FROM venues WHERE slug LIKE '${P}-%'`,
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
    galleries = new GalleryService(db); payouts = new PayoutService(db); profile = new ProfileService(db);

    for (const [key, role] of [['artist', 'artist'], ['owner', 'buyer'], ['second', 'buyer'], ['manager', 'buyer'], ['finance', 'buyer'], ['buyer', 'buyer'], ['admin', 'admin']] as const)
      id[key] = (await db.user.create({ data: { name: `Name of ${key}`, email: `${P}-${key}@test.invalid`, password: 'x', role } as any })).id;
    const work = async (slug: string, data: object = {}) =>
      (await db.artworks.create({ data: { user_id: id.artist, title: slug, slug: `${P}-${slug}`, status: 'listed', image_derivatives: '{"thumb":"t.webp"}', ...data } })).id;
    id.sea = await work('sea'); id.draft = await work('draft', { status: 'draft' }); id.deleted = await work('deleted', { deleted_at: new Date() });
    await withoutForeignKeys(async (tx) => {
      id.hall = (await tx.venues.create({ data: { name: 'Hall', slug: `${P}-hall`, geo_locality_id: 0n, address: 'Square 1' } })).id;
      const show = { venue_id: id.hall, starts_at: new Date('2026-01-01'), ends_at: new Date('2026-02-01') };
      await tx.exhibitions.createMany({ data: [{ ...show, title: 'Open', slug: `${P}-open` }, { ...show, title: 'Hidden', slug: `${P}-hidden`, is_active: false }] });
      id.house = (await tx.galleries.create({ data: { name: `${P} House`, slug: `${P}-house`, venue_id: id.hall, stripe_account_id: 'acct_private', eik: '123' } })).id;
      for (const [who, role] of [['owner', 'owner'], ['manager', 'manager'], ['finance', 'finance']] as const)
        await tx.gallery_staff.create({ data: { gallery_id: id.house, user_id: id[who], role, status: 'active' } });
      const lot = async (data: object) => (await tx.art_lots.create({ data: { artwork_id: id.sea, gallery_id: id.house, sale_mode: 'auction', status: 'catalogued', reserve_price_cents: 777n, ...data } })).id;
      id.lot = await lot({}); id.secretLot = await lot({ status: 'draft' });
      const item = async (status: string) => {
        const auction = await tx.auction.create({ data: { title: `Auction ${status}`, slug: `${P}-${status}`, status, starts_at: new Date(), ends_at: new Date() } });
        return (await tx.auctionItem.create({ data: { auction_id: auction.id, art_lot_id: id.lot, lot_number: 7 } })).id;
      };
      id.item = await item('published'); id.secretItem = await item('draft');
    });
  }, 60_000);
  afterAll(async () => { await cleanup(); await db.$disconnect(); }, 60_000);

  describe('galleries', () => {
    it('are made by staff with checked data and an address of our own', async () => {
      const made = await galleries.createGallery({ name: `${P} Нова`, slug: 'mine', stripe_account_id: 'acct_x', website: 'https://example.com', contact_email: 'a@example.com', venue_id: n('hall'), type: null });
      expect(made).toMatchObject({ type: 'private', status: 'active', slug: expect.stringMatching(/^gallerydb-нова-[0-9a-f]{8}$/), website: 'https://example.com/', venue_id: id.hall, created_at: expect.any(Date) });
      expect(await db.galleries.findUnique({ where: { id: made.id } })).toMatchObject({ stripe_account_id: null });
      expect((await galleries.createGallery({ name: `${P} Later`, status: 'inactive' })).status).toBe('inactive');
      const listed = (await galleries.listGalleries({ per_page: 100 })).data.map((row) => row.name);
      expect(listed).toContain(`${P} Нова`); expect(listed).not.toContain(`${P} Later`);
      for (const [field, value] of [['name', undefined], ['name', 5], ['type', 'x'], ['website', 'javascript:alert(1)'], ['contact_email', 'abc'], ['venue_id', NO_ID], ['venue_id', 'abc'], ['eik', 'x'.repeat(21)], ['status', 'suspended']] as const)
        await refused(galleries.createGallery({ name: `${P} Wrong`, [field]: value }), field);
      for (const query of [{ status: 'x' }, { type: 'x' }, { type: ['private', 'public'] }]) await refused(galleries.listGalleries(query), Object.keys(query)[0]!);
    });

    it('are changed by a manager, field by field, but not the status or the payment account', async () => {
      const change = (dto: object, who: 'manager' | 'owner' | 'admin' = 'manager', role = who === 'admin' ? 'admin' : 'buyer') => galleries.updateGallery(house(), n(who), role, dto as any);
      expect(await change({ legal_name: 'House Ltd', website: '', stripe_account_id: 'acct_thief' })).toMatchObject({ legal_name: 'House Ltd', website: null, eik: '123', name: `${P} House` });
      expect(await db.galleries.findUnique({ where: { id: id.house } })).toMatchObject({ stripe_account_id: 'acct_private', slug: `${P}-house` });
      await expect(change({ legal_name: 'x' }, 'owner')).rejects.toThrow(ForbiddenException);
      await refused(change({ status: 'inactive' }), 'status');
      for (const [field, value] of [['name', null], ['name', ''], ['type', 'x'], ['venue_id', NO_ID], ['contact_email', 'abc'], ['website', 'javascript:alert(1)']] as const) await refused(change({ [field]: value }), field);
      await refused(change({ status: 'suspended' }, 'admin'), 'status');
    });

    it('everybody sees the page of a gallery, without its payment account and the reserve prices', async () => {
      const page = await galleries.getGalleryProfile(`${P}-house`);
      expect(page).toMatchObject({
        gallery: { id: id.house, venue: { name: 'Hall', address: 'Square 1' } }, exhibitions: [{ title: 'Open' }],
        active_lots: [{ id: id.lot, artwork: { slug: `${P}-sea` } }], staff: [{ role: 'owner', user: { id: id.owner, name: 'Name of owner' } }, { role: 'manager' }, { role: 'finance' }],
      });
      expect(await galleries.listStaff(house())).toEqual(page.staff);
      const text = JSON.stringify([page, await galleries.getGallery(house()), await galleries.listGalleryLots(house())], (_key, value) => (typeof value === 'bigint' ? String(value) : value));
      for (const secret of ['acct_private', '777', '@test.invalid']) expect(text).not.toContain(secret);
      await db.artworks.update({ where: { id: id.sea }, data: { status: 'archived' } });
      expect((await galleries.getGalleryProfile(house())).active_lots).toEqual([]); // nobody else sees such a work
      expect(await galleries.listGalleryLots(house())).toEqual([]);
      await db.artworks.update({ where: { id: id.sea }, data: { status: 'listed' } });
      const alone = await galleries.createGallery({ name: `${P} Alone` });
      expect(await galleries.getGalleryProfile(String(alone.id))).toMatchObject({ gallery: { venue: null }, exhibitions: [], active_lots: [], staff: [] });
      await expect(galleries.getGalleryProfile(`${P}-none`)).rejects.toThrow(NotFoundException);
    });

    it('a name is public only when that person agreed, and everybody can leave', async () => {
      const names = async () => (await galleries.getGalleryProfile(house())).staff.map(({ user }) => user.name);
      await galleries.addStaff(house(), n('owner'), 'buyer', { user_id: n('artist'), role: 'sales' });
      expect(await names()).not.toContain('Name of artist');
      expect((await galleries.listStaff(house())).at(-1)).toMatchObject({ user: { id: id.artist, name: null } });
      expect((await galleries.myGalleries(n('artist'))).data).toMatchObject([{ role: 'sales', accepted_at: null, gallery: { id: id.house } }]);
      await expect(galleries.acceptRole(house(), n('buyer'))).rejects.toThrow(NotFoundException);
      await galleries.acceptRole(house(), n('artist'));
      expect(await names()).toContain('Name of artist');

      await expect(galleries.removeStaff(house(), n('manager'), n('artist'), 'buyer')).rejects.toThrow(ForbiddenException);
      await galleries.removeStaff(house(), n('artist'), n('artist'), 'buyer');
      expect((await galleries.myGalleries(n('artist'))).data).toEqual([]);
      await expect(galleries.removeStaff(house(), n('owner'), n('owner'), 'buyer')).rejects.toThrow('last owner');
      await db.gallery_staff.deleteMany({ where: { gallery_id: id.house, user_id: id.artist } });
    });

    it('people get roles from an owner or staff, and an earlier role comes back in its own row', async () => {
      const add = (dto: object, who: 'owner' | 'manager' = 'owner') => galleries.addStaff(house(), n(who), 'buyer', dto as any);
      const change = (row: { id: bigint }, role: unknown) => galleries.updateStaff(house(), Number(row.id), n('owner'), 'buyer', { role });
      const roles = () => db.gallery_staff.findMany({ where: { gallery_id: id.house, user_id: id.buyer }, orderBy: { id: 'asc' }, select: { role: true, status: true } });
      await expect(add({ user_id: n('buyer'), role: 'sales' }, 'manager')).rejects.toThrow(ForbiddenException);
      for (const [dto, field] of [[{ role: 'sales' }, 'user_id'], [{ user_id: 'abc', role: 'sales' }, 'user_id'], [{ user_id: NO_ID, role: 'sales' }, 'user_id does not exist'], [{ user_id: n('buyer'), role: 'king' }, 'role']] as const) await refused(add(dto), field);

      const [first, again] = await Promise.all([add({ user_id: n('buyer'), role: 'finance' }), add({ user_id: n('buyer'), role: 'finance' })]); // a double click
      expect(again.id).toBe(first.id);
      await galleries.removeStaff(house(), n('buyer'), n('owner'), 'buyer');
      await refused(change(first, 'curator'), 'any more');
      const sales = await add({ user_id: n('buyer'), role: 'sales' });
      expect(await change(sales, 'finance')).toMatchObject({ id: first.id, role: 'finance', status: 'active' });
      expect(await roles()).toEqual([{ role: 'finance', status: 'active' }, { role: 'sales', status: 'revoked' }]);
      const curator = await add({ user_id: n('buyer'), role: 'curator' });
      await refused(change(curator, 'finance'), 'already has');
      await refused(change(curator, 'manager'), 'role');

      // A manager changes other roles, but appoints no owner, not even themselves.
      const own = await db.gallery_staff.findFirstOrThrow({ where: { gallery_id: id.house, user_id: id.manager } });
      const byManager = (row: { id: bigint }, role: string) => galleries.updateStaff(house(), Number(row.id), n('manager'), 'buyer', { role });
      await expect(byManager(own, 'owner')).rejects.toThrow(ForbiddenException);
      const boss = await db.gallery_staff.findFirstOrThrow({ where: { gallery_id: id.house, role: 'owner', status: 'active' } });
      await expect(byManager(boss, 'sales')).rejects.toThrow(ForbiddenException);
      expect(await byManager(curator, 'sales')).toMatchObject({ role: 'sales' });
      await expect(change({ id: BigInt(NO_ID) }, 'sales')).rejects.toThrow(NotFoundException);
    });

    it('there is always an owner, also when two leave at the same moment', async () => {
      const row = (who: 'owner' | 'second') => db.gallery_staff.findFirstOrThrow({ where: { gallery_id: id.house, user_id: id[who], role: 'owner' } });
      const step = async (who: 'owner' | 'second') => galleries.updateStaff(house(), Number((await row(who)).id), n(who), 'buyer', { role: 'curator' });
      await refused(step('owner'), 'last owner');
      await refused(galleries.removeStaff(house(), n('owner'), n('admin'), 'admin'), 'last owner');
      await galleries.addStaff(house(), n('admin'), 'admin', { user_id: n('second'), role: 'owner' });
      const results = await Promise.allSettled([galleries.removeStaff(house(), n('owner'), n('admin'), 'admin'), galleries.removeStaff(house(), n('second'), n('admin'), 'admin')]);
      expect(results.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected']);
      expect(await db.gallery_staff.count({ where: { gallery_id: id.house, role: 'owner', status: 'active' } })).toBe(1);
    });
  });

  describe('payouts', () => {
    const sale = (key: string, gross_cents: number, lines: object[], extra: object = {}) => db.settlements.create({ data: {
      stripe_payment_intent_id: `pi_${P}_${key}`, stripe_event_id: 'evt', gross_cents, currency: 'EUR', profile_key: 'p', profile_version: 1, artist_bps: 4500, fund_bps: 4500, ops_bps: 1000,
      artist_cents: 0, fund_cents: 0, ops_cents: 0, created_at: new Date(), ...extra, settlement_lines: { create: lines as any },
    }, include: { settlement_lines: true } });

    it('an artist sees all own shares, also those that name them the old way, and nobody else sees them', async () => {
      await sale('new', 1000, [{ recipient_type: 'artist', user_id: id.artist, legal_entity_id: id.artist, entity_name: 'A', amount_cents: 450 }, { recipient_type: 'fund', legal_entity_id: id.artist, amount_cents: 450 }]);
      await sale('old', 2000, [{ recipient_type: 'artist', legal_entity_id: id.artist, amount_cents: 900, status: 'transferred' }]);
      await sale('book', 300, [{ recipient_type: 'author', legal_entity_id: id.artist, amount_cents: 210, status: 'processing' }, { recipient_type: 'co_author', user_id: id.buyer, amount_cents: 5 }]);
      const back = await sale('back', 700, [{ recipient_type: 'artist', user_id: id.artist, amount_cents: 315, status: 'canceled' }], { status: 'refunded' });
      await sale('usd', 50, [{ recipient_type: 'artist', user_id: id.artist, currency: 'USD', amount_cents: 20 }], { currency: 'USD' });
      await withoutForeignKeys((tx) => tx.refund_lines.create({ data: { refund_id: 0n, settlement_line_id: back.settlement_lines[0]!.id, amount_cents: 315, recipient_type: 'artist' } }));

      const mine = await payouts.artistPayouts(n('artist'), { per_page: 2 });
      expect(mine.meta).toMatchObject({ total: 5, last_page: 3 });
      expect(mine.summary.sort((a, b) => a.currency.localeCompare(b.currency))).toEqual([
        { currency: 'EUR', allocated_cents: 1875, pending_cents: 660, transferred_cents: 900, reversed_cents: 315, gross_cents: 3300, settlement_count: 4 },
        { currency: 'USD', allocated_cents: 20, pending_cents: 20, transferred_cents: 0, reversed_cents: 0, gross_cents: 50, settlement_count: 1 },
      ]);
      expect(mine.data[0]).toEqual({
        id: expect.any(BigInt), settlement_id: expect.any(BigInt), recipient_type: 'artist', amount_cents: 20, currency: 'USD', status: 'pending', stripe_transfer_id: null, refunded_cents: 0, subject: null,
        settlement: { gross_cents: 50, profile_key: 'p', artist_bps: 4500, status: 'pending', created_at: expect.any(Date) },
      });
      expect((await payouts.artistPayouts(n('buyer'))).data).toMatchObject([{ recipient_type: 'co_author', amount_cents: 5 }]);
      expect(await payouts.artistPayouts(n('second'))).toMatchObject({ summary: [], data: [], meta: { total: 0 } });
    });

    it('an artist reads which work or book was sold, and not who bought it', async () => {
      const line = { recipient_type: 'artist', user_id: id.admin, amount_cents: 45 };
      await db.bid.create({ data: { auction_item_id: id.item, user_id: id.buyer, amount_cents: 100n, status: 'won', stripe_payment_intent_id: `pi_${P}_won` } });
      await db.sell_now_offers.create({ data: { art_lot_id: id.lot, buyer_id: id.buyer, offered_price_cents: 100n, status: 'paid', stripe_payment_intent_id: `pi_${P}_direct` } });
      const book = await db.book.create({ data: { title: 'Rivers', slug: `${P}-rivers`, status: 'published', owner_id: id.admin } as any });
      const purchase = await db.book_purchases.create({ data: {
        buyer_id: id.buyer, book_id: book.id, price_cents: 100, gross_cents: 100, split_base_cents: 100, profile_key: 'p', profile_version: 1, author_bps: 1, fund_bps: 1, ops_bps: 1, idempotency_key: `${P}-rivers`,
      } });
      await sale('won', 100, [line]); await sale('direct', 100, [line]); await sale('read', 100, [{ ...line, recipient_type: 'author' }], { book_purchase_id: purchase.id });
      const { data } = await payouts.artistPayouts(n('admin'));
      const sea = { type: 'artwork', title: 'sea', slug: `${P}-sea` };
      expect(data.map(({ subject }) => subject)).toEqual([{ type: 'book', title: 'Rivers', slug: `${P}-rivers` }, sea, sea]);
      for (const key of ['stripe_payment_intent_id', 'buyer_id']) expect(data.flatMap((row) => [...Object.keys(row), ...Object.keys(row.settlement)])).not.toContain(key);
    });

    it('after a partial refund a recipient still has the rest, before and after it was paid out', async () => {
      const line = { recipient_type: 'artist', user_id: id.second, amount_cents: 450 };
      const waits = await sale('part-1', 1000, [line]);
      const [sent] = [await sale('part-2', 1000, [{ ...line, status: 'reversed', stripe_transfer_id: 'tr_1' }])];
      await withoutForeignKeys(async (tx) => {
        for (const [i, { settlement_lines: [row] }] of [waits, sent].entries())
          await tx.refund_lines.create({ data: { refund_id: BigInt(i), settlement_line_id: row!.id, amount_cents: 45, recipient_type: 'artist', status: 'reversed' } });
      });
      const { summary, data } = await payouts.artistPayouts(n('second'));
      expect(summary).toEqual([{ currency: 'EUR', allocated_cents: 900, pending_cents: 405, transferred_cents: 405, reversed_cents: 90, gross_cents: 2000, settlement_count: 2 }]);
      expect(data.map(({ amount_cents, refunded_cents }) => [amount_cents, refunded_cents])).toEqual([[450, 45], [450, 45]]);
    });

    it('every line is in one place, and a transfer that a refund stopped is not called sent', async () => {
      const line = { recipient_type: 'artist', user_id: id.manager, amount_cents: 100 };
      await sale('places', 1000, [
        ...Object.values(settlement_lines_status).filter((status) => status !== 'reversal_pending').map((status) => ({ ...line, status })),
        { ...line, amount_cents: 7, status: 'reversal_pending' }, { ...line, amount_cents: 5, status: 'reversal_pending', stripe_transfer_id: 'tr_2' },
      ]);
      expect((await payouts.artistPayouts(n('manager'))).summary).toMatchObject([{ allocated_cents: 512, pending_cents: 207, transferred_cents: 205, reversed_cents: 100 }]);
    });

    it('a gallery sees only lines of a gallery, and only its owner and finance staff', async () => {
      await sale('house', 1000, [{ recipient_type: 'ops', entity_role: 'gallery', entity_name: `${P} House`, amount_cents: 100 }, { recipient_type: 'fund', entity_role: 'fund', entity_name: `${P} House`, amount_cents: 450 }]);
      expect(await payouts.galleryPayouts(n('house'), n('finance'))).toMatchObject({ gallery: { id: id.house }, summary: [{ allocated_cents: 100, gross_cents: 1000 }], data: [{ amount_cents: 100 }], meta: { total: 1 } });
      for (const who of ['manager', 'artist', 'admin'] as const) await expect(payouts.galleryPayouts(n('house'), n(who))).rejects.toThrow(ForbiddenException);
      await expect(payouts.galleryPayouts(NO_ID, n('finance'))).rejects.toThrow(NotFoundException);
    });
  });

  it('the watchlist says what each thing is, but nothing about what is not public', async () => {
    const watch = (subject_type: string, subject_id: unknown) => profile.addToWatchlist(n('buyer'), { subject_type, subject_id });
    const THINGS = [['artwork', 'sea'], ['artwork', 'draft'], ['auction_item', 'item'], ['auction_item', 'secretItem'], ['art_lot', 'lot'], ['art_lot', 'secretLot']] as const;
    const secret = async (hidden: boolean) => {
      await db.artworks.update({ where: { id: id.draft }, data: { status: hidden ? 'draft' : 'listed' } });
      await db.art_lots.update({ where: { id: id.secretLot }, data: { status: hidden ? 'draft' : 'catalogued' } });
      await db.auctionItem.update({ where: { id: id.secretItem }, data: { auction: { update: { status: hidden ? 'draft' : 'published' } } } });
    };
    for (const [type, key] of THINGS.filter(([, name]) => name === 'draft' || name.startsWith('secret'))) await expect(watch(type, n(key))).rejects.toThrow(NotFoundException);
    await secret(false);
    for (const [type, key] of THINGS) {
      const [one, two] = await Promise.all([watch(type, n(key)), watch(type, n(key))]); // a double click
      expect(one.id).toBe(two.id);
    }
    await secret(true);
    const { data, meta } = await profile.getWatchlist(n('buyer'));
    expect(meta.total).toBe(6);
    const subject = (type: string, key: keyof typeof id) => data.find((row) => row.subject_type === type && row.subject_id === id[key])?.subject;
    const sea = { id: id.sea, slug: `${P}-sea`, title: 'sea', image_derivatives: { thumb: 't.webp' } };
    expect(subject('artwork', 'sea')).toEqual({ ...sea, status: 'listed' });
    expect(subject('auction_item', 'item')).toMatchObject({ lot_number: 7, auction: { slug: `${P}-published` }, artwork: sea });
    expect(subject('art_lot', 'lot')).toMatchObject({ status: 'catalogued', artwork: sea });
    expect([subject('artwork', 'draft'), subject('auction_item', 'secretItem'), subject('art_lot', 'secretLot')]).toEqual([null, null, null]);
    expect(Object.keys(subject('art_lot', 'lot')!)).not.toContain('reserve_price_cents');

    await db.artworks.update({ where: { id: id.sea }, data: { deleted_at: new Date() } });
    expect((await profile.getWatchlist(n('buyer'), { per_page: 100 })).data.find((row) => row.subject_type === 'artwork' && row.subject_id === id.sea)).toMatchObject({ subject: null });
    await db.artworks.update({ where: { id: id.sea }, data: { deleted_at: null, status: 'archived' } });
    const gone = (await profile.getWatchlist(n('buyer'), { per_page: 100 })).data.filter((row) => [id.sea, id.item, id.lot].includes(row.subject_id));
    await db.artworks.update({ where: { id: id.sea }, data: { status: 'listed' } });
    expect(gone.map((row) => row.subject)).toEqual([null, null, null]); // the work, its place in an auction and its lot
    await expect(watch('artwork', n('deleted'))).rejects.toThrow(NotFoundException);
    await refused(watch('artwork', '5'), 'subject_id'); await refused(profile.addToWatchlist(n('buyer'), {}), 'subject_type');
  });
});
