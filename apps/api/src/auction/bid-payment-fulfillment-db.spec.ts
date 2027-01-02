/**
 * Paid bids, renewed authorizations, and the way of a won item to its new owner, on a real MariaDB.
 * Only the Stripe API is faked.
 *
 * Requires DATABASE_URL pointing to a migrated database named exactly arteuction_test.
 */
import { jest } from '@jest/globals';
import { PrismaService } from '../prisma.service';
import { AuctionFulfillmentService } from './auction-fulfillment.service';
import { ProfileService } from '../profile/profile.service';
import { SchedulerService } from '../scheduler/scheduler.service';
import { BidConcurrencyService, BidRejected } from './bid-concurrency.service';
import { BidPaymentService } from './bid-payment.service';
import type { CardPayment } from './payment-method';

const describeWithDb = process.env.DATABASE_URL ? describe : describe.skip;
const P = 'bidpay'; // prefix of every row this suite creates
const fn = () => jest.fn() as any;
const ADDRESS = { name: 'Bob', line1: 'Main St 1', city: 'Sofia', postal_code: '1000', country: 'bg' };

describeWithDb('Paid bids and auction fulfilment on MariaDB', () => {
  let db: PrismaService; let payments: BidPaymentService; let fulfillment: AuctionFulfillmentService;
  let seller: number; let alice: number; let bob: number; let artworkId: bigint;
  let n = 0; let pi = 0;
  const stripe = { enabled: true, authorizePayment: fn(), retrievePaymentIntent: fn(), cancelPaymentIntent: fn(), reservedPayments: fn() };

  beforeAll(async () => {
    db = new PrismaService();
    await db.$connect();
    const [{ name }] = await db.$queryRaw<[{ name: string }]>`SELECT DATABASE() AS name`;
    if (name !== 'arteuction_test') throw new Error(`Refusing to write to database "${name}"`);
    await cleanup();
    payments = new BidPaymentService(db, stripe as any, new BidConcurrencyService(db));
    fulfillment = new AuctionFulfillmentService(db);
    const user = async (key: string) => Number((await db.user.create({ data: { name: key, email: `${P}-${key}@test.invalid`, password: 'x' } as any })).id);
    seller = await user('seller'); alice = await user('alice'); bob = await user('bob');
    artworkId = (await db.artworks.create({
      data: { user_id: BigInt(seller), title: 'Work', slug: `${P}-artwork`, medium: 'painting', status: 'in_auction' } as any,
    })).id;
  }, 60_000);
  beforeEach(() => {
    jest.resetAllMocks();
    stripe.enabled = true;
    stripe.authorizePayment.mockImplementation(async () => ({ id: `pi_${P}_${++pi}`, status: 'requires_capture', createdAt: new Date() }));
  });
  afterAll(async () => { await cleanup(); await db.$disconnect(); }, 60_000);

  async function cleanup() {
    await db.$transaction(async (tx) => {
      await tx.$executeRawUnsafe('SET FOREIGN_KEY_CHECKS = 0');
      const items = `SELECT i.id FROM auction_items i JOIN auctions a ON a.id = i.auction_id WHERE a.slug LIKE '${P}-%'`;
      const lots  = `SELECT l.id FROM art_lots l JOIN artworks a ON a.id = l.artwork_id WHERE a.slug = '${P}-artwork'`;
      for (const sql of [
        `DELETE FROM domain_events WHERE aggregate_type = 'AuctionItem' AND aggregate_id IN (${items})`,
        `DELETE FROM domain_events WHERE aggregate_type = 'ArtLot' AND aggregate_id IN (${lots})`,
        `DELETE FROM ownership_transfers WHERE art_lot_id IN (${lots})`,
        `DELETE FROM auction_fulfillments WHERE auction_item_id IN (${items})`,
        `DELETE FROM bids WHERE auction_item_id IN (${items})`,
        `DELETE i FROM auction_items i JOIN auctions a ON a.id = i.auction_id WHERE a.slug LIKE '${P}-%'`,
        `DELETE FROM auctions WHERE slug LIKE '${P}-%'`,
        `DELETE l FROM art_lots l JOIN artworks a ON a.id = l.artwork_id WHERE a.slug = '${P}-artwork'`,
        `DELETE FROM artworks WHERE slug = '${P}-artwork'`,
        `DELETE FROM users WHERE email LIKE '${P}-%'`,
      ]) await tx.$executeRawUnsafe(sql);
      await tx.$executeRawUnsafe('SET FOREIGN_KEY_CHECKS = 1');
    }, { timeout: 30_000 });
  }

  async function openItem(auctionStatus: 'live' | 'published' = 'live') {
    const auction = await db.auction.create({
      data: { title: 'A', slug: `${P}-${++n}`, status: auctionStatus, starts_at: new Date(Date.now() - 864e5), ends_at: new Date(Date.now() + 864e5) },
    });
    const lot = await db.art_lots.create({
      data: { artwork_id: artworkId, sale_mode: 'auction', status: 'active', starting_bid_cents: 1000n, consignor_id: BigInt(seller) } as any,
    });
    const item = await db.auctionItem.create({ data: { auction_id: auction.id, art_lot_id: lot.id, lot_number: 1, status: 'open', bid_increment_cents: 100n } });
    return { auction: String(auction.id), id: Number(item.id) };
  }
  type Item = Awaited<ReturnType<typeof openItem>>;
  const CARD: CardPayment = { paymentMethodId: 'pm_x' };
  const bid = (item: Item, bidderId: number, amountCents: number, auction = item.auction, payment: CardPayment = CARD) =>
    payments.placeBid({ auction, auctionItemId: item.id, bidderId, amountCents, payment });
  const bidsOf = (item: Item) => db.bid.findMany({ where: { auction_item_id: item.id }, orderBy: { id: 'asc' } });

  describe('bids', () => {
    it('stores the authorization and the event with the bid', async () => {
      const item = await openItem();
      const { bidId } = await bid(item, bob, 1500);
      const [row] = await bidsOf(item);
      expect(row).toMatchObject({ id: bidId, status: 'accepted', payment_status: 'authorized', stripe_payment_intent_id: `pi_${P}_${pi}` });
      expect(Math.abs(row.authorization_expires_at!.getTime() - Date.now() - 7 * 864e5)).toBeLessThan(60_000);
      expect(row.created_at).not.toBeNull();
      expect(stripe.authorizePayment).toHaveBeenCalledWith(expect.objectContaining({ amountCents: 1500, currency: 'EUR', paymentMethodId: 'pm_x' }));
      expect(await db.domain_events.count({ where: { idempotency_key: `bid.placed:${bidId}` } })).toBe(1);
    });

    it('does not touch the card for a bid that is refused anyway', async () => {
      const item = await openItem();
      await expect(bid(item, bob, 999)).rejects.toThrow(BidRejected);
      await expect(bid(await openItem('published'), bob, 5000)).rejects.toThrow('not live');
      await expect(bid(item, bob, 5000, (await openItem()).auction)).rejects.toMatchObject({ status: 404 });
      stripe.enabled = false;
      await expect(bid(item, bob, 5000)).rejects.toMatchObject({ status: 503 });
      expect(stripe.authorizePayment).not.toHaveBeenCalled();
    });

    it('a declined card gives no bid', async () => {
      const item = await openItem();
      stripe.authorizePayment.mockRejectedValueOnce(Object.assign(new Error('Insufficient funds'), { type: 'StripeCardError' }));
      await expect(bid(item, bob, 1500)).rejects.toMatchObject({ status: 402 });
      stripe.authorizePayment.mockResolvedValueOnce({ id: 'pi_bad', status: 'requires_payment_method', createdAt: new Date() });
      await expect(bid(item, bob, 1500)).rejects.toMatchObject({ status: 402 });
      expect(stripe.cancelPaymentIntent.mock.calls).toEqual([['pi_bad']]);
      expect(await bidsOf(item)).toEqual([]);
    });

    describe('when the bank asks for a confirmation', () => {
      /** The first request, and then what Stripe says about its payment. */
      async function unconfirmed(item: Item, amountCents = 1500) {
        const id = `pi_${P}_${++pi}`;
        let metadata = {};
        stripe.authorizePayment.mockImplementationOnce(async (p: any) => { metadata = p.metadata; return { id, status: 'requires_action', clientSecret: `${id}_secret`, createdAt: new Date() }; });
        await expect(bid(item, bob, amountCents)).rejects.toMatchObject({
          status: 402, response: { code: 'confirmation_required', payment_intent_id: id, client_secret: `${id}_secret` },
        });
        expect(await db.bid.count({ where: { stripe_payment_intent_id: id } })).toBe(0);
        stripe.retrievePaymentIntent.mockImplementation(async () => ({ id, status: 'requires_capture', amountCents, currency: 'EUR', metadata, createdAt: new Date(Date.now() - 5 * 60_000) }));
        return { paymentIntentId: id };
      }

      it('the bid counts after it, once, also when it is sent twice', async () => {
        const item = await openItem();
        const payment = await unconfirmed(item);
        const [a, b] = await Promise.all([1, 2].map(() => bid(item, bob, 1500, item.auction, payment)));
        expect(b.bidId).toBe(a.bidId);
        expect(await bidsOf(item)).toMatchObject([{ status: 'accepted', payment_status: 'authorized', stripe_payment_intent_id: payment.paymentIntentId }]);
        expect(stripe.authorizePayment).toHaveBeenCalledTimes(1);
        expect(stripe.cancelPaymentIntent).not.toHaveBeenCalled();
      });

      it('two requests with one payment wait for each other, so a refusal does not take the money from a bid', async () => {
        const item = await openItem();
        const payment = await unconfirmed(item);
        let running = 0; let most = 0;
        const answer = await stripe.retrievePaymentIntent();
        stripe.retrievePaymentIntent.mockImplementation(async () => { most = Math.max(most, ++running); await new Promise((next) => { setTimeout(next, 100); }); running--; return answer; });
        await Promise.all([1, 2, 3].map(() => bid(item, bob, 1500, item.auction, payment)));
        expect(most).toBe(1);
        expect(await db.cache_locks.count({ where: { key: { contains: payment.paymentIntentId } } })).toBe(0);
        // A payment for a maximum is not one for a bid.
        stripe.retrievePaymentIntent.mockResolvedValueOnce({ ...answer, metadata: { ...answer.metadata, maximum: 'true' } });
        await expect(bid(await openItem(), alice, 1500, item.auction, payment)).rejects.toMatchObject({ status: 404 });
        stripe.retrievePaymentIntent.mockResolvedValueOnce({ ...answer, metadata: { ...answer.metadata, maximum: 'true' } });
        await expect(bid(item, bob, 1500, item.auction, payment)).rejects.toThrow('made for something else');
      });

      it('somebody was faster: the money is released', async () => {
        const item = await openItem();
        const payment = await unconfirmed(item);
        await bid(item, alice, 2000);
        await expect(bid(item, bob, 1500, item.auction, payment)).rejects.toThrow('The bid is below the minimum of EUR 21.00');
        expect(stripe.cancelPaymentIntent.mock.calls).toEqual([[payment.paymentIntentId]]);
      });

      it('a payment of somebody else, for another lot or another amount is refused and left alone', async () => {
        const item = await openItem(); const other = await openItem();
        const payment = await unconfirmed(item);
        await expect(bid(item, alice, 1500, item.auction, payment)).rejects.toMatchObject({ status: 422 });
        await expect(bid(item, bob, 9000, item.auction, payment)).rejects.toMatchObject({ status: 422 });
        await expect(bid(other, bob, 1500, other.auction, payment)).rejects.toMatchObject({ status: 422 });
        expect(stripe.cancelPaymentIntent).not.toHaveBeenCalled();
        expect([...await bidsOf(item), ...await bidsOf(other)]).toEqual([]);
      });

      it('the reservation ends 7 days after the payment was made, not after the confirmation', async () => {
        const item = await openItem();
        await bid(item, bob, 1500, item.auction, await unconfirmed(item));
        const [{ authorization_expires_at: end }] = await bidsOf(item);
        expect(Math.abs(end!.getTime() - (Date.now() - 5 * 60_000 + 7 * 864e5))).toBeLessThan(30_000);
      });

      it('a late confirmation is refused and released, unless its bid is there already', async () => {
        const item = await openItem();
        const payment = await unconfirmed(item);
        const seen = await stripe.retrievePaymentIntent();
        const late = { ...seen, createdAt: new Date(Date.now() - 16 * 60_000) };
        for (const status of ['requires_capture', 'requires_action']) {
          stripe.cancelPaymentIntent.mockClear();
          stripe.retrievePaymentIntent.mockResolvedValueOnce({ ...late, status });
          await expect(bid(item, bob, 1500, item.auction, payment)).rejects.toMatchObject({ status: 402, message: expect.stringContaining('took too long') });
          expect(stripe.cancelPaymentIntent.mock.calls).toEqual([[payment.paymentIntentId]]);
        }
        expect(await bidsOf(item)).toEqual([]);

        stripe.cancelPaymentIntent.mockClear();
        const { bidId } = await bid(item, bob, 1500, item.auction, payment);
        stripe.retrievePaymentIntent.mockResolvedValueOnce(late);
        expect((await bid(item, bob, 1500, item.auction, payment)).bidId).toBe(bidId);
        expect(stripe.cancelPaymentIntent).not.toHaveBeenCalled();
      });

      it('no confirmation, no bid', async () => {
        const item = await openItem();
        const payment = await unconfirmed(item);
        const seen = await stripe.retrievePaymentIntent();
        for (const [status, releases] of [['requires_payment_method', 1], ['canceled', 0], ['requires_action', 0]] as const) {
          stripe.cancelPaymentIntent.mockClear();
          stripe.retrievePaymentIntent.mockResolvedValueOnce({ ...seen, status });
          await expect(bid(item, bob, 1500, item.auction, payment)).rejects.toMatchObject({ status: 402 });
          expect(stripe.cancelPaymentIntent).toHaveBeenCalledTimes(releases);
        }
        expect(await bidsOf(item)).toEqual([]);
      });
    });

    it('of equal bids at the same moment one wins, and the others get their money released', async () => {
      const item = await openItem();
      const results = await Promise.allSettled([alice, bob, alice, bob].map((user) => bid(item, user, 2000)));
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const rows = await bidsOf(item);
      expect(rows).toHaveLength(1);
      const authorized = stripe.authorizePayment.mock.calls.length;
      expect(stripe.cancelPaymentIntent).toHaveBeenCalledTimes(authorized - 1);
      expect(stripe.cancelPaymentIntent).not.toHaveBeenCalledWith(rows[0].stripe_payment_intent_id);
    });

    it('a higher bid that waited for the lock is accepted', async () => {
      const item = await openItem();
      const results = await Promise.allSettled([bid(item, alice, 2000), bid(item, bob, 9000)]);
      expect(results[1].status).toBe('fulfilled');
      expect((await bidsOf(item)).filter((b) => b.status === 'accepted')).toMatchObject([{ user_id: BigInt(bob), amount_cents: 9000n }]);
    });
  });

  async function wonItem(paymentStatus: 'authorization_expired' | 'captured', fulfillmentStatus: 'awaiting_payment' | 'paid') {
    const item = await openItem();
    const { bidId } = await bid(item, bob, 3000);
    await db.bid.update({ where: { id: bidId }, data: { status: 'won', payment_status: paymentStatus } });
    await db.auctionItem.update({
      where: { id: item.id }, data: { status: 'sold', winning_bid_id: bidId, winner_user_id: BigInt(bob), fulfillment_status: fulfillmentStatus },
    });
    return item;
  }

  it('only the winner renews an expired authorization, once', async () => {
    const item = await wonItem('authorization_expired', 'awaiting_payment');
    await expect(payments.reAuthorize(item.id, alice, CARD)).rejects.toMatchObject({ status: 404 });
    stripe.cancelPaymentIntent.mockClear(); stripe.authorizePayment.mockClear();
    const results = await Promise.allSettled([1, 2].map(() => payments.reAuthorize(item.id, bob, CARD)));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const [row] = await bidsOf(item);
    expect(row).toMatchObject({ status: 'won', payment_status: 'authorized' });
    expect(stripe.cancelPaymentIntent).toHaveBeenCalledTimes(stripe.authorizePayment.mock.calls.length - 1);
    expect(stripe.cancelPaymentIntent).not.toHaveBeenCalledWith(row.stripe_payment_intent_id);
    await expect(payments.reAuthorize(item.id, bob, CARD)).rejects.toMatchObject({ status: 422 });
  });

  it('a renewed authorization can need a confirmation too', async () => {
    const item = await wonItem('authorization_expired', 'awaiting_payment');
    let metadata = {};
    stripe.authorizePayment.mockImplementationOnce(async (p: any) => { metadata = p.metadata; return { id: 'pi_again', status: 'requires_action', clientSecret: 's', createdAt: new Date() }; });
    await expect(payments.reAuthorize(item.id, bob, CARD)).rejects.toMatchObject({ status: 402, response: { code: 'confirmation_required' } });
    stripe.cancelPaymentIntent.mockClear();
    stripe.retrievePaymentIntent.mockImplementation(async () => ({ id: 'pi_again', status: 'requires_capture', amountCents: 3000, currency: 'EUR', metadata, createdAt: new Date() }));
    const results = await Promise.allSettled([1, 2].map(() => payments.reAuthorize(item.id, bob, { paymentIntentId: 'pi_again' })));
    expect(results.some((r) => r.status === 'fulfilled')).toBe(true);
    expect(await bidsOf(item)).toMatchObject([{ payment_status: 'authorized', stripe_payment_intent_id: 'pi_again' }]);
    expect(stripe.cancelPaymentIntent).not.toHaveBeenCalled();
  });

  it('a confirmed renewal that is not needed any more is released', async () => {
    const item = await wonItem('authorization_expired', 'awaiting_payment');
    let metadata = {};
    stripe.authorizePayment.mockImplementationOnce(async (p: any) => { metadata = p.metadata; return { id: 'pi_second', status: 'requires_action', clientSecret: 's', createdAt: new Date() }; });
    await expect(payments.reAuthorize(item.id, bob, CARD)).rejects.toMatchObject({ status: 402 });
    await payments.reAuthorize(item.id, bob, CARD); // in another window, without a confirmation
    stripe.cancelPaymentIntent.mockClear();
    stripe.retrievePaymentIntent.mockResolvedValueOnce({ id: 'pi_second', status: 'requires_capture', amountCents: 3000, currency: 'EUR', metadata, createdAt: new Date() });
    await expect(payments.reAuthorize(item.id, bob, { paymentIntentId: 'pi_second' })).rejects.toMatchObject({ status: 422 });
    expect(stripe.cancelPaymentIntent.mock.calls).toEqual([['pi_second']]);
  });

  it('reserved money without a bid is released, also after a failure, and only for this site', async () => {
    const item = await openItem();
    await bid(item, bob, 1500);
    const [{ stripe_payment_intent_id: used }] = await bidsOf(item);
    const scheduler = new SchedulerService(db, stripe as any, {} as any, {} as any);
    (scheduler as any).logger = { log: jest.fn(), error: jest.fn() };
    stripe.reservedPayments.mockResolvedValue(['pi_left_1', used, 'pi_left_2']);
    stripe.cancelPaymentIntent.mockRejectedValueOnce(new Error('no answer'));

    const before = process.env.APP_URL;
    try {
      delete process.env.APP_URL;
      await scheduler.releaseAbandonedPayments();
      expect(stripe.reservedPayments).not.toHaveBeenCalled();

      process.env.APP_URL = 'https://one.test/';
      await scheduler.releaseAbandonedPayments();
      const [site, until] = stripe.reservedPayments.mock.calls[0];
      expect(site).toBe('https://one.test');
      expect(Math.abs(until.getTime() - (Date.now() - 30 * 60_000))).toBeLessThan(5_000);
      expect(stripe.cancelPaymentIntent.mock.calls).toEqual([['pi_left_1'], ['pi_left_2']]);

      await bid(await openItem(), bob, 1500);
      expect(stripe.authorizePayment.mock.calls.at(-1)[0].metadata).toMatchObject({ site: 'https://one.test', bidder_id: String(bob) });
    } finally {
      if (before === undefined) delete process.env.APP_URL; else process.env.APP_URL = before;
    }
  });

  it('after a full refund nothing is sent, and the winner is told', async () => {
    const item = await wonItem('captured', 'paid');
    const [{ stripe_payment_intent_id: paid }] = await bidsOf(item);
    await fulfillment.saveAddress(item.id, bob, ADDRESS);
    const settlement = await db.settlements.create({ data: {
      stripe_payment_intent_id: paid!, stripe_event_id: 'e', profile_key: 'k', profile_version: 1, artist_bps: 4500, fund_bps: 4500, ops_bps: 1000,
      artist_cents: 0, fund_cents: 0, ops_cents: 0, gross_cents: 3000, status: 'partially_refunded' } });
    const mine = async () => (await new ProfileService(db).getWonItems(bob)).data.find((lot) => Number(lot.id) === item.id);
    try {
      expect(await mine()).toMatchObject({ refunded: false });
      expect(await mine()).not.toHaveProperty('stripe_payment_intent_id');
      await db.settlements.update({ where: { id: settlement.id }, data: { status: 'refunded' } });
      expect(await mine()).toMatchObject({ refunded: true });
      await expect(fulfillment.saveAddress(item.id, bob, ADDRESS)).rejects.toThrow('refunded');
      await expect(fulfillment.ship(item.id, { carrier: 'DHL', tracking_number: '1' })).rejects.toThrow('refunded');
      await db.auctionItem.update({ where: { id: item.id }, data: { fulfillment_status: 'shipped' } });
      await expect(fulfillment.confirmDelivery(item.id)).rejects.toThrow('refunded');
      expect(await db.ownership_transfers.count({ where: { auction_item_id: item.id } })).toBe(0);
    } finally { await db.settlements.delete({ where: { id: settlement.id } }); }
  });

  it('a paid item gets an address, is shipped, delivered, and changes its owner once', async () => {
    const unpaid = await wonItem('authorization_expired', 'awaiting_payment');
    await expect(fulfillment.saveAddress(unpaid.id, bob, ADDRESS)).rejects.toMatchObject({ status: 422 });
    await expect(fulfillment.ship(unpaid.id, { carrier: 'DHL', tracking_number: '1' })).rejects.toMatchObject({ status: 422 });

    const item = await wonItem('captured', 'paid');
    await expect(fulfillment.ship(item.id, { carrier: 'DHL', tracking_number: '1' })).rejects.toThrow('address');
    await expect(fulfillment.saveAddress(item.id, alice, ADDRESS)).rejects.toMatchObject({ status: 403 });
    await expect(fulfillment.saveAddress(item.id, bob, { ...ADDRESS, city: ' ' })).rejects.toMatchObject({ status: 422 });
    await fulfillment.saveAddress(item.id, bob, ADDRESS);
    expect(await fulfillment.saveAddress(item.id, bob, { ...ADDRESS, city: 'Varna' })).toMatchObject({ shipping_city: 'Varna', shipping_country: 'BG' });
    await expect(fulfillment.confirmDelivery(item.id)).rejects.toMatchObject({ status: 422 });
    await expect(fulfillment.ship(item.id, { carrier: 'DHL' })).rejects.toMatchObject({ status: 422 });
    expect((await fulfillment.ship(item.id, { carrier: 'DHL', tracking_number: '1' })).shipped_at).not.toBeNull();
    await expect(fulfillment.saveAddress(item.id, bob, ADDRESS)).rejects.toMatchObject({ status: 422 });

    const results = await Promise.allSettled([1, 2].map(() => fulfillment.confirmDelivery(item.id, { notes: 'ok' })));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect((await db.auctionItem.findUniqueOrThrow({ where: { id: item.id } })).fulfillment_status).toBe('delivered');
    expect(await db.ownership_transfers.findMany({ where: { auction_item_id: item.id } })).toMatchObject([
      { from_user_id: BigInt(seller), to_user_id: BigInt(bob), transfer_price_cents: 3000n, channel: 'auction' },
    ]);
    expect(await db.domain_events.count({ where: { idempotency_key: {
      in: [`artwork.shipped:${item.id}`, `artwork.delivered:auction:${item.id}`, `ownership.transferred:auction:${item.id}`],
    } } })).toBe(3);
    await expect(fulfillment.ship(999_999_999, { carrier: 'DHL', tracking_number: '1' })).rejects.toMatchObject({ status: 404 });
  });
});
