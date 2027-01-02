/**
 * Answers that the comparison with Laravel (scripts/compare-answers.mjs) showed to be incomplete, on a real MariaDB:
 * bids and wins, lots and offers, consents, applications, and the reports of the staff.
 *
 * Requires DATABASE_URL pointing to a migrated database named exactly arteuction_test.
 */
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { AdminService } from './admin/admin.service';
import { OpsService } from './admin/ops.service';
import { ArtLotService } from './art-lot/art-lot.service';
import { ArtistApplicationService } from './artist-application/artist-application.service';
import { ArtworkService } from './artwork/artwork.service';
import { AuctionFulfillmentService } from './auction/auction-fulfillment.service';
import { AuctionService } from './auction/auction.service';
import type { AuthenticatedUser } from './auth/auth.types';
import { ConsignmentService } from './consignment/consignment.service';
import { GovernanceService } from './governance/governance.service';
import { BookContentService } from './library/book-content.service';
import { PrismaService } from './prisma.service';
import { ProfileService } from './profile/profile.service';

const describeWithDb = process.env.DATABASE_URL ? describe : describe.skip;
const P = 'answers'; // prefix of every row this suite creates
const DAY = 864e5;

describeWithDb('Complete answers on MariaDB', () => {
  let db: PrismaService;
  const id: Record<string, bigint> = {};
  const n = (key: string) => Number(id[key]);
  const as = (key: string, role: string) => ({ id: n(key), role, email: `${P}-${key}@test.invalid`, emailVerifiedAt: null }) as AuthenticatedUser;
  const refused = (work: Promise<unknown>, message: string) => expect(work).rejects.toThrow(expect.objectContaining({ status: 422, message: expect.stringContaining(message) }));

  async function cleanup() {
    const users = `(SELECT id FROM users WHERE email LIKE '${P}-%')`;
    const works = `(SELECT id FROM artworks WHERE slug LIKE '${P}-%')`;
    const lots = `(SELECT id FROM art_lots WHERE artwork_id IN ${works})`;
    const items = `(SELECT id FROM auction_items WHERE art_lot_id IN ${lots})`;
    const lines = `(SELECT id FROM settlement_lines WHERE entity_name LIKE '${P}-%')`;
    await db.$transaction(async (tx) => {
      await tx.$executeRawUnsafe('SET FOREIGN_KEY_CHECKS = 0');
      for (const sql of [
        `DELETE FROM transfer_outbox WHERE settlement_line_id IN ${lines}`, `DELETE FROM settlement_lines WHERE entity_name LIKE '${P}-%'`,
        `DELETE FROM settlements WHERE stripe_payment_intent_id LIKE 'pi_${P}%'`,
        `DELETE FROM user_consents WHERE user_id IN ${users}`, `DELETE FROM governance_policies WHERE version LIKE '${P}-%'`,
        `DELETE FROM artist_applications WHERE artist_profile_id IN (SELECT id FROM artist_profiles WHERE user_id IN ${users})`, `DELETE FROM artist_profiles WHERE user_id IN ${users}`,
        `DELETE FROM book_authors WHERE author_id IN ${users}`, `DELETE FROM books WHERE slug LIKE '${P}-%'`,
        `DELETE FROM artwork_evidence WHERE artwork_id IN ${works}`,
        `DELETE FROM auction_fulfillments WHERE auction_item_id IN ${items}`, `DELETE FROM reserves WHERE auction_item_id IN ${items}`,
        `DELETE FROM bids WHERE auction_item_id IN ${items}`, `DELETE FROM auction_items WHERE art_lot_id IN ${lots}`, `DELETE FROM auctions WHERE slug LIKE '${P}-%'`,
        `DELETE FROM sell_now_offers WHERE art_lot_id IN ${lots}`, `DELETE FROM domain_events WHERE aggregate_type = 'ArtLot' AND aggregate_id IN ${lots}`,
        `DELETE FROM art_lots WHERE artwork_id IN ${works}`, `DELETE FROM consignments WHERE artwork_id IN ${works}`, `DELETE FROM artworks WHERE slug LIKE '${P}-%'`,
        `DELETE FROM admin_audit_log WHERE actor_id IN ${users}`, `DELETE FROM users WHERE email LIKE '${P}-%'`,
      ]) await tx.$executeRawUnsafe(sql);
      await tx.$executeRawUnsafe('SET FOREIGN_KEY_CHECKS = 1');
    }, { timeout: 30_000 });
  }

  let works = 0;
  const work = async () => (await db.artworks.create({ data: { user_id: id.artist!, title: 'Work', slug: `${P}-${++works}`, medium: 'painting', status: 'listed' } })).id;
  /** An item with three bids: 100 and 300 of the buyer, 200 of the rival. */
  async function item(status: 'open' | 'sold' | 'reserve_not_met', auction: 'live' | 'draft' = 'live', data: object = {}) {
    const lot = await db.art_lots.create({ data: { artwork_id: await work(), consignor_id: id.artist!, status: 'active' } });
    const row = await db.auctionItem.create({ data: { auction_id: id[auction]!, art_lot_id: lot.id, lot_number: ++works, status, ...data } });
    const bids = [];
    for (const [who, amount, type] of [['buyer', 100n, 'live'], ['rival', 200n, 'live'], ['buyer', 300n, 'proxy']] as const)
      bids.push(await db.bid.create({ data: { auction_item_id: row.id, user_id: id[who]!, amount_cents: amount, bid_type: type, status: amount === 300n ? (status === 'sold' ? 'won' : 'accepted') : 'outbid', created_at: new Date() } }));
    if (status === 'sold') await db.auctionItem.update({ where: { id: row.id }, data: { winning_bid_id: bids[2]!.id } });
    return { id: Number(row.id), lot: lot.id };
  }

  beforeAll(async () => {
    db = new PrismaService();
    await db.$connect();
    const [{ name }] = await db.$queryRaw<[{ name: string }]>`SELECT DATABASE() AS name`;
    if (name !== 'arteuction_test') throw new Error(`Refusing to write to database "${name}"`);
    await cleanup();
    for (const [key, role] of [['artist', 'artist'], ['buyer', 'buyer'], ['rival', 'buyer'], ['admin', 'admin']] as const)
      id[key] = (await db.user.create({ data: { name: `Name of ${key}`, email: `${P}-${key}@test.invalid`, password: 'x', role } as any })).id;
    for (const status of ['live', 'draft'] as const)
      id[status] = (await db.auction.create({ data: { title: status, slug: `${P}-${status}`, status, currency: 'EUR', starts_at: new Date(Date.now() - DAY), ends_at: new Date(Date.now() + DAY) } })).id;
  }, 60_000);
  afterAll(async () => { await cleanup(); await db.$disconnect(); }, 60_000);

  describe('bids', () => {
    it('while a lot is open everybody sees their own, afterwards all, and never which were automatic', async () => {
      const auctions = new AuctionService(db);
      const open = await item('open');
      const amounts = async (lot: number, who: string, query = {}) => (await auctions.getBidHistory(lot, n(who), query)).data.map((bid) => Number(bid.amount_cents));
      expect(await amounts(open.id, 'buyer')).toEqual([300, 100]);
      expect(await amounts(open.id, 'rival')).toEqual([200]);
      expect(await amounts(open.id, 'artist')).toEqual([]);

      const sold = await item('sold');
      expect(await amounts(sold.id, 'rival')).toEqual([300, 200, 100]);
      expect(await amounts(sold.id, 'rival', { page: 2, per_page: 2 })).toEqual([100]);
      for (const shown of [(await auctions.getBidHistory(sold.id, n('buyer'))).data[0]!, (await auctions.listBidsForItem(`${P}-live`, open.id))[0]!]) {
        expect(shown).not.toHaveProperty('bid_type');
        expect(shown).not.toHaveProperty('user_id');
      }
      await expect(auctions.getBidHistory((await item('open', 'draft')).id, n('buyer'))).rejects.toThrow(NotFoundException);
    });

    it('my bids are one row for each lot, with how it stands and whether the money is reserved', async () => {
      const mine = async (lot: number, who = 'buyer') => (await new ProfileService(db).getUserBids(n(who), 1, 100)).data.filter((row) => row.id === BigInt(lot));
      const reserve = (lot: number) => db.bid.updateMany({ where: { auction_item_id: lot }, data: { payment_status: 'authorized', authorization_expires_at: new Date(Date.now() + DAY) } });
      const open = await item('open');
      expect(await mine(open.id)).toEqual([{
        id: BigInt(open.id), lot_number: expect.any(Number), status: 'open', currency: 'EUR', amount_cents: 300n, maximum_cents: null, result: 'leading', reserved: false,
        auction: { id: id.live, title: 'live', slug: `${P}-live`, status: 'live', ends_at: expect.any(Date) }, artwork: expect.objectContaining({ title: 'Work', slug: expect.stringContaining(P) }),
      }]);
      await reserve(open.id);
      expect(await mine(open.id)).toMatchObject([{ reserved: true }]);
      expect(await mine(open.id, 'rival')).toMatchObject([{ amount_cents: 200n, result: 'outbid', reserved: true }]); // until the lot closes
      expect(await mine(open.id, 'artist')).toEqual([]);

      const sold = await item('sold');
      await reserve(sold.id);
      expect(await mine(sold.id)).toMatchObject([{ result: 'won', reserved: true }]);
      expect(await mine(sold.id, 'rival')).toMatchObject([{ result: 'lost', reserved: false }]);
      await db.bid.updateMany({ where: { auction_item_id: sold.id }, data: { authorization_expires_at: new Date(Date.now() - DAY) } });
      expect(await mine(sold.id)).toMatchObject([{ reserved: false }]);

      const waiting = await item('reserve_not_met');
      await reserve(waiting.id);
      expect(await mine(waiting.id)).toMatchObject([{ result: 'waiting', reserved: true }]);
      expect(await mine(waiting.id, 'rival')).toMatchObject([{ result: 'lost', reserved: false }]);
      await db.bid.updateMany({ where: { auction_item_id: waiting.id }, data: { status: 'retracted' } });
      expect(await mine(waiting.id)).toEqual([]);

      const two = await new ProfileService(db).getUserBids(n('buyer'), 1, 1);
      expect(two).toMatchObject({ data: [{}], meta: { per_page: 1, current_page: 1 } });
      expect(two.meta.total).toBeGreaterThan(1);
    });

    it('the lots of an artwork name the announced or running auction, and whether they are the own ones', async () => {
      const artworks = new ArtworkService(db);
      const lots = async (lot: bigint, who: string | null, role = 'buyer') => {
        const { artwork_id } = await db.art_lots.findUniqueOrThrow({ where: { id: lot } });
        return (await artworks.listArtLots(String(artwork_id), who ? { id: n(who), role } : null)).data;
      };
      const open = await item('open');
      const shown = await lots(open.lot, null);
      expect(shown).toMatchObject([{ id: open.lot, own: false, buy_now_expires_at: null, auction: { id: id.live, title: 'live', status: 'live', item_status: 'open', starts_at: expect.any(Date), ends_at: expect.any(Date) } }]);
      for (const secret of ['reserve_price_cents', 'consignor_id', 'consignments', 'auction_items']) expect(shown[0]).not.toHaveProperty(secret);
      expect(await lots(open.lot, 'artist', 'artist')).toMatchObject([{ own: true }]);
      expect(await lots(open.lot, 'buyer')).toMatchObject([{ own: false }]);

      await db.auctionItem.create({ data: { auction_id: id.draft!, art_lot_id: open.lot, lot_number: ++works, status: 'pending' } });
      expect(await lots(open.lot, null)).toMatchObject([{ auction: { id: id.live } }]); // the newer one is a secret
      const secret = await item('open', 'draft');
      for (const who of [null, 'artist']) expect(await lots(secret.lot, who)).toMatchObject([{ auction: null }]);
    });

    it('the watchlist can be asked about one thing', async () => {
      const profile = new ProfileService(db);
      const [one, two] = [Number(await work()), Number(await work())];
      for (const artwork of [one, two]) await profile.addToWatchlist(n('rival'), { subject_type: 'artwork', subject_id: artwork });
      expect((await profile.getWatchlist(n('rival'), { subject_type: 'artwork', subject_id: String(one) })).data).toMatchObject([{ subject_id: BigInt(one) }]);
      expect((await profile.getWatchlist(n('rival'), { subject_type: 'art_lot', subject_id: String(one) })).data).toEqual([]);
      expect((await profile.getWatchlist(n('rival'))).meta.total).toBe(2);
      await refused(profile.getWatchlist(n('rival'), { subject_type: 'user' }), 'subject_type');
      await refused(profile.getWatchlist(n('rival'), { subject_id: 'x' }), 'subject_id');
      await db.watchlist.deleteMany({ where: { user_id: id.rival! } });
    });

    it('a win counts also when only the winning bid says who won', async () => {
      const won = await item('sold', 'live', { fulfillment_status: 'paid' });
      const wins = async (who: string) => (await new ProfileService(db).getWonItems(n(who), 1, 100)).data.map((row: any) => Number(row.id));
      expect(await wins('buyer')).toContain(won.id);
      expect(await wins('rival')).not.toContain(won.id);

      const fulfillment = new AuctionFulfillmentService(db);
      const address = { name: 'B', line1: 'Street 1', city: 'Vidin', postal_code: '3700', country: 'BG' };
      await expect(fulfillment.saveAddress(won.id, n('rival'), address)).rejects.toThrow(ForbiddenException);
      expect(await fulfillment.saveAddress(won.id, n('buyer'), address)).toMatchObject({ winner_user_id: id.buyer, shipping_city: 'Vidin' });

      await db.auctionItem.update({ where: { id: won.id }, data: { winner_user_id: id.rival } }); // the column goes first
      expect(await wins('buyer')).not.toContain(won.id);
      expect(await wins('rival')).toContain(won.id);
    });
  });

  describe('lots', () => {
    let lots: ArtLotService;
    beforeAll(() => { lots = new ArtLotService(db); });

    it('keep the split profile, which only staff choose', async () => {
      const create = async (who: string, role: string, fields: object) => lots.createArtLot(as(who, role), { artwork_id: Number(await work()), sale_mode: 'auction', ...fields });
      expect(await create('artist', 'artist', {})).toMatchObject({ split_profile_key: 'social_pilot_45_45_10', currency: 'EUR' });
      await expect(create('artist', 'artist', { split_profile_key: 'something_else' })).rejects.toThrow(ForbiddenException);
      await refused(create('admin', 'admin', { split_profile_key: 'something_else' }), 'split_profile_key');
      await refused(create('admin', 'admin', { consignment_id: 1 }), 'consignment_id');
      for (const currency of ['USD', 'eur', 5]) await refused(create('artist', 'artist', { currency }), 'currency must be EUR.');
      await refused(create('admin', 'admin', { gallery_id: 'x' }), 'gallery_id');
      await refused(create('admin', 'admin', { gallery_id: 999_999_999 }), 'does not exist');
      await refused(create('admin', 'admin', { sale_mode: ['auction'] }), 'sale_mode');
    });

    it('are listed by page, and a filter that means nothing is refused', async () => {
      const first = await lots.listArtLots({ per_page: '1' });
      expect(first).toMatchObject({ data: [{ status: expect.any(String), artworks: { slug: expect.any(String) } }], meta: { current_page: 1, per_page: 1 } });
      expect((await lots.listArtLots({ status: 'draft' })).data).toEqual([]);
      await refused(lots.listArtLots({ sale_mode: 'gift' }), 'sale_mode');
      await refused(lots.listArtLots({ gallery_id: 'x' }), 'gallery_id');
    });

    it('show the seller who offers what, and a buyer only their own offer', async () => {
      const { id: lot } = await db.art_lots.create({ data: { artwork_id: await work(), consignor_id: id.artist!, status: 'active' } });
      for (const [who, status] of [['buyer', 'submitted'], ['rival', 'rejected']] as const)
        await db.sell_now_offers.create({ data: { art_lot_id: lot, buyer_id: id[who]!, offered_price_cents: 5000n, status, notes: `From ${who}`, created_at: new Date() } });
      const offers = (who: string, role: string, query = {}) => lots.listSellNowOffers(String(lot), n(who), role, query);
      expect((await offers('artist', 'artist', { status: 'submitted' }))).toMatchObject({ data: [{ buyer: { id: id.buyer, name: 'Name of buyer' }, notes: 'From buyer', agreed_price_cents: null }], meta: { total: 1 } });
      expect((await offers('artist', 'artist')).meta.total).toBe(2);
      expect((await offers('rival', 'buyer')).data).toMatchObject([{ buyer: { name: 'Name of rival' } }]);
      await refused(offers('artist', 'artist', { status: 'x' }), 'status');
    });

    it('a consignment is checked before it is stored, and names its people', async () => {
      const consignments = new ConsignmentService(db);
      const artwork_id = Number(await work());
      const create = (fields: object) => consignments.createConsignment(as('artist', 'artist'), { artwork_id, ...fields });
      for (const [field, value] of [['commission_bps', 10_001], ['commission_bps', '5'], ['consignor_id', 'x'], ['gallery_id', 1.5], ['notes', 'x'.repeat(2001)], ['starts_at', 'soon'], ['ends_at', '2026-02-30']] as const)
        await refused(create({ [field]: value }), field);
      await refused(create({ starts_at: '2027-02-02', ends_at: '2027-02-01' }), 'after starts_at');
      const made = await create({ consignor_id: n('rival'), commission_bps: 1500, starts_at: '2027-02-01', notes: 'Fragile' });
      expect(await consignments.getConsignment(Number(made.id), n('artist'), 'artist')).toMatchObject({
        commission_bps: 1500, notes: 'Fragile', starts_at: new Date('2027-02-01T00:00:00Z'), artwork: { id: BigInt(artwork_id) }, gallery: null, owner: { name: 'Name of artist' }, consignor: { id: BigInt(n('rival')), name: null }, // who has agreed to nothing
      });
      await expect(consignments.getConsignment(Number(made.id), n('buyer'), 'buyer')).rejects.toThrow(ForbiddenException);
      const listed = async (who: string, query = {}) => (await consignments.listConsignments(n(who), 'buyer', query)).data.map((row) => row.id);
      expect(await listed('rival')).toEqual([made.id]);
      expect(await listed('rival', { status: 'active' })).toEqual([]);
      expect(await listed('buyer')).toEqual([]);
    });
  });

  it('a consent proves who agreed to which version, when and from where', async () => {
    const governance = new GovernanceService(db);
    const policy = async (version: string, is_active: boolean) => Number((await db.governance_policies.create({ data: { type: 'privacy_policy', version: `${P}-${version}`, effective_from: new Date('2026-01-01'), is_active, content_url: 'https://example.com/privacy' } })).id);
    const [current, old] = [await policy('2', true), await policy('1', false)];
    await expect(governance.giveConsent(n('buyer'), 999_999_999)).rejects.toThrow(NotFoundException);
    await refused(governance.giveConsent(n('buyer'), old), 'is not active');
    await expect(governance.withdrawConsent(n('buyer'), current)).rejects.toThrow(NotFoundException);

    const [given, twin] = await Promise.all([1, 2].map(() => governance.giveConsent(n('buyer'), current, '203.0.113.9', 'x'.repeat(600)))); // a double click
    expect(twin!.id).toBe(given!.id);
    const row = () => db.user_consents.findUniqueOrThrow({ where: { id: given!.id } });
    expect(await row()).toMatchObject({ ip_address: '203.0.113.9', user_agent: 'x'.repeat(512), withdrawn_at: null, created_at: expect.any(Date), updated_at: expect.any(Date) });

    const before = new Date('2026-06-01T00:00:00Z');
    await governance.withdrawConsent(n('buyer'), current);
    await db.user_consents.update({ where: { id: given!.id }, data: { withdrawn_at: before } });
    expect(await governance.withdrawConsent(n('buyer'), current)).toMatchObject({ withdrawn_at: before });

    await db.governance_policies.update({ where: { id: current }, data: { is_active: false } });
    expect(await governance.myConsents(n('buyer'))).toMatchObject([{ id: given!.id, withdrawn_at: before, policy: { type: 'privacy_policy', version: `${P}-2`, content_url: 'https://example.com/privacy' } }]);
    await db.governance_policies.update({ where: { id: current }, data: { is_active: true } });
    expect(await governance.giveConsent(n('buyer'), current, undefined, 'New browser')).toMatchObject({ id: given!.id, withdrawn_at: null });
    expect(await row()).toMatchObject({ ip_address: null, user_agent: 'New browser' });
  });

  it('an identity document cannot be sent, and staff learn that one was sent elsewhere', async () => {
    const applications = new ArtistApplicationService(db);
    await refused(applications.createApplication(n('rival'), { id_document_path: 'passport.pdf' }), 'id_document_path');
    const profile = await db.artist_profiles.create({ data: { user_id: id.artist!, display_name: 'A', slug: `${P}-artist`, status: 'under_review' } });
    const { id: application } = await db.artist_applications.create({ data: { artist_profile_id: profile.id, status: 'submitted', version: 1, id_document_path: 'ids/1.pdf' } });
    const shown = await applications.getApplication(Number(application), as('admin', 'admin'));
    expect(shown).toMatchObject({ has_id_document: true });
    expect(JSON.stringify(shown, (_key, value) => (typeof value === 'bigint' ? Number(value) : value))).not.toContain('ids/1.pdf');
  });

  it('the authors of a draft are for its owner and staff', async () => {
    const content = new BookContentService(db, {} as any);
    const book = await db.book.create({ data: { owner_id: id.artist!, title: 'Draft', slug: `${P}-draft`, status: 'draft' } as any });
    await db.bookAuthor.create({ data: { book_id: book.id, author_id: id.artist!, share_bps: 10_000, sort_order: 1 } });
    for (const viewer of [as('artist', 'artist'), as('admin', 'admin')]) expect((await content.authors(book.slug, viewer)).data).toHaveLength(1);
    for (const viewer of [null, as('buyer', 'buyer')]) await expect(content.authors(book.slug, viewer)).rejects.toThrow(NotFoundException);
    await db.book.update({ where: { id: book.id }, data: { status: 'published' } });
    expect((await content.authors(book.slug)).data).toHaveLength(1);
  });

  it('staff see the document of a proof of authenticity, others only that it exists', async () => {
    const artwork = await work();
    await db.artwork_evidence.create({ data: { artwork_id: artwork, type: 'certificate', issuer: 'Museum', document_path: 'evidence/1.pdf', notes: 'Checked by phone', verification_status: 'verified', visibility: 'public' } as any });
    const evidence = async (viewer: any) => { const list: any = await new ArtworkService(db).listEvidence(String(artwork), viewer); return (list.data ?? list)[0]; };
    expect(await evidence(as('admin', 'admin'))).toMatchObject({ document_path: 'evidence/1.pdf', notes: 'Checked by phone' });
    expect(Object.keys(await evidence(null))).not.toEqual(expect.arrayContaining(['document_path']));
    expect(await evidence(null)).toMatchObject({ issuer: 'Museum' });
  });

  describe('reports of the staff', () => {
    it('lots below their reserve have pages and say which lot it is', async () => {
      const ops = new OpsService(db);
      const items = [await item('reserve_not_met'), await item('reserve_not_met')];
      for (const { id: auction_item_id } of items) await db.reserves.create({ data: { auction_item_id, reserve_price_cents: 500n, highest_bid_cents: 300n, created_at: new Date() } });
      const { meta: { total } } = await ops.openReserves();
      const last = await ops.openReserves({ per_page: '1', page: String(total) });
      expect(last).toMatchObject({ data: [{ auction_item_id: BigInt(items[1]!.id), auction_item: { art_lot_id: items[1]!.lot, status: 'reserve_not_met' } }], meta: { total, last_page: total } });
      expect((await ops.pendingDomainEvents()).meta).toMatchObject({ current_page: 1, per_page: 50 });
    });

    it('a transfer says for which sale and whom it is', async () => {
      const settlement = await db.settlements.create({ data: {
        stripe_payment_intent_id: `pi_${P}_1`, stripe_event_id: `evt_${P}_1`, gross_cents: 10_000, currency: 'EUR', profile_key: 'social_pilot_45_45_10', profile_version: 1,
        artist_bps: 4500, fund_bps: 4500, ops_bps: 1000, artist_cents: 4500, fund_cents: 4500, ops_cents: 1000,
      } });
      const line = await db.settlement_lines.create({ data: { settlement_id: settlement.id, recipient_type: 'artist', entity_name: `${P}-artist`, amount_cents: 4500, currency: 'EUR' } });
      const row = await db.transfer_outbox.create({ data: { settlement_line_id: line.id, amount_cents: 4500, currency: 'EUR', stripe_account_id: 'acct_1', stripe_idempotency_key: `${P}-1` } });
      const admin = new AdminService(db);
      expect(await admin.getTransferOutboxItem(Number(row.id))).toMatchObject({ id: row.id, settlement_line: { settlement_id: settlement.id, entity_name: `${P}-artist`, amount_cents: 4500 } });
      expect((await admin.listTransferOutbox({ per_page: '1' })).data).toMatchObject([{ id: row.id, settlement_id: settlement.id, entity_name: `${P}-artist` }]);
    });
  });
});
