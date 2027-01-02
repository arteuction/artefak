/**
 * Lots, consignments and disputes on a real MariaDB: rules, access and the stored rows.
 *
 * Requires DATABASE_URL pointing to a migrated database named exactly arteuction_test.
 */
import { ForbiddenException, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import type { AuthenticatedUser } from '../auth/auth.types';
import { ArtworkService } from '../artwork/artwork.service';
import { ConsignmentService } from '../consignment/consignment.service';
import { DisputeService } from '../dispute/dispute.service';
import { SellNowService } from '../sell-now/sell-now.service';
import { PrismaService } from '../prisma.service';
import { ProfileService } from '../profile/profile.service';
import { ArtLotService } from './art-lot.service';
import { markLotSold } from './mark-lot-sold';

const describeWithDb = process.env.DATABASE_URL ? describe : describe.skip;
const P = 'lcd'; // prefix of every row this suite creates

describeWithDb('Lots, consignments and disputes on MariaDB', () => {
  let db: PrismaService;
  let lots: ArtLotService; let consignments: ConsignmentService; let disputes: DisputeService;
  let owner: AuthenticatedUser; let curator: AuthenticatedUser; let sales: AuthenticatedUser;
  let other: AuthenticatedUser; let admin: AuthenticatedUser;
  let galleryId: number;
  let n = 0;

  beforeAll(async () => {
    db = new PrismaService();
    await db.$connect();
    const [{ name }] = await db.$queryRaw<[{ name: string }]>`SELECT DATABASE() AS name`;
    if (name !== 'arteuction_test') throw new Error(`Refusing to write to database "${name}"`);
    await cleanup();
    lots = new ArtLotService(db); consignments = new ConsignmentService(db); disputes = new DisputeService(db);
    const user = async (key: string, role: string) => {
      const row = await db.user.create({ data: { name: key, email: `${P}-${key}@test.invalid`, password: 'x', role } as any });
      return { id: Number(row.id), email: row.email, role, emailVerifiedAt: null } as AuthenticatedUser;
    };
    owner = await user('owner', 'artist'); curator = await user('curator', 'buyer'); sales = await user('sales', 'buyer');
    other = await user('other', 'buyer'); admin = await user('admin', 'admin');
    const gallery = await db.galleries.create({ data: { name: 'G', slug: `${P}-gallery` } });
    galleryId = Number(gallery.id);
    for (const [who, role] of [[curator, 'curator'], [sales, 'sales']] as const)
      await db.gallery_staff.create({ data: { gallery_id: gallery.id, user_id: BigInt(who.id), role, status: 'active' } });
  }, 60_000);
  afterAll(async () => { await cleanup(); await db.$disconnect(); }, 60_000);

  async function cleanup() {
    await db.$transaction(async (tx) => {
      await tx.$executeRawUnsafe('SET FOREIGN_KEY_CHECKS = 0');
      const users    = `SELECT id FROM users WHERE email LIKE '${P}-%'`;
      const artworks = `SELECT id FROM artworks WHERE slug LIKE '${P}-%'`;
      const lotIds   = `SELECT id FROM art_lots WHERE artwork_id IN (${artworks})`;
      const disputeIds = `SELECT id FROM disputes WHERE opened_by IN (${users})`;
      for (const sql of [
        `DELETE FROM domain_events WHERE aggregate_type = 'ArtLot' AND aggregate_id IN (${lotIds})`,
        `DELETE FROM domain_events WHERE aggregate_type = 'Consignment' AND aggregate_id IN (SELECT id FROM consignments WHERE artwork_id IN (${artworks}))`,
        `DELETE FROM domain_events WHERE aggregate_type = 'Dispute' AND aggregate_id IN (${disputeIds})`,
        `DELETE FROM watchlist WHERE user_id IN (${users})`,
        `DELETE FROM dispute_evidence WHERE dispute_id IN (${disputeIds})`,
        `DELETE FROM disputes WHERE opened_by IN (${users})`,
        `DELETE FROM ownership_transfers WHERE art_lot_id IN (${lotIds})`,
        `DELETE FROM settlements WHERE stripe_payment_intent_id LIKE 'pi_${P}_%'`,
        `DELETE FROM sell_now_offers WHERE art_lot_id IN (${lotIds})`,
        `DELETE FROM reserves WHERE auction_item_id IN (SELECT id FROM auction_items WHERE art_lot_id IN (${lotIds}))`,
        `DELETE FROM auction_items WHERE art_lot_id IN (${lotIds})`,
        `DELETE FROM auctions WHERE slug LIKE '${P}-%'`,
        `DELETE FROM art_lots WHERE artwork_id IN (${artworks})`,
        `DELETE FROM consignments WHERE artwork_id IN (${artworks})`,
        `DELETE FROM artworks WHERE slug LIKE '${P}-%'`,
        `DELETE FROM gallery_staff WHERE gallery_id IN (SELECT id FROM galleries WHERE slug LIKE '${P}-%')`,
        `DELETE FROM galleries WHERE slug LIKE '${P}-%'`,
        `DELETE FROM users WHERE email LIKE '${P}-%'`,
      ]) await tx.$executeRawUnsafe(sql);
      await tx.$executeRawUnsafe('SET FOREIGN_KEY_CHECKS = 1');
    }, { timeout: 30_000 });
  }

  const newArtwork = async () => Number((await db.artworks.create({
    data: { user_id: BigInt(owner.id), title: 'Work', slug: `${P}-${++n}`, medium: 'painting', status: 'listed' } as any,
  })).id);
  const draftLot = async (extra = {}) => String((await lots.createArtLot(owner, { artwork_id: await newArtwork(), sale_mode: 'auction', gallery_id: galleryId, ...extra })).id);
  const events = async (type: string, id: bigint | number | string) =>
    (await db.domain_events.findMany({ where: { aggregate_type: type, aggregate_id: BigInt(id) }, orderBy: { id: 'asc' } })).map((e) => e.event_type);

  describe('lots', () => {
    it('only the current owner of an artwork puts it up for sale', async () => {
      const artworkId = await newArtwork();
      await expect(lots.createArtLot(other, { artwork_id: artworkId, sale_mode: 'auction' })).rejects.toThrow(ForbiddenException);
      const lot = await lots.createArtLot(owner, { artwork_id: artworkId, sale_mode: 'auction', starting_bid_cents: 5000 });
      expect(lot).toMatchObject({ status: 'draft', consignor_id: BigInt(owner.id), starting_bid_cents: 5000n });

      await db.ownership_transfers.create({
        data: { art_lot_id: lot.id, from_user_id: BigInt(owner.id), to_user_id: BigInt(other.id), transfer_price_cents: 1n, transferred_at: new Date() },
      });
      await db.art_lots.update({ where: { id: lot.id }, data: { status: 'sold' } });
      await expect(lots.createArtLot(owner, { artwork_id: artworkId, sale_mode: 'auction' })).rejects.toThrow(ForbiddenException);
      expect((await lots.createArtLot(admin, { artwork_id: artworkId, sale_mode: 'auction' })).consignor_id).toBe(BigInt(other.id));
    });

    it('one work is for sale in one lot at a time', async () => {
      const artwork_id = await newArtwork();
      const sell = () => lots.createArtLot(owner, { artwork_id, sale_mode: 'auction' });
      const results = await Promise.allSettled([sell(), sell(), sell()]);
      const [lot] = results.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []));
      expect(results.flatMap((r) => (r.status === 'rejected' ? [r.reason.message] : []))).toEqual(['This artwork is already for sale.', 'This artwork is already for sale.']);
      // Nor through a gallery.
      const { id } = await db.consignments.create({ data: { artwork_id: BigInt(artwork_id), owner_id: BigInt(owner.id), consignor_id: BigInt(owner.id), gallery_id: BigInt(galleryId), status: 'active' } });
      await expect(consignments.createLot(Number(id), owner, { sale_mode: 'auction' })).rejects.toThrow('This artwork is already for sale.');
      const becomes = (status: 'unsold' | 'archived' | 'sold', which: object = { artwork_id: BigInt(artwork_id) }) => db.art_lots.updateMany({ where: which, data: { status } });
      await becomes('unsold'); await sell();
      await becomes('archived'); const last = await sell();
      // Sold, but the buyer does not have it yet. The staff must end that sale first.
      await becomes('sold', { id: last.id });
      await expect(sell()).rejects.toThrow('the buyer does not have it yet');
      await expect(consignments.createLot(Number(id), owner, { sale_mode: 'auction' })).rejects.toThrow('the buyer does not have it yet');
      await expect(lots.createArtLot(admin, { artwork_id, sale_mode: 'auction' })).rejects.toThrow('the buyer does not have it yet');
      // The whole payment was given back, so the owner still has it.
      const payment = `pi_${P}_back`;
      await db.sell_now_offers.create({ data: { art_lot_id: last.id, buyer_id: BigInt(other.id), offered_price_cents: 500n, agreed_price_cents: 400n, status: 'paid', stripe_payment_intent_id: payment } });
      const settlement = await db.settlements.create({ data: { stripe_payment_intent_id: payment, stripe_event_id: 'e', gross_cents: 500, profile_key: 'k', profile_version: 1, artist_bps: 4500, fund_bps: 4500, ops_bps: 1000, artist_cents: 0, fund_cents: 0, ops_cents: 0, status: 'partially_refunded' } });
      await expect(sell()).rejects.toThrow('the buyer does not have it yet');
      const mineAgain = async () => (await new ProfileService(db).getMyLots(owner.id)).data.find((lot) => lot.id === last.id)!;
      expect(await mineAgain()).toMatchObject({ refunded: false, can_sell_again: false, sale: { price_cents: 400n, progress: 'paid' } });
      // An offer that was accepted later and never paid changes nothing. A dispute at the bank does.
      const late = await db.sell_now_offers.create({ data: { art_lot_id: last.id, buyer_id: BigInt(other.id), offered_price_cents: 300n, agreed_price_cents: 300n, status: 'accepted' } });
      expect((await mineAgain()).sale).toEqual({ price_cents: 400n, progress: 'paid' });
      await db.sell_now_offers.delete({ where: { id: late.id } });
      const dispute = await db.payment_disputes.create({ data: { stripe_dispute_id: `du_${payment}`, stripe_payment_intent_id: payment, amount_cents: 400n, currency: 'EUR', status: 'lost' } });
      expect((await mineAgain()).sale).toEqual({ price_cents: 400n, progress: 'disputed' });
      await db.payment_disputes.delete({ where: { id: dispute.id } });
      await db.settlements.update({ where: { id: settlement.id }, data: { status: 'refunded' } });
      expect(await mineAgain()).toMatchObject({ refunded: true, can_sell_again: true });
      await becomes('archived', { id: (await sell()).id });
      // Handed over: it belongs to the buyer, also for the gallery.
      await db.ownership_transfers.create({ data: { art_lot_id: last.id, from_user_id: BigInt(owner.id), to_user_id: BigInt(other.id), transfer_price_cents: 1n, transferred_at: new Date() } });
      await expect(sell()).rejects.toThrow(ForbiddenException);
      await expect(consignments.createLot(Number(id), owner, { sale_mode: 'auction' })).rejects.toThrow('The artwork has a new owner');
      const mine = await lots.createArtLot(other, { artwork_id, sale_mode: 'auction' });
      expect(mine.consignor_id).toBe(BigInt(other.id));
      // An older sale that nobody paid does not stop the later owner.
      await becomes('archived', { id: mine.id });
      await becomes('sold', { id: lot.id });
      await lots.createArtLot(other, { artwork_id, sale_mode: 'auction' });
    });

    it('the edition of a work stays as it is while it is for sale and after a sale', async () => {
      const artwork_id = await newArtwork();
      const artworks = new ArtworkService(db);
      const change = (dto: Record<string, unknown>) => artworks.updateArtwork(String(artwork_id), owner.id, owner.role, dto);
      await change({ is_original: true });
      const lot = await lots.createArtLot(owner, { artwork_id, sale_mode: 'auction' });
      await expect(change({ is_original: false })).rejects.toThrow('cannot change once');
      await expect(change({ edition_total: 5 })).rejects.toThrow('cannot change once');
      await change({ is_original: true, title: 'New title' }); // the same value is no change
      await db.art_lots.update({ where: { id: lot.id }, data: { status: 'unsold' } });
      await change({ is_original: false, edition_total: 5 });
      await db.art_lots.update({ where: { id: lot.id }, data: { status: 'sold' } });
      await expect(change({ edition_total: 6 })).rejects.toThrow('cannot change once');
    });

    it('a sold work that is for sale again is listed again', async () => {
      const artwork_id = await newArtwork();
      const status = async () => (await db.artworks.findUniqueOrThrow({ where: { id: BigInt(artwork_id) } })).status;
      await db.artworks.update({ where: { id: BigInt(artwork_id) }, data: { status: 'sold' } });
      const { id } = await lots.createArtLot(owner, { artwork_id, sale_mode: 'sell_now', buy_now_price_cents: 500 });
      expect(await status()).toBe('sold'); // a draft is not for sale yet
      await db.art_lots.update({ where: { id }, data: { status: 'approved' } });
      await lots.transition(String(id), 'catalogue', admin);
      expect(await status()).toBe('listed');
    });

    it('an edition without a number has as many lots as copies, and stays with the artist', async () => {
      const artwork_id = await newArtwork();
      await db.artworks.update({ where: { id: BigInt(artwork_id) }, data: { is_original: false, edition_total: 3 } });
      const sell = (who = owner) => lots.createArtLot(who, { artwork_id, sale_mode: 'sell_now' });
      const sold = async (lot: { id: bigint }) => {
        await db.art_lots.update({ where: { id: lot.id }, data: { status: 'active' } });
        await db.$transaction((tx) => markLotSold(tx, lot.id, { priceCents: 100n, buyerId: BigInt(other.id), idempotencyKey: `${P}:${lot.id}` }, new Date()));
        await db.ownership_transfers.create({ data: { art_lot_id: lot.id, from_user_id: BigInt(owner.id), to_user_id: BigInt(other.id), transfer_price_cents: 1n, transferred_at: new Date() } });
        return (await db.artworks.findUniqueOrThrow({ where: { id: BigInt(artwork_id) } })).status;
      };
      expect(await sold(await sell())).toBe('listed');
      await expect(sell(other)).rejects.toThrow(ForbiddenException); // one copy is not the edition
      const [second, third] = [await sell(), await sell()];
      await expect(sell()).rejects.toThrow('All 3 copies are for sale or sold already.');
      expect(await sold(second)).toBe('listed');
      expect(await sold(third)).toBe('sold');
      await expect(sell()).rejects.toThrow('All 3 copies');
      // A numbered copy is one thing.
      const numbered = await newArtwork();
      await db.artworks.update({ where: { id: BigInt(numbered) }, data: { is_original: false, edition_total: 3, edition_number: 2 } });
      await lots.createArtLot(owner, { artwork_id: numbered, sale_mode: 'auction' });
      await expect(lots.createArtLot(owner, { artwork_id: numbered, sale_mode: 'auction' })).rejects.toThrow('already for sale');
    });

    it('the seller takes a lot back, unless somebody may still win it', async () => {
      const id = await draftLot();
      await lots.transition(id, 'submit', owner);
      for (const person of [sales, other]) await expect(lots.transition(id, 'withdraw', person)).rejects.toThrow('Only the seller can withdraw a lot.');
      expect((await lots.transition(id, 'withdraw', owner)).status).toBe('archived');
      expect(await events('ArtLot', id)).toEqual(['art_lot.submitted', 'art_lot.withdrawn']);
      await expect(lots.transition(id, 'submit', owner)).rejects.toThrow("Cannot submit a lot with status 'archived'.");

      const seen = await draftLot({ sale_mode: 'hybrid', buy_now_price_cents: 9000 });
      await db.art_lots.update({ where: { id: BigInt(seen) }, data: { status: 'active' } });
      const auction = await db.auction.create({ data: { title: 'Autumn', slug: `${P}-autumn`, status: 'live', starts_at: new Date(), ends_at: new Date() } });
      const item = await db.auctionItem.create({ data: { auction_id: auction.id, art_lot_id: BigInt(seen), lot_number: 1, status: 'open' } });
      await expect(lots.transition(seen, 'withdraw', owner)).rejects.toThrow('The lot is in an auction.');
      await db.auctionItem.update({ where: { id: item.id }, data: { status: 'reserve_not_met' } });
      const reserve = await db.reserves.create({ data: { auction_item_id: item.id, reserve_price_cents: 3000n, highest_bid_cents: 2000n, status: 'not_reached' } });
      await expect(lots.transition(seen, 'withdraw', admin)).rejects.toThrow('Please decide about the highest bid first.');
      await db.reserves.update({ where: { id: reserve.id }, data: { status: 'declined' } });
      const offers = [];
      for (const status of ['submitted', 'countered', 'expired'] as const) offers.push(await db.sell_now_offers.create({ data: { art_lot_id: BigInt(seen), buyer_id: BigInt(other.id), offered_price_cents: 500n, status } }));
      expect((await lots.transition(seen, 'withdraw', owner)).status).toBe('archived');
      expect((await db.sell_now_offers.findMany({ where: { art_lot_id: BigInt(seen) }, orderBy: { id: 'asc' } })).map(({ status }) => status)).toEqual(['rejected', 'rejected', 'expired']);
    });

    it('the seller sees what they sell, with the secret price and what waits for them', async () => {
      const profile = new ProfileService(db);
      const mine = async (id: string) => (await profile.getMyLots(owner.id, { per_page: '100' })).data.find((lot) => String(lot.id) === id)!;
      const id = await draftLot({ starting_bid_cents: 1000, reserve_price_cents: 3000 });
      expect(await mine(id)).toMatchObject({ status: 'draft', sale_mode: 'auction', starting_bid_cents: 1000n, reserve_price_cents: 3000n, artwork: { title: 'Work' }, open_offers: 0, auction: null, waiting_bid: null });
      expect((await profile.getMyLots(other.id)).data.map((lot) => String(lot.id))).not.toContain(id);

      await db.art_lots.update({ where: { id: BigInt(id) }, data: { status: 'active' } });
      for (const status of ['submitted', 'rejected'] as const)
        await db.sell_now_offers.create({ data: { art_lot_id: BigInt(id), buyer_id: BigInt(other.id), offered_price_cents: 500n, status } });
      const auction = await db.auction.create({ data: { title: 'Winter', slug: `${P}-winter`, status: 'draft', starts_at: new Date(), ends_at: new Date() } });
      const item = await db.auctionItem.create({ data: { auction_id: auction.id, art_lot_id: BigInt(id), lot_number: 1, status: 'reserve_not_met' } });
      const reserve = await db.reserves.create({ data: { auction_item_id: item.id, reserve_price_cents: 3000n, highest_bid_cents: 2000n, status: 'not_reached' } });
      expect(await mine(id)).toMatchObject({ open_offers: 1, auction: null, waiting_bid: null }); // the auction is not announced yet
      await db.auction.update({ where: { id: auction.id }, data: { status: 'closed' } });
      expect(await mine(id)).toMatchObject({ auction: { id: auction.id, title: 'Winter', item_status: 'reserve_not_met' }, waiting_bid: { reserve_id: reserve.id, amount_cents: 2000n, counter_offer_cents: null } });
      await db.reserves.update({ where: { id: reserve.id }, data: { status: 'counter_offered', counter_offer_cents: 2500n } });
      expect((await mine(id)).waiting_bid).toEqual({ reserve_id: reserve.id, amount_cents: 2000n, counter_offer_cents: 2500n });
      await db.reserves.update({ where: { id: reserve.id }, data: { status: 'declined' } });
      expect((await mine(id)).waiting_bid).toBeNull();
      await db.art_lots.update({ where: { id: BigInt(id) }, data: { status: 'sold' } });
      expect((await mine(id)).open_offers).toBe(0); // nothing waits for the seller any more
    });

    it('refuses invalid prices and modes', async () => {
      const artwork_id = await newArtwork();
      for (const bad of [{ sale_mode: 'raffle' }, { sale_mode: 'hybrid' }, { starting_bid_cents: -1 }, { reserve_price_cents: 10.5 }, { buy_now_price_cents: 0 }, { currency: 'euro' }])
        await expect(lots.createArtLot(owner, { artwork_id, sale_mode: 'auction', ...bad })).rejects.toThrow(UnprocessableEntityException);
    });

    it('goes from draft to active, each step by the right person', async () => {
      const id = await draftLot();
      await expect(lots.transition(id, 'activate', admin)).rejects.toThrow(UnprocessableEntityException);
      await expect(lots.transition(id, 'submit', sales)).rejects.toThrow(ForbiddenException);
      await lots.transition(id, 'submit', owner);
      await expect(lots.transition(id, 'verify', owner)).rejects.toThrow(ForbiddenException);
      for (const step of ['verify', 'approve', 'catalogue', 'schedule', 'activate']) await lots.transition(id, step, sales);
      expect((await lots.getArtLot(id)).status).toBe('active');
      await lots.transition(id, 'activate', admin); // repeated: nothing happens
      expect(await events('ArtLot', id)).toHaveLength(6);
      await expect(lots.transition(id, 'constructor', admin)).rejects.toThrow(UnprocessableEntityException);
    });

    it('only the seller changes a lot, and only a draft', async () => {
      const id = await draftLot();
      await expect(lots.updateArtLot(id, other, { starting_bid_cents: 1 })).rejects.toThrow(ForbiddenException);
      await lots.updateArtLot(id, owner, { starting_bid_cents: 700, consignor_id: other.id, status: 'active' } as any);
      expect(await lots.getArtLot(id)).toMatchObject({ starting_bid_cents: 700n, status: 'draft', consignor_id: BigInt(owner.id) });
      await lots.transition(id, 'submit', owner);
      await expect(lots.updateArtLot(id, owner, { starting_bid_cents: 1 })).rejects.toThrow(UnprocessableEntityException);
    });

    it('never shows the reserve price, and unpublished lots only to those who work on them', async () => {
      const id = await draftLot({ reserve_price_cents: 123_456 });
      const guest = null; const stranger = { ...owner, id: 999_999_999 };
      for (const viewer of [guest, stranger])
        for (const read of [() => lots.getPublicArtLot(id, viewer), () => lots.listBids(id, viewer), () => lots.getProvenance(id, viewer)])
          await expect(read()).rejects.toThrow(NotFoundException);
      expect((await lots.listArtLots({ status: 'draft' })).data).toEqual([]);
      expect(await lots.getPublicArtLot(id, owner)).not.toHaveProperty('reserve_price_cents');
      expect(await lots.listBids(id, owner)).toEqual({ data: [], meta: { total: 0 } });

      await db.art_lots.update({ where: { id: BigInt(id) }, data: { status: 'catalogued' } });
      expect(await lots.getPublicArtLot(id, guest)).toMatchObject({ status: 'catalogued' });
      expect(await lots.getPublicArtLot(id, guest)).not.toHaveProperty('reserve_price_cents');
    });

    it('the seller sees all offers on the lot', async () => {
      const id = await draftLot();
      const before = (await new ProfileService(db).getGalleryOffers(owner.id)).meta.total;
      for (const buyer of [other, sales])
        await db.sell_now_offers.create({ data: { art_lot_id: BigInt(id), buyer_id: BigInt(buyer.id), offered_price_cents: 100n } });
      expect((await lots.listSellNowOffers(id, owner.id, owner.role)).data).toHaveLength(2);
      expect((await lots.listSellNowOffers(id, other.id, other.role)).data).toHaveLength(1);
      expect((await new ProfileService(db).getGalleryOffers(owner.id)).meta.total).toBe(before + 2);
      expect((await new ProfileService(db).getGalleryOffers(other.id)).meta.total).toBe(0);
    });
  });

  it('the watchlist uses the same rows as Laravel', async () => {
    const profile = new ProfileService(db);
    const artworkId = await newArtwork();
    for (let i = 0; i < 2; i++) await profile.addToWatchlist(other.id, { subject_type: 'artwork', subject_id: artworkId });
    expect(await db.watchlist.findMany({ where: { user_id: BigInt(other.id) } })).toMatchObject([{ subject_type: 'App\\Models\\Artwork' }]);
    expect((await profile.getWatchlist(other.id)).data).toMatchObject([{ subject_type: 'artwork', subject_id: BigInt(artworkId) }]);
    await profile.unwatch(other.id, 'artwork', artworkId);
    expect((await profile.getWatchlist(other.id)).data).toEqual([]);
    await expect(profile.addToWatchlist(other.id, { subject_type: 'user', subject_id: 1 })).rejects.toThrow(UnprocessableEntityException);
  });

  describe('consignments', () => {
    const draft = async (extra = {}) =>
      Number((await consignments.createConsignment(owner, { artwork_id: await newArtwork(), gallery_id: galleryId, commission_bps: 1500, ...extra })).id);

    it('only the owner of the artwork consigns it', async () => {
      await expect(consignments.createConsignment(other, { artwork_id: await newArtwork() })).rejects.toThrow(ForbiddenException);
      for (const bad of [{ commission_bps: 10_001 }, { consignor_id: 999_999_999 }, { gallery_id: 999_999_999 }, { starts_at: '2027-02-01', ends_at: '2027-01-01' }])
        await expect(draft(bad)).rejects.toThrow(UnprocessableEntityException);
    });

    it('a gallery that we switched off gets and sells nothing new', async () => {
      const waiting = await draft(); const lot = await draftLot();
      await lots.transition(lot, 'submit', owner);
      await lots.transition(lot, 'verify', sales);
      await db.galleries.update({ where: { id: BigInt(galleryId) }, data: { status: 'inactive' } });
      try {
        for (const work of [() => draft(), () => draftLot(), () => consignments.approve(waiting, curator), () => lots.transition(lot, 'approve', sales)]) await expect(work()).rejects.toThrow('at the moment');
        expect((await lots.transition(lot, 'withdraw', owner)).status).toBe('archived'); // the seller gets it back
      } finally { await db.galleries.update({ where: { id: BigInt(galleryId) }, data: { status: 'active' } }); }
    });

    it('a curator approves it, sales staff and strangers cannot', async () => {
      const id = await draft();
      await expect(consignments.approve(id, other)).rejects.toThrow(ForbiddenException);
      await expect(consignments.approve(id, sales)).rejects.toThrow(ForbiddenException);
      await expect(consignments.requestChanges(id, curator, { reason: ' ' })).rejects.toThrow(UnprocessableEntityException);
      await consignments.requestChanges(id, curator, { reason: 'Please add photos' });
      expect((await consignments.approve(id, curator)).status).toBe('active');
      await expect(consignments.approve(id, curator)).rejects.toThrow(UnprocessableEntityException);
      expect(await events('Consignment', id)).toEqual(['consignment.changes_requested', 'consignment.approved']);
    });

    it('an active consignment gets one lot, also when requested twice at once', async () => {
      const id = await draft();
      await expect(consignments.createLot(id, owner, { sale_mode: 'auction' })).rejects.toThrow(UnprocessableEntityException);
      await expect(consignments.activate(id, owner)).rejects.toThrow('of the gallery'); // the gallery has to agree
      await consignments.approve(id, curator);
      await expect(consignments.createLot(id, other, { sale_mode: 'auction' })).rejects.toThrow(ForbiddenException);
      await expect(consignments.createLot(id, owner, { sale_mode: 'auction', split_profile_key: 'library_80_10_10' })).rejects.toThrow(ForbiddenException);
      const results = await Promise.allSettled([1, 2].map(() => consignments.createLot(id, owner, { sale_mode: 'auction', reserve_price_cents: 900 })));
      expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
      expect(await db.art_lots.findMany({ where: { consignment_id: BigInt(id) } })).toMatchObject([
        { status: 'draft', consignor_id: BigInt(owner.id), gallery_id: BigInt(galleryId), reserve_price_cents: 900n, split_profile_key: 'social_pilot_45_45_10' },
      ]);
      // Every lot is looked at, and the answer does not tell the gallery the reserve price.
      const lotId = String((await db.art_lots.findFirstOrThrow({ where: { consignment_id: BigInt(id) } })).id);
      await lots.transition(lotId, 'submit', owner);
      expect(await lots.transition(lotId, 'verify', sales)).not.toHaveProperty('reserve_price_cents');
      expect(await lots.transition(lotId, 'verify', sales)).not.toHaveProperty('reserve_price_cents');
      await expect(consignments.terminate(id, owner)).rejects.toThrow(UnprocessableEntityException);
      await db.art_lots.updateMany({ where: { consignment_id: BigInt(id) }, data: { status: 'draft' } });
      expect((await consignments.terminate(id, owner)).status).toBe('terminated');
      expect((await db.art_lots.findFirstOrThrow({ where: { consignment_id: BigInt(id) } })).status).toBe('archived');
    });
  });

  describe('the list of consignments', () => {
    const offered = async () => Number((await consignments.createConsignment(owner, { artwork_id: await newArtwork(), gallery_id: galleryId })).id);
    const row = async (who: AuthenticatedUser, id: number, query = {}) => (await consignments.listConsignments(who.id, who.role, { per_page: 100, ...query })).data.find((c) => Number(c.id) === id);
    const steps = async (who: AuthenticatedUser, id: number) => {
      const found = (await row(who, id))!;
      return (['own', 'can_review', 'can_start', 'can_sell', 'can_end'] as const).filter((key) => found[key]);
    };

    it('shows a gallery what it was offered, and everybody the steps that the server lets them take', async () => {
      const id = await offered();
      expect(await row(other, id)).toBeUndefined();
      expect(await row(curator, id)).toMatchObject({ gallery: { name: 'G' }, owner: { id: BigInt(owner.id), name: 'owner' }, lot_status: null });
      for (const key of ['gallery_staff', 'art_lots', 'users_consignments_owner_idTousers']) expect(JSON.stringify(Object.entries((await row(curator, id))!), (_k, v) => (typeof v === 'bigint' ? String(v) : v))).not.toContain(key);
      expect(await Promise.all([curator, sales, owner, admin].map((who) => steps(who, id)))).toEqual([['can_review'], [], ['own', 'can_end'], ['can_review', 'can_end']]);

      await consignments.approve(id, curator);
      expect(await Promise.all([curator, sales, owner].map((who) => steps(who, id)))).toEqual([['can_review', 'can_sell'], [], ['own', 'can_sell', 'can_end']]);
      const lot = await consignments.createLot(id, owner, { sale_mode: 'auction', reserve_price_cents: 777 });
      expect(await steps(owner, id)).toEqual(['own', 'can_end']); // the draft goes with it
      await db.art_lots.update({ where: { id: lot.id }, data: { status: 'active' } });
      expect(await steps(owner, id)).toEqual(['own']);
      expect(await row(curator, id)).toMatchObject({ lot_status: 'active' });
      await db.art_lots.update({ where: { id: lot.id }, data: { status: 'unsold' } });
      await db.consignments.update({ where: { id: BigInt(id) }, data: { ends_at: new Date(Date.now() - 1000) } });
      expect(await steps(owner, id)).toEqual(['own', 'can_end']);
    });

    it('a sold work is not offered for sale again, unless it came back', async () => {
      const id = await offered();
      await consignments.approve(id, curator);
      const lot = await consignments.createLot(id, curator, { sale_mode: 'sell_now', buy_now_price_cents: 5000 });
      await db.art_lots.update({ where: { id: lot.id }, data: { status: 'sold' } });
      const pi = `pi_${P}_${id}`;
      const offer = await db.sell_now_offers.create({ data: { art_lot_id: lot.id, buyer_id: BigInt(other.id), offered_price_cents: 5000n, status: 'paid', stripe_payment_intent_id: pi } });
      expect(await row(curator, id)).toMatchObject({ lot_status: 'sold', can_sell: false });
      expect(await steps(owner, id)).toEqual(['own', 'can_end']);
      const settlement = await db.settlements.create({ data: { stripe_payment_intent_id: pi, stripe_event_id: 'e', profile_key: 'k', profile_version: 1, artist_bps: 4500, fund_bps: 4500, ops_bps: 1000, artist_cents: 0, fund_cents: 0, ops_cents: 0, gross_cents: 5000, status: 'refunded' } });
      try {
        expect(await row(curator, id)).toMatchObject({ lot_status: null, can_sell: true });
      } finally { await db.settlements.delete({ where: { id: settlement.id } }); await db.sell_now_offers.delete({ where: { id: offer.id } }); }
    });

    it('ends for somebody who does not work there any more', async () => {
      const id = await offered();
      const role = { gallery_id: BigInt(galleryId), user_id: BigInt(sales.id) };
      await db.gallery_staff.updateMany({ where: role, data: { status: 'revoked' } });
      try { expect(await row(sales, id)).toBeUndefined(); } finally { await db.gallery_staff.updateMany({ where: role, data: { status: 'active' } }); }
      expect(await row(sales, id)).toBeDefined();
    });

    it('without a gallery its owner starts it', async () => {
      const { id } = await consignments.createConsignment(owner, { artwork_id: await newArtwork() });
      expect(await row(owner, Number(id))).toMatchObject({ gallery: null, can_start: true, can_review: false });
      await consignments.activate(Number(id), owner);
      expect(await steps(owner, Number(id))).toEqual(['own', 'can_sell', 'can_end']);
    });
  });

  describe('what a consignment allows', () => {
    const active = async (data: object) => {
      const { id } = await consignments.createConsignment(owner, { artwork_id: await newArtwork(), consignor_id: other.id });
      await db.consignments.update({ where: { id }, data: { status: 'active', ...data } });
      return Number(id);
    };
    it('the curator puts a lot on sale at once, the owner without a gallery makes a draft', async () => {
      const { id } = await consignments.createConsignment(owner, { artwork_id: await newArtwork(), gallery_id: galleryId });
      await consignments.approve(Number(id), curator);
      expect((await consignments.createLot(Number(id), curator, { sale_mode: 'auction' })).status).toBe('active');
      expect((await consignments.createLot(await active({}), owner, { sale_mode: 'auction' })).status).toBe('draft');
    });
    it('nothing before it begins and after it ends', async () => {
      const day = (n: number) => new Date(Date.now() + n * 864e5);
      await expect(consignments.createLot(await active({ ends_at: day(-1) }), other, { sale_mode: 'auction' })).rejects.toThrow('has ended');
      await expect(consignments.createLot(await active({ starts_at: day(1) }), other, { sale_mode: 'auction' })).rejects.toThrow('not begun');
    });
    it('the owner takes a draft through all steps when somebody else is the consignor', async () => {
      const made = await consignments.createLot(await active({}), owner, { sale_mode: 'auction' });
      const lot = String(made.id);
      expect((await lots.getPublicArtLot(lot, owner)).status).toBe('draft');
      await lots.updateArtLot(lot, owner, { starting_bid_cents: 500 });
      expect((await lots.transition(lot, 'submit', owner)).status).toBe('submitted');
    });
    it('a lot that was made in time does not go on sale after the end, nor is it sold then', async () => {
      const id = await active({});
      const lot = String((await consignments.createLot(id, owner, { sale_mode: 'sell_now' })).id);
      const end = (ends_at: Date | null) => db.consignments.update({ where: { id: BigInt(id) }, data: { ends_at } });
      await db.art_lots.update({ where: { id: BigInt(lot) }, data: { status: 'catalogued', buy_now_price_cents: 1000n } });
      await end(new Date(Date.now() - 1000));
      await expect(lots.transition(lot, 'activate', { ...owner, role: 'admin' })).rejects.toThrow('has ended');
      await end(null);
      expect((await lots.transition(lot, 'activate', { ...owner, role: 'admin' })).status).toBe('active');
      await end(new Date(Date.now() - 1000));
      await db.user.update({ where: { id: BigInt(curator.id) }, data: { email_verified_at: new Date() } });
      await expect(new SellNowService(db, {} as any).purchaseAtFixedPrice(Number(lot), curator.id)).rejects.toThrow('has ended');
      await expect(new SellNowService(db, {} as any).createOffer(Number(lot), curator.id, { offered_price_cents: 500 })).rejects.toThrow('has ended');
      expect((await db.art_lots.findUniqueOrThrow({ where: { id: BigInt(lot) } })).status).toBe('active');
    });
    it('does not tell the name of somebody who was only named by number', async () => {
      const id = await active({});
      expect((await consignments.getConsignment(id, owner.id, owner.role)).consignor).toEqual({ id: BigInt(other.id), name: null });
      expect((await consignments.getConsignment(id, other.id, other.role)).consignor?.name).toBeTruthy();
      expect((await consignments.getConsignment(id, 0, 'admin')).consignor?.name).toBeTruthy();
    });
  });

  describe('disputes', () => {
    const open = async (lot?: string) => Number((await disputes.createDispute(other.id, {
      type: 'title_dispute', description: 'Not theirs', art_lot_id: Number(lot ?? await draftLot()),
    })).id);

    it('is about exactly one existing subject, once', async () => {
      const lot = await draftLot();
      const base = { type: 'title_dispute', description: 'x' };
      for (const bad of [{}, { ...base, art_lot_id: 'x' }, { ...base, description: 5, art_lot_id: Number(lot) }, base, { ...base, art_lot_id: 999_999_999 }, { ...base, art_lot_id: Number(lot), auction_item_id: 1 }, { ...base, type: 'boredom', art_lot_id: Number(lot) }])
        await expect(disputes.createDispute(other.id, bad)).rejects.toThrow(UnprocessableEntityException);
      await open(lot);
      await expect(open(lot)).rejects.toThrow(UnprocessableEntityException);

      // The dispute of a stranger does not stop the buyer, and a double click opens one.
      const about = { type: 'payment_dispute', description: 'x', art_lot_id: Number(await draftLot()) };
      await disputes.createDispute(other.id, about);
      const twice = await Promise.allSettled([disputes.createDispute(owner.id, about), disputes.createDispute(owner.id, about)]);
      expect(twice.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
    });

    it('takes evidence from the opener, is assigned and resolved by staff, and then closed', async () => {
      const id = await open();
      await expect(disputes.attachEvidence(id, owner.id, owner.role, { type: 'photo' })).rejects.toThrow(ForbiddenException);
      await disputes.attachEvidence(id, other.id, other.role, { type: 'photo', document_path: 'a.jpg', notes: '' });
      for (const bad of [{}, { type: 'photo', notes: 123 }, { type: 'photo', document_path: 'x'.repeat(501) }]) await expect(disputes.attachEvidence(id, other.id, other.role, bad)).rejects.toThrow(UnprocessableEntityException);
      await expect(disputes.assignDispute(id, 'buyer', { user_id: admin.id })).rejects.toThrow(ForbiddenException);
      await expect(disputes.assignDispute(id, 'admin', { user_id: 999_999_999 })).rejects.toThrow(UnprocessableEntityException);
      expect((await disputes.assignDispute(id, 'admin', { user_id: admin.id })).status).toBe('under_review');
      await expect(disputes.resolveDispute(id, other.id, 'buyer', { outcome: 'resolved', resolution: 'x' })).rejects.toThrow(ForbiddenException);
      await disputes.resolveDispute(id, admin.id, 'admin', { outcome: 'dismissed', resolution: 'No proof' });
      expect(await disputes.getDispute(id, other.id, 'buyer')).toMatchObject({
        status: 'dismissed', resolved_by: BigInt(admin.id), evidence: [{ type: 'photo', document_path: 'a.jpg', notes: null }],
        opener: { id: BigInt(other.id), name: expect.any(String) }, assignee: { id: BigInt(admin.id), name: expect.any(String) },
      });
      expect((await disputes.listDisputes(other.id, 'buyer', { status: 'dismissed' })).data.find((row) => row.id === BigInt(id))).toMatchObject({ resolution: 'No proof', ownership_transfer_id: null, artwork: null }); // a draft of somebody else
      expect((await disputes.listDisputes(admin.id, 'admin', { status: 'dismissed' })).data.find((row) => row.id === BigInt(id))).toMatchObject({ artwork: { slug: expect.stringContaining(P) } });
      const all = async (query: object) => (await disputes.listDisputes(admin.id, 'admin', { ...query, status: 'dismissed' })).data.map((row) => row.id);
      expect(await all({})).toContain(BigInt(id));
      expect(await all({ mine: '1' })).not.toContain(BigInt(id)); // staff can ask for their own
      expect((await disputes.listDisputes(owner.id, 'buyer')).data.map((row) => row.id)).not.toContain(BigInt(id));
      await expect(disputes.attachEvidence(id, other.id, 'buyer', { type: 'photo' })).rejects.toThrow(UnprocessableEntityException);
      expect(await events('Dispute', id)).toEqual(['dispute.opened', 'dispute.assigned', 'dispute.dismissed']);
    });
  });
});
