/**
 * Sell-now offers and fixed-price purchases on a real MariaDB: who may act, and that a lot is sold once.
 *
 * Requires DATABASE_URL pointing to a migrated database named exactly arteuction_test.
 */
import { jest } from '@jest/globals';
import { ForbiddenException, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import type { AuthenticatedUser } from '../auth/auth.types';
import { assertNotForSale, currentOwnerId, lotPrices } from '../art-lot/lot-rules';
import { PanelService } from '../admin/panel.service';
import { ArtworkService } from '../artwork/artwork.service';
import { OwnershipTransferService } from '../ownership-transfer/ownership-transfer.service';
import { PrismaService } from '../prisma.service';
import { ProfileService } from '../profile/profile.service';
import { salesOfLots } from '../profile/sale-of-lot';
import { CloseAuctionItemService } from '../auction/close-auction-item.service';
import { ReserveService } from '../reserve/reserve.service';
import { SellNowService } from './sell-now.service';
import { UnpaidSaleService, unpaidSales } from './unpaid-sale.service';

const describeWithDb = process.env.DATABASE_URL ? describe : describe.skip;
const P = 'selldb'; // prefix of every row this suite creates

describeWithDb('Sell-now on MariaDB', () => {
  let db: PrismaService;
  let svc: SellNowService;
  let seller: AuthenticatedUser; let buyer: AuthenticatedUser; let other: AuthenticatedUser; let admin: AuthenticatedUser;
  let n = 0;
  const stripe = { enabled: true, cancelPaymentIntent: jest.fn() as any, retrievePaymentIntent: jest.fn() as any, expireCheckoutSession: jest.fn() as any };

  beforeAll(async () => {
    db = new PrismaService();
    await db.$connect();
    const [{ name }] = await db.$queryRaw<[{ name: string }]>`SELECT DATABASE() AS name`;
    if (name !== 'arteuction_test') throw new Error(`Refusing to write to database "${name}"`);
    await cleanup();
    svc = new SellNowService(db, stripe as any);
    const user = async (key: string, role: string) => {
      const row = await db.user.create({ data: { name: key, email: `${P}_${key}@test.invalid`, password: 'x', role, email_verified_at: new Date() } as any });
      return { id: Number(row.id), email: row.email, role, emailVerifiedAt: null } as AuthenticatedUser;
    };
    seller = await user('seller', 'artist'); buyer = await user('buyer', 'buyer');
    other = await user('other', 'buyer'); admin = await user('admin', 'admin');
  }, 60_000);
  afterAll(async () => { await cleanup(); await db.$disconnect(); }, 60_000);

  // Nobody may have many unpaid works, and the people of this suite buy a lot.
  beforeEach(async () => { await db.sell_now_offers.updateMany({ where: { buyer_id: { in: [buyer, other, admin].map((u) => BigInt(u.id)) }, status: 'accepted' }, data: { status: 'paid' } }); });

  async function cleanup() {
    await db.$transaction(async (tx) => {
      await tx.$executeRawUnsafe('SET FOREIGN_KEY_CHECKS = 0');
      const lots = `SELECT l.id FROM art_lots l JOIN artworks a ON a.id = l.artwork_id WHERE a.slug LIKE '${P}-%'`;
      for (const sql of [
        `DELETE FROM domain_events WHERE aggregate_type = 'ArtLot' AND aggregate_id IN (${lots})`,
        `DELETE FROM activity_log WHERE subject_type = 'App\\\\Models\\\\Artwork' AND subject_id IN (SELECT id FROM artworks WHERE slug LIKE '${P}-%')`,
        `DELETE FROM ownership_transfers WHERE art_lot_id IN (${lots})`,
        `DELETE FROM direct_sale_deliveries WHERE sell_now_offer_id IN (SELECT id FROM sell_now_offers WHERE art_lot_id IN (${lots}))`,
        `DELETE FROM sell_now_offers WHERE art_lot_id IN (${lots})`,
        `DELETE e FROM domain_events e JOIN reserves r ON e.aggregate_type = 'Reserve' AND r.id = e.aggregate_id JOIN auction_items i ON i.id = r.auction_item_id WHERE i.art_lot_id IN (${lots})`,
        `DELETE r FROM reserves r JOIN auction_items i ON i.id = r.auction_item_id WHERE i.art_lot_id IN (${lots})`,
        `DELETE b FROM bids b JOIN auction_items i ON i.id = b.auction_item_id WHERE i.art_lot_id IN (${lots})`,
        `DELETE FROM auction_items WHERE art_lot_id IN (${lots})`,
        `DELETE FROM auctions WHERE slug LIKE '${P}-%'`,
        `DELETE FROM auction_rulesets WHERE name LIKE '${P}-%'`,
        `DELETE l FROM art_lots l JOIN artworks a ON a.id = l.artwork_id WHERE a.slug LIKE '${P}-%'`,
        `DELETE FROM artworks WHERE slug LIKE '${P}-%'`,
        `DELETE FROM admin_audit_log WHERE actor_id IN (SELECT id FROM users WHERE email LIKE '${P}\\_%')`,
        `DELETE FROM users WHERE email LIKE '${P}\\_%'`,
      ]) await tx.$executeRawUnsafe(sql);
      await tx.$executeRawUnsafe('SET FOREIGN_KEY_CHECKS = 1');
    }, { timeout: 30_000 });
  }

  async function newLot(data: Record<string, unknown> = {}) {
    const artwork = await db.artworks.create({
      data: { user_id: BigInt(seller.id), title: 'Work', slug: `${P}-${++n}`, medium: 'painting', status: 'listed' } as any,
    });
    return db.art_lots.create({
      data: { artwork_id: artwork.id, consignor_id: BigInt(seller.id), sale_mode: 'sell_now', status: 'active', ...data } as any,
    });
  }
  const offerOn = async (lot: { id: bigint }, by = buyer, cents = 5000) =>
    Number((await svc.createOffer(Number(lot.id), by.id, { offered_price_cents: cents })).id);
  const offerRow = (id: number) => db.sell_now_offers.findUniqueOrThrow({ where: { id: BigInt(id) } });
  const lotRow = (id: bigint) => db.art_lots.findUniqueOrThrow({ where: { id }, include: { artworks: true } });
  const events = async (lotId: bigint) =>
    (await db.domain_events.findMany({ where: { aggregate_type: 'ArtLot', aggregate_id: lotId }, orderBy: { id: 'asc' } })).map((e) => e.event_type);

  it('the seller accepts an offer: the lot and the artwork are sold at the offered price', async () => {
    const lot = await newLot();
    const id = await offerOn(lot);
    await svc.acceptOffer(id, seller);
    expect(await offerRow(id)).toMatchObject({ status: 'accepted', agreed_price_cents: 5000n });
    expect(await lotRow(lot.id)).toMatchObject({ status: 'sold', artworks: { status: 'sold' } });
    expect(await events(lot.id)).toEqual(['offer.submitted', 'offer.accepted', 'art_lot.sold']);
    await svc.acceptOffer(id, seller); // a repeated request changes nothing
    expect(await events(lot.id)).toHaveLength(3);
  });

  it('a buyer cannot accept their own offer, and strangers can do nothing', async () => {
    const lot = await newLot();
    const id = await offerOn(lot, buyer, 1);
    await expect(svc.acceptOffer(id, buyer)).rejects.toThrow(ForbiddenException);
    await expect(svc.acceptOffer(id, other)).rejects.toThrow(ForbiddenException);
    await expect(svc.rejectOffer(id, other)).rejects.toThrow(ForbiddenException);
    await expect(svc.counterOffer(id, buyer, 9000)).rejects.toThrow(ForbiddenException);
    expect(await offerRow(id)).toMatchObject({ status: 'submitted' });
    expect(await lotRow(lot.id)).toMatchObject({ status: 'active' });
  });

  it('a counter-offer is accepted by the buyer, at the countered price', async () => {
    const lot = await newLot();
    const id = await offerOn(lot);
    await svc.counterOffer(id, seller, 9000);
    await expect(svc.counterOffer(id, seller, 8000)).rejects.toThrow(UnprocessableEntityException);
    await expect(svc.acceptOffer(id, seller)).rejects.toThrow(ForbiddenException);
    await expect(svc.acceptOffer(id, admin)).rejects.toThrow('Only the buyer'); // nobody spends the money of somebody else
    await svc.acceptOffer(id, buyer);
    expect(await offerRow(id)).toMatchObject({ status: 'accepted', agreed_price_cents: 9000n });
  });

  it('a buyer has one active offer per lot, and may offer again after a rejection', async () => {
    const lot = await newLot();
    const id = await offerOn(lot);
    await expect(offerOn(lot)).rejects.toThrow(UnprocessableEntityException);
    await svc.rejectOffer(id, seller);
    await expect(svc.acceptOffer(id, seller)).rejects.toThrow(UnprocessableEntityException);
    await offerOn(lot);
  });

  it('two offers accepted at the same time sell the lot once', async () => {
    const lot = await newLot();
    const ids = [await offerOn(lot, buyer), await offerOn(lot, other)];
    const results = await Promise.allSettled(ids.map((id) => svc.acceptOffer(id, seller)));
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(await db.sell_now_offers.count({ where: { art_lot_id: lot.id, status: 'accepted' } })).toBe(1);
  });

  it('five buyers buy at the fixed price at the same time: one gets the lot', async () => {
    const lot = await newLot({ buy_now_price_cents: 7000n });
    const results = await Promise.allSettled(
      [buyer, other, admin, buyer, other].map((u) => svc.purchaseAtFixedPrice(Number(lot.id), u.id)));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    for (const r of results) if (r.status === 'rejected') expect(r.reason).toBeInstanceOf(UnprocessableEntityException);
    const offers = await db.sell_now_offers.findMany({ where: { art_lot_id: lot.id } });
    expect(offers).toMatchObject([{ status: 'accepted', agreed_price_cents: 7000n }]);
    expect(await lotRow(lot.id)).toMatchObject({ status: 'sold' });
  });

  it('sells nothing that could be charged but not settled as agreed', async () => {
    for (const [field, message] of [[{ currency: 'USD' }, 'currency must be EUR.'], [{ split_profile_key: 'other_profile' }, 'can only be sold in an auction']] as const) {
      const lot = await newLot({ buy_now_price_cents: 7000n, ...field });
      await expect(offerOn(lot)).rejects.toThrow(message);
      await expect(svc.purchaseAtFixedPrice(Number(lot.id), buyer.id)).rejects.toThrow(message);
      // An offer from before the rule: nobody can accept it, and the lot stays for sale.
      const old = await db.sell_now_offers.create({ data: { art_lot_id: lot.id, buyer_id: BigInt(buyer.id), offered_price_cents: 5000n, currency: lot.currency, status: 'submitted' } });
      await expect(svc.acceptOffer(Number(old.id), seller)).rejects.toThrow(message);
      expect([(await offerRow(Number(old.id))).status, (await lotRow(lot.id)).status]).toEqual(['submitted', 'active']);
      expect(await db.sell_now_offers.count({ where: { art_lot_id: lot.id } })).toBe(1);
    }

    // Accepted before the rule, in another currency: no payment page.
    const lot = await newLot({ currency: 'USD', status: 'sold' });
    const accepted = await db.sell_now_offers.create({ data: { art_lot_id: lot.id, buyer_id: BigInt(buyer.id), offered_price_cents: 5000n, agreed_price_cents: 5000n, currency: 'USD', status: 'accepted' } });
    await expect(svc.checkoutSession(Number(accepted.id), buyer.id)).rejects.toThrow('currency must be EUR.');
  });

  it('refuses a purchase without a price, after the window, or of a missing lot', async () => {
    const free = await newLot();
    const late = await newLot({ buy_now_price_cents: 7000n, buy_now_expires_at: new Date(Date.now() - 864e5) });
    await expect(svc.purchaseAtFixedPrice(Number(free.id), buyer.id)).rejects.toThrow(UnprocessableEntityException);
    await expect(svc.purchaseAtFixedPrice(Number(late.id), buyer.id)).rejects.toThrow(UnprocessableEntityException);
    await expect(svc.purchaseAtFixedPrice(999_999_999, buyer.id)).rejects.toThrow(NotFoundException);
  });

  it('buying a hybrid lot ends its auction, unless somebody has already bid', async () => {
    const inAuction = async (withBid: boolean) => {
      const lot = await newLot({ sale_mode: 'hybrid', buy_now_price_cents: 7000n });
      const ruleset = await db.auction_rulesets.create({ data: { name: `${P}-${n}` } });
      const auction = await db.auction.create({
        data: { title: 'A', slug: `${P}-a${n}`, ruleset_id: ruleset.id, status: 'live', starts_at: new Date(), ends_at: new Date(Date.now() + 864e5) },
      });
      const item = await db.auctionItem.create({ data: { auction_id: auction.id, art_lot_id: lot.id, lot_number: 1, status: 'open' } });
      if (withBid) await db.bid.create({ data: { auction_item_id: item.id, user_id: BigInt(other.id), amount_cents: 100n, status: 'accepted' } as any });
      return { lot, item };
    };
    const quiet = await inAuction(false);
    await svc.purchaseAtFixedPrice(Number(quiet.lot.id), buyer.id);
    expect((await db.auctionItem.findUniqueOrThrow({ where: { id: quiet.item.id } })).status).toBe('canceled');

    const contested = await inAuction(true);
    await expect(svc.purchaseAtFixedPrice(Number(contested.lot.id), buyer.id)).rejects.toThrow(UnprocessableEntityException);
    expect(await lotRow(contested.lot.id)).toMatchObject({ status: 'active' });
    expect(await db.sell_now_offers.count({ where: { art_lot_id: contested.lot.id } })).toBe(0);
  });

  it.each(['at the fixed price', 'with an accepted offer'])('a lot sold %s ends a bid that waited for the seller, and frees its money', async (way) => {
    const lot = await newLot({ sale_mode: 'hybrid', buy_now_price_cents: 7000n, reserve_price_cents: 6000n });
    const auction = await db.auction.create({ data: { title: 'A', slug: `${P}-r${n}`, status: 'closed', starts_at: new Date(), ends_at: new Date() } });
    const item = await db.auctionItem.create({ data: { auction_id: auction.id, art_lot_id: lot.id, lot_number: 1, status: 'reserve_not_met' } });
    const bid = await db.bid.create({ data: { auction_item_id: item.id, user_id: BigInt(other.id), amount_cents: 5000n, status: 'accepted', stripe_payment_intent_id: `pi_${P}_${n}`, payment_status: 'authorized' } as any });
    const reserve = await db.reserves.create({ data: { auction_item_id: item.id, reserve_price_cents: 6000n, highest_bid_cents: 5000n, status: 'not_reached' } });

    stripe.cancelPaymentIntent.mockClear();
    if (way === 'at the fixed price') await svc.purchaseAtFixedPrice(Number(lot.id), buyer.id);
    else await svc.acceptOffer(await offerOn(lot), seller);
    expect(stripe.cancelPaymentIntent.mock.calls).toEqual([[`pi_${P}_${n}`]]);
    expect(await db.reserves.findUniqueOrThrow({ where: { id: reserve.id } })).toMatchObject({ status: 'declined', decided_by: null });
    expect(await db.bid.findUniqueOrThrow({ where: { id: bid.id } })).toMatchObject({ status: 'outbid' });
    const later = new ReserveService(db, new CloseAuctionItemService(db, stripe as any), stripe as any);
    await expect(later.waive(Number(reserve.id), seller)).rejects.toThrow('already resolved');
    // Also when the lot went away in another way.
    await db.reserves.update({ where: { id: reserve.id }, data: { status: 'not_reached' } });
    await expect(later.waive(Number(reserve.id), seller)).rejects.toThrow('The lot can no longer be sold (status: sold).');
    await expect(later.counterOffer(Number(reserve.id), seller, { counter_offer_cents: 5500 })).rejects.toThrow('The lot can no longer be sold');
  });

  it('one person cannot take every work off sale: at most three unpaid ones, also at the same moment', async () => {
    const lots = [];
    for (let i = 0; i < 5; i++) lots.push(await newLot({ buy_now_price_cents: 7000n }));
    const results = await Promise.allSettled(lots.map(({ id }) => svc.purchaseAtFixedPrice(Number(id), buyer.id)));
    expect(results.filter(({ status }) => status === 'fulfilled')).toHaveLength(3);
    const left = lots[results.findIndex(({ status }) => status === 'rejected')]!;
    await expect(svc.purchaseAtFixedPrice(Number(left.id), buyer.id)).rejects.toThrow('not paid yet');
    expect((await lotRow(left.id)).status).toBe('active');
    await db.user.update({ where: { id: BigInt(other.id) }, data: { email_verified_at: null } });
    await expect(svc.purchaseAtFixedPrice(Number(left.id), other.id)).rejects.toThrow('confirm your e-mail address');
    await db.user.update({ where: { id: BigInt(other.id) }, data: { email_verified_at: new Date() } });
    await svc.purchaseAtFixedPrice(Number(left.id), other.id);
  });

  it('a lot takes three offers a day from one person, and none that a card cannot pay', async () => {
    const lot = await newLot();
    for (let i = 0; i < 3; i++) await svc.rejectOffer(await offerOn(lot), buyer);
    await expect(offerOn(lot)).rejects.toThrow('within a day');
    const last = await offerOn(lot, other);
    await expect(svc.counterOffer(last, seller, 100_000_000)).rejects.toThrow('too high');
    await expect(svc.createOffer(Number((await newLot()).id), buyer.id, { offered_price_cents: 100_000_000 })).rejects.toThrow('too high');
  });

  it('staff may answer for a seller, which the audit log keeps, but never about their own offer or bid', async () => {
    const lot = await newLot({ sale_mode: 'hybrid' });
    const own = await offerOn(lot, admin);
    await expect(svc.acceptOffer(own, admin)).rejects.toThrow('their own offer');
    await expect(svc.counterOffer(own, admin, 100)).rejects.toThrow('their own offer');
    const theirs = await offerOn(lot, buyer);
    await svc.acceptOffer(theirs, admin);
    expect(await db.admin_audit_log.findMany({ where: { actor_id: BigInt(admin.id), subject_type: 'App\\Models\\SellNowOffer', subject_id: BigInt(theirs) } })).toMatchObject([{ action: 'offer.accepted' }]);

    const held = await newLot({ sale_mode: 'auction', reserve_price_cents: 6000n });
    const auction = await db.auction.create({ data: { title: 'A', slug: `${P}-own${n}`, status: 'closed', starts_at: new Date(), ends_at: new Date() } });
    const item = await db.auctionItem.create({ data: { auction_id: auction.id, art_lot_id: held.id, lot_number: 1, status: 'reserve_not_met' } });
    await db.bid.create({ data: { auction_item_id: item.id, user_id: BigInt(admin.id), amount_cents: 5000n, status: 'accepted' } as any });
    const reserve = await db.reserves.create({ data: { auction_item_id: item.id, reserve_price_cents: 6000n, highest_bid_cents: 5000n, status: 'not_reached' } });
    const reserves = new ReserveService(db, new CloseAuctionItemService(db, stripe as any), stripe as any);
    await expect(reserves.waive(Number(reserve.id), admin)).rejects.toThrow('their own bid');
    await expect(reserves.counterOffer(Number(reserve.id), admin, { counter_offer_cents: 5500 })).rejects.toThrow('their own bid');
    await expect(reserves.decline(Number(reserve.id), admin)).rejects.toThrow('their own bid');
    expect((await reserves.waive(Number(reserve.id), seller)).status).toBe('waived');
  });

  it('a price that no card can pay does not take the work off sale', async () => {
    const lot = await newLot({ buy_now_price_cents: 100_000_000n });
    await expect(svc.purchaseAtFixedPrice(Number(lot.id), buyer.id)).rejects.toThrow('too high');
    const old = await db.sell_now_offers.create({ data: { art_lot_id: lot.id, buyer_id: BigInt(buyer.id), offered_price_cents: 100_000_000n, currency: 'EUR', status: 'submitted' } });
    await expect(svc.acceptOffer(Number(old.id), seller)).rejects.toThrow('too high');
    expect((await lotRow(lot.id)).status).toBe('active');
    expect(() => lotPrices({ buy_now_price_cents: 100_000_000 })).toThrow('too high');
    await svc.rejectOffer(Number(old.id), admin);
    expect(await db.admin_audit_log.count({ where: { actor_id: BigInt(admin.id), subject_id: old.id, action: 'offer.rejected' } })).toBe(1);
  });

  it('nobody buys their own lot', async () => {
    const lot = await newLot({ buy_now_price_cents: 7000n });
    await expect(offerOn(lot, seller)).rejects.toThrow('You cannot make an offer for your own lot.');
    await expect(svc.purchaseAtFixedPrice(Number(lot.id), seller.id)).rejects.toThrow('You cannot buy your own lot.');
    expect(await lotRow(lot.id)).toMatchObject({ status: 'active' });
    // Nor the work that somebody else sells for them.
    const { artwork_id } = await lotRow(lot.id);
    const consignment = await db.consignments.create({ data: { artwork_id, owner_id: BigInt(buyer.id), consignor_id: BigInt(seller.id), status: 'active' } as any });
    await db.art_lots.update({ where: { id: lot.id }, data: { consignment_id: consignment.id } });
    await expect(offerOn(lot, buyer)).rejects.toThrow('You cannot make an offer for your own lot.');
    await expect(svc.purchaseAtFixedPrice(Number(lot.id), buyer.id)).rejects.toThrow('You cannot buy your own lot.');
    expect(await db.sell_now_offers.count({ where: { art_lot_id: lot.id } })).toBe(0);
    await db.art_lots.update({ where: { id: lot.id }, data: { consignment_id: null } });
    await db.consignments.delete({ where: { id: consignment.id } });
  });

  it('a sale ends the other offers for the lot', async () => {
    const lot = await newLot();
    const [won, lost] = [await offerOn(lot), await offerOn(lot, other)];
    await svc.acceptOffer(won, seller);
    expect([(await offerRow(won)).status, (await offerRow(lost)).status]).toEqual(['accepted', 'rejected']);
  });

  it('paid → delivered → closed, and closing records the new owner once', async () => {
    const lot = await newLot();
    const id = await offerOn(lot);
    await svc.acceptOffer(id, seller);
    await expect(svc.confirmDelivery(id)).rejects.toThrow(UnprocessableEntityException);
    await db.sell_now_offers.update({ where: { id: BigInt(id) }, data: { status: 'paid' } });
    await expect(svc.closeSale(id)).rejects.toThrow(UnprocessableEntityException);

    // A full refund ends the sale.
    const pi = `pi_refunded_${id}`;
    await db.sell_now_offers.update({ where: { id: BigInt(id) }, data: { stripe_payment_intent_id: pi } });
    const settlement = await db.settlements.create({ data: {
      stripe_payment_intent_id: pi, stripe_event_id: 'e', profile_key: 'k', profile_version: 1, artist_bps: 4500, fund_bps: 4500, ops_bps: 1000,
      artist_cents: 0, fund_cents: 0, ops_cents: 0, gross_cents: 5000, status: 'refunded' } });
    try { await expect(svc.confirmDelivery(id)).rejects.toThrow('refunded'); }
    finally { await db.settlements.delete({ where: { id: settlement.id } }); }

    await svc.confirmDelivery(id);
    const results = await Promise.allSettled([svc.closeSale(id, 'Handed over'), svc.closeSale(id)]);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(await db.ownership_transfers.findMany({ where: { art_lot_id: lot.id } })).toMatchObject([{
      from_user_id: BigInt(seller.id), to_user_id: BigInt(buyer.id), transfer_price_cents: 5000n, channel: 'sell_now',
    }]);
    expect((await offerRow(id)).status).toBe('closed');
  });

  it('the buyer says where the work goes, and may correct it until it is sent', async () => {
    const lot = await newLot();
    const id = await offerOn(lot);
    await svc.acceptOffer(id, seller);
    const address = { name: 'B. Buyer', line1: 'Main St 1', city: 'Vidin', postal_code: '3700', country: 'bg', notes: 'Ring twice' };
    const shipment = { carrier: 'Speedy', tracking_number: 'T-1' };
    await expect(svc.saveAddress(id, buyer.id, address)).rejects.toThrow('after the payment');
    await db.sell_now_offers.update({ where: { id: BigInt(id) }, data: { status: 'paid' } });
    for (const person of [other, seller, admin]) await expect(svc.saveAddress(id, person.id, address)).rejects.toThrow(ForbiddenException);
    await expect(svc.saveAddress(id, buyer.id, { ...address, country: '12' })).rejects.toThrow('two-letter');
    await expect(svc.ship(id, shipment)).rejects.toThrow('not given a shipping address');

    await Promise.all([svc.saveAddress(id, buyer.id, address), svc.saveAddress(id, buyer.id, address)]); // two clicks
    await svc.saveAddress(id, buyer.id, { ...address, city: 'Sofia', notes: null });
    const profile = new ProfileService(db);
    const mine = async () => (await profile.getMyOffers(buyer.id)).data.find((offer) => offer.id === BigInt(id));
    expect(await mine()).toMatchObject({ status: 'paid', refunded: false, delivery: { shipping_city: 'Sofia', shipping_country: 'BG', shipped_at: null } });
    expect((await profile.getGalleryOffers(seller.id)).data.find((offer) => offer.id === BigInt(id))).not.toHaveProperty('delivery'); // not for the seller
    expect((await salesOfLots(db, [lot.id])).get(lot.id)).toMatchObject({ progress: 'paid' });

    await expect(svc.ship(id, { carrier: 'Speedy' })).rejects.toThrow('tracking_number');
    const sent = await Promise.allSettled([svc.ship(id, shipment), svc.ship(id, shipment)]);
    expect(sent.map((one) => one.status).sort()).toEqual(['fulfilled', 'rejected']);
    await expect(svc.saveAddress(id, buyer.id, address)).rejects.toThrow('already on its way');
    expect((await salesOfLots(db, [lot.id])).get(lot.id)).toMatchObject({ progress: 'shipped' });
    await svc.confirmDelivery(id);
    expect(await mine()).toMatchObject({ status: 'delivered', delivery: { carrier: 'Speedy', tracking_number: 'T-1', delivered_at: expect.any(Date) } });
    expect(await events(lot.id)).toEqual(['offer.submitted', 'offer.accepted', 'art_lot.sold', 'artwork.shipped', 'artwork.delivered']);
  });

  it('a work that came back after a refund belongs to the seller again, who can sell it', async () => {
    const lot = await newLot(); const works = new ArtworkService(db); const transfers = new OwnershipTransferService(db);
    const id = await offerOn(lot);
    await svc.acceptOffer(id, seller);
    const pi = `pi_return_${id}`;
    await db.sell_now_offers.update({ where: { id: BigInt(id) }, data: { status: 'delivered', stripe_payment_intent_id: pi } });
    await expect(svc.closeSale(id, 'x'.repeat(2001))).rejects.toThrow('notes');
    await expect(svc.closeSale(id, { a: 1 })).rejects.toThrow('notes');
    await svc.closeSale(id);
    const sale = await db.ownership_transfers.findFirstOrThrow({ where: { art_lot_id: lot.id } });
    const back = () => transfers.returnWork(Number(sale.id), admin.id, { reason: 'Damaged on the way' });
    await expect(back()).rejects.toThrow('does not have the whole payment back');
    expect((await works.getSalesHistory(String(lot.artwork_id))).data).toHaveLength(1);

    const settlement = await db.settlements.create({ data: {
      stripe_payment_intent_id: pi, stripe_event_id: 'e', profile_key: 'k', profile_version: 1, artist_bps: 4500, fund_bps: 4500, ops_bps: 1000,
      artist_cents: 0, fund_cents: 0, ops_cents: 0, gross_cents: 5000, status: 'refunded' } });
    const mine = async () => (await new ProfileService(db).getMyLots(seller.id)).data.find((row) => row.id === lot.id);
    try {
      await expect(transfers.returnWork(Number(sale.id), admin.id, {})).rejects.toThrow('reason');
      expect(await mine()).toMatchObject({ can_sell_again: false });
      const panel = async () => (await new PanelService(db).lots({ status: 'sold', perPage: 100 })).data.find((row) => row.id === lot.id)?.to_return;
      expect(await panel()).toBe(sale.id);
      // The buyer has put it up for sale: that has to end first.
      const resale = await db.art_lots.create({ data: { artwork_id: lot.artwork_id, consignor_id: BigInt(buyer.id), sale_mode: 'sell_now', status: 'active' } });
      await expect(back()).rejects.toThrow('already for sale');
      await db.art_lots.delete({ where: { id: resale.id } });
      const results = await Promise.allSettled([back(), back()]);
      expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
      expect(await mine()).toMatchObject({ can_sell_again: true, sale: { price_cents: 5000n } });
      expect(await panel()).toBeNull();
    } finally { await db.settlements.delete({ where: { id: settlement.id } }); }
    expect((await db.ownership_transfers.findFirstOrThrow({ where: { art_lot_id: lot.id, channel: 'private' } })).notes).toBeNull(); // the seller can read it
    expect(await currentOwnerId(db, Number(lot.artwork_id))).toBe(BigInt(seller.id));
    expect((await lotRow(lot.id)).artworks.status).toBe('listed');
    expect((await works.getSalesHistory(String(lot.artwork_id))).data).toEqual([]); // it was not sold after all
    expect(await events(lot.id)).toContain('ownership.returned');
    await expect(db.$transaction((tx) => assertNotForSale(tx, lot.artwork_id))).resolves.toBeUndefined();
  });

  it('the seller cannot change the page of a work that people bid on or have bought, and the staff can', async () => {
    const lot = await newLot(); const works = new ArtworkService(db); const key = String(lot.artwork_id);
    const change = (who: AuthenticatedUser, dto: object) => works.updateArtwork(key, who.id, who.role, dto as any);
    for (const dto of [{ description: 'A copy' }, { title: 'Other' }, { year_created: 1950 }, { dimensions: '1 cm' }, { medium: 'photography' }]) await expect(change(seller, dto)).rejects.toThrow('cannot change');
    await change(seller, { title: 'Work', resale_royalty_bps: 300 }); // nothing of the page
    await change(admin, { description: 'Corrected' });
    const log = await db.activity_log.findFirstOrThrow({ where: { subject_type: 'App\\Models\\Artwork', subject_id: lot.artwork_id }, orderBy: { id: 'desc' } });
    expect(JSON.parse(log.attribute_changes!)).toEqual({ attributes: { description: 'Corrected' }, old: { description: null } });
    await db.art_lots.update({ where: { id: lot.id }, data: { status: 'unsold' } });
    await change(seller, { description: 'Better' });

    // Sold, and the money given back before the buyer had the work.
    const pi = `pi_page_${lot.id}`;
    await db.art_lots.update({ where: { id: lot.id }, data: { status: 'sold' } });
    await db.sell_now_offers.create({ data: { art_lot_id: lot.id, buyer_id: BigInt(buyer.id), offered_price_cents: 1n, status: 'paid', stripe_payment_intent_id: pi } });
    await expect(change(seller, { description: 'Worse' })).rejects.toThrow('cannot change');
    const settlement = await db.settlements.create({ data: {
      stripe_payment_intent_id: pi, stripe_event_id: 'e', profile_key: 'k', profile_version: 1, artist_bps: 4500, fund_bps: 4500, ops_bps: 1000,
      artist_cents: 0, fund_cents: 0, ops_cents: 0, gross_cents: 1, status: 'refunded' } });
    try { await change(seller, { description: 'Right' }); } finally { await db.settlements.delete({ where: { id: settlement.id } }); }
  });

  it('a work leaves the website when nothing about it is open, and comes back as a draft', async () => {
    const lot = await newLot(); const works = new ArtworkService(db); const key = String(lot.artwork_id);
    await expect(works.archiveArtwork(key, seller)).rejects.toThrow('for sale');
    await expect(works.archiveArtwork(key, buyer)).rejects.toThrow(ForbiddenException);
    await db.art_lots.update({ where: { id: lot.id }, data: { status: 'unsold' } });
    const consignment = await db.consignments.create({ data: { artwork_id: lot.artwork_id, owner_id: BigInt(seller.id), consignor_id: BigInt(seller.id), commission_bps: 0, status: 'draft' } });
    try { await expect(works.archiveArtwork(key, seller)).rejects.toThrow('with a gallery'); } finally { await db.consignments.delete({ where: { id: consignment.id } }); }

    expect(await works.archiveArtwork(key, seller)).toMatchObject({ status: 'archived' });
    await expect(works.archiveArtwork(key, seller)).rejects.toThrow('not on the website');
    await expect(works.getVisibleArtwork(key, null)).rejects.toThrow(ForbiddenException);
    expect(await works.restoreArtwork(key, seller)).toMatchObject({ status: 'draft' });
    await expect(db.$transaction((tx) => assertNotForSale(tx, lot.artwork_id))).rejects.toThrow('Publish the work first');
    await works.submitArtwork(key, seller.id, seller.role);

    // What the staff took away stays away until the staff brings it back.
    await expect(works.archiveArtwork(key, admin)).rejects.toThrow('reason');
    await works.archiveArtwork(key, admin, { reason: 'A complaint' });
    await expect(works.restoreArtwork(key, seller)).rejects.toThrow('Our staff');
    await expect(db.$transaction((tx) => assertNotForSale(tx, lot.artwork_id))).rejects.toThrow('taken off the website');
    expect(await works.restoreArtwork(key, admin)).toMatchObject({ status: 'draft' });

    // A work that somebody bought: its page is proof of where it comes from.
    await db.artworks.update({ where: { id: lot.artwork_id }, data: { status: 'sold' } });
    await db.art_lots.update({ where: { id: lot.id }, data: { status: 'sold' } });
    await expect(works.archiveArtwork(key, seller)).rejects.toThrow('does not have it yet');
    await db.ownership_transfers.create({ data: { art_lot_id: lot.id, from_user_id: BigInt(seller.id), to_user_id: BigInt(buyer.id), transfer_price_cents: 1n, channel: 'sell_now', transferred_at: new Date() } });
    await expect(works.archiveArtwork(key, seller)).rejects.toThrow('belongs to somebody else');
    await works.archiveArtwork(key, admin, { reason: 'A court order' });
    expect(await works.restoreArtwork(key, admin)).toMatchObject({ status: 'sold' });
  });

  it('nothing is sent after the payment was given back', async () => {
    const lot = await newLot();
    const id = await offerOn(lot);
    const pi = `pi_back_${id}`;
    await db.sell_now_offers.update({ where: { id: BigInt(id) }, data: { status: 'paid', stripe_payment_intent_id: pi } });
    const address = { name: 'B', line1: 'Main St 1', city: 'Vidin', postal_code: '3700', country: 'BG' };
    await svc.saveAddress(id, buyer.id, address);
    const settlement = await db.settlements.create({ data: {
      stripe_payment_intent_id: pi, stripe_event_id: 'e', profile_key: 'k', profile_version: 1, artist_bps: 4500, fund_bps: 4500, ops_bps: 1000,
      artist_cents: 0, fund_cents: 0, ops_cents: 0, gross_cents: 5000, status: 'refunded' } });
    try {
      await expect(svc.saveAddress(id, buyer.id, address)).rejects.toThrow('refunded');
      await expect(svc.ship(id, { carrier: 'Speedy', tracking_number: 'T-1' })).rejects.toThrow('refunded');
      expect((await new ProfileService(db).getMyOffers(buyer.id)).data.find((offer) => offer.id === BigInt(id))).toMatchObject({ refunded: true });
      const sold = (await new ProfileService(db).getGalleryOffers(seller.id)).data.find((offer) => offer.id === BigInt(id));
      expect(sold).toMatchObject({ refunded: true });
      for (const secret of ['delivery', 'stripe_payment_intent_id']) expect(sold).not.toHaveProperty(secret);
    } finally { await db.settlements.delete({ where: { id: settlement.id } }); }
  });

  describe('a sale that nobody paid', () => {
    const end = (lot: { id: bigint }) => new UnpaidSaleService(db, stripe as any).end(Number(lot.id), admin.id);
    beforeEach(() => { stripe.expireCheckoutSession.mockReset(); stripe.cancelPaymentIntent.mockReset(); });

    it('ends only when Stripe has closed the payment page, and the work is for sale again', async () => {
      const lot = await newLot();
      await expect(end(lot)).rejects.toThrow('not sold');
      const id = await offerOn(lot);
      await svc.acceptOffer(id, seller);
      await db.sell_now_offers.update({ where: { id: BigInt(id) }, data: { stripe_checkout_session_id: `cs_${id}` } });

      stripe.expireCheckoutSession.mockRejectedValueOnce(new Error('complete'));
      await expect(end(lot)).rejects.toThrow('not certain');
      expect([(await offerRow(id)).status, (await lotRow(lot.id)).status]).toEqual(['accepted', 'sold']);

      await end(lot);
      expect(stripe.expireCheckoutSession).toHaveBeenLastCalledWith(`cs_${id}`);
      expect((await offerRow(id)).status).toBe('expired');
      expect(await lotRow(lot.id)).toMatchObject({ status: 'unsold', artworks: { status: 'listed' } });
      expect(await events(lot.id)).toContain('art_lot.unpaid_sale_ended');
      await expect(svc.checkoutSession(id, buyer.id)).rejects.toThrow(NotFoundException);
      await expect(end(lot)).rejects.toThrow('not sold');
    });

    it('a paid sale does not end', async () => {
      const lot = await newLot();
      const id = await offerOn(lot);
      await svc.acceptOffer(id, seller);
      await db.sell_now_offers.update({ where: { id: BigInt(id) }, data: { status: 'paid' } });
      await expect(end(lot)).rejects.toThrow('was paid');
      expect((await lotRow(lot.id)).status).toBe('sold');
    });

    it('a payment page that opens while the sale ends is closed', async () => {
      const lot = await newLot();
      const id = await offerOn(lot);
      await svc.acceptOffer(id, seller);
      const late = { ...stripe, createCheckoutSession: async () => { await end(lot); return { session_id: 'cs_late', checkout_url: 'x' }; } };
      await expect(new SellNowService(db, late as any).checkoutSession(id, buyer.id)).rejects.toThrow('has ended');
      expect(stripe.expireCheckoutSession).toHaveBeenCalledWith('cs_late');
    });

    it('a win ends after the time to pay, but not while money is reserved', async () => {
      const lot = await newLot({ sale_mode: 'auction', status: 'sold' });
      const auction = await db.auction.create({ data: { title: 'A', slug: `${P}-unpaid`, status: 'closed', starts_at: new Date(Date.now() - 2 * 864e5), ends_at: new Date(Date.now() - 864e5) } });
      const item = await db.auctionItem.create({ data: { auction_id: auction.id, art_lot_id: lot.id, lot_number: 1, status: 'sold', fulfillment_status: 'awaiting_payment', payment_deadline: new Date(Date.now() + 864e5) } as any });
      const bid = await db.bid.create({ data: { auction_item_id: item.id, user_id: BigInt(buyer.id), amount_cents: 5000n, status: 'won', payment_status: 'authorized', stripe_payment_intent_id: `pi_${P}_unpaid` } as any });
      await db.auctionItem.update({ where: { id: item.id }, data: { winning_bid_id: bid.id } });

      const offered = async () => (await db.art_lots.count({ where: { id: lot.id, ...unpaidSales(new Date()) } })) === 1;
      await expect(end(lot)).rejects.toThrow('still has time');
      expect(await offered()).toBe(false);
      await db.auctionItem.update({ where: { id: item.id }, data: { payment_deadline: new Date(Date.now() - 864e5) } });
      expect(await offered()).toBe(true);
      await db.bid.update({ where: { id: bid.id }, data: { authorization_expires_at: new Date(Date.now() + 864e5) } });
      expect(await offered()).toBe(false);
      stripe.retrievePaymentIntent.mockResolvedValueOnce({ status: 'requires_capture' });
      await expect(end(lot)).rejects.toThrow('is reserved');
      expect(stripe.cancelPaymentIntent).not.toHaveBeenCalled();
      stripe.retrievePaymentIntent.mockRejectedValueOnce(new Error('no answer'));
      await expect(end(lot)).rejects.toThrow('not certain');

      stripe.retrievePaymentIntent.mockResolvedValue({ status: 'canceled' });
      stripe.cancelPaymentIntent.mockRejectedValueOnce(new Error('already captured'));
      await expect(end(lot)).rejects.toThrow('not certain');
      // The winner gives another card while Stripe answers.
      stripe.cancelPaymentIntent.mockImplementationOnce(async () => { await db.bid.update({ where: { id: bid.id }, data: { stripe_payment_intent_id: `pi_${P}_new` } }); });
      await expect(end(lot)).rejects.toThrow('another card');
      expect((await lotRow(lot.id)).status).toBe('sold');

      await end(lot);
      expect(stripe.cancelPaymentIntent).toHaveBeenLastCalledWith(`pi_${P}_new`);
      expect(await db.auctionItem.findUniqueOrThrow({ where: { id: item.id } })).toMatchObject({ fulfillment_status: 'payment_failed', payment_deadline: null });
      expect((await db.bid.findUniqueOrThrow({ where: { id: bid.id } })).payment_status).toBe('canceled');
      expect((await lotRow(lot.id)).status).toBe('unsold');
    });
  });
});
