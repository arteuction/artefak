/**
 * Automatic bids up to a maximum, on a real MariaDB. Only the Stripe API is faked.
 *
 * Requires DATABASE_URL pointing to a migrated database named exactly arteuction_test.
 */
import { jest } from '@jest/globals';
import { PrismaService } from '../prisma.service';
import { AuctionService } from './auction.service';
import { BidConcurrencyService } from './bid-concurrency.service';
import { BidPaymentService } from './bid-payment.service';
import { CloseAuctionItemService } from './close-auction-item.service';

const describeWithDb = process.env.DATABASE_URL ? describe : describe.skip;
const P = 'autobid'; // prefix of every row this suite creates
const fn = () => jest.fn() as any;
const STEP = 100;

describeWithDb('Automatic bids on MariaDB', () => {
  let db: PrismaService; let payments: BidPaymentService; let auctions: AuctionService;
  let seller: number; let ana: number; let bob: number; let eve: number; let artworkId: bigint;
  let n = 0; let pi = 0;
  /** What the card of each payment has reserved. A released payment is taken out. */
  const reserved = new Map<string, number>();
  const stripe = { enabled: true, authorizePayment: fn(), cancelPaymentIntent: fn() };
  const gateway = { emitBidPlaced: fn(), emitBidOutbid: fn(), emitLotClosed: fn() };

  beforeAll(async () => {
    db = new PrismaService();
    await db.$connect();
    const [{ name }] = await db.$queryRaw<[{ name: string }]>`SELECT DATABASE() AS name`;
    if (name !== 'arteuction_test') throw new Error(`Refusing to write to database "${name}"`);
    await cleanup();
    payments = new BidPaymentService(db, stripe as any, new BidConcurrencyService(db, gateway as any));
    auctions = new AuctionService(db, stripe as any);
    const user = async (key: string) => Number((await db.user.create({ data: { name: key, email: `${P}-${key}@test.invalid`, password: 'x' } as any })).id);
    seller = await user('seller'); ana = await user('ana'); bob = await user('bob'); eve = await user('eve');
    artworkId = (await db.artworks.create({
      data: { user_id: BigInt(ana), title: 'Work', slug: `${P}-artwork`, medium: 'painting', status: 'in_auction' } as any,
    })).id;
  }, 60_000);
  beforeEach(() => {
    jest.resetAllMocks();
    reserved.clear();
    stripe.authorizePayment.mockImplementation(async ({ amountCents }: any) => {
      const id = `pi_${P}_${++pi}`;
      reserved.set(id, amountCents);
      return { id, status: 'requires_capture', createdAt: new Date() };
    });
    stripe.cancelPaymentIntent.mockImplementation(async (id: string) => { if (!reserved.delete(id)) throw new Error(`${id} is not reserved`); });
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
        `DELETE FROM bids WHERE auction_item_id IN (${items})`,
        `DELETE FROM max_bids WHERE auction_item_id IN (${items})`,
        `DELETE FROM reserves WHERE auction_item_id IN (${items})`,
        `DELETE i FROM auction_items i JOIN auctions a ON a.id = i.auction_id WHERE a.slug LIKE '${P}-%'`,
        `DELETE FROM auctions WHERE slug LIKE '${P}-%'`,
        `DELETE FROM auction_rulesets WHERE name LIKE '${P}-%'`,
        `DELETE l FROM art_lots l JOIN artworks a ON a.id = l.artwork_id WHERE a.slug = '${P}-artwork'`,
        `DELETE FROM artworks WHERE slug = '${P}-artwork'`,
        `DELETE FROM users WHERE email LIKE '${P}-%'`,
      ]) await tx.$executeRawUnsafe(sql);
      await tx.$executeRawUnsafe('SET FOREIGN_KEY_CHECKS = 1');
    }, { timeout: 30_000 });
  }

  /** A lot that starts at 1000 cents, with steps of 100. */
  async function openItem(rules: object = {}, reserve: bigint | null = null) {
    const key = `${P}-${++n}`;
    const ruleset = await db.auction_rulesets.create({ data: { name: key, proxy_bid_enabled: true, max_bid_policy: 'enabled', ...rules } });
    const auction = await db.auction.create({
      data: { title: 'A', slug: key, status: 'live', ruleset_id: ruleset.id, starts_at: new Date(Date.now() - 864e5), ends_at: new Date(Date.now() + 864e5) },
    });
    const lot = await db.art_lots.create({
      data: { artwork_id: artworkId, sale_mode: 'auction', status: 'active', starting_bid_cents: 1000n, reserve_price_cents: reserve, consignor_id: BigInt(seller) } as any,
    });
    const item = await db.auctionItem.create({ data: { auction_id: auction.id, art_lot_id: lot.id, lot_number: 1, status: 'open', bid_increment_cents: BigInt(STEP) } });
    return { auction: String(auction.id), id: Number(item.id) };
  }
  type Item = Awaited<ReturnType<typeof openItem>>;
  const place = (item: Item, bidderId: number, amountCents: number, automatic: boolean) =>
    payments.placeBid({ auction: item.auction, auctionItemId: item.id, bidderId, amountCents, automatic, payment: { paymentMethodId: 'pm_x' } });
  const bid = (item: Item, bidderId: number, amount: number) => place(item, bidderId, amount, false);
  const upTo = (item: Item, bidderId: number, maximum: number) => place(item, bidderId, maximum, true);
  const bidsOf = (item: Item) => db.bid.findMany({ where: { auction_item_id: item.id }, orderBy: { id: 'asc' } });
  /** The bids in their order: who, how much, and the amount that the card has reserved for it. */
  const history = async (item: Item) => (await bidsOf(item)).map((b) => [
    { [ana]: 'ana', [bob]: 'bob', [eve]: 'eve' }[Number(b.user_id)], Number(b.amount_cents), b.status, reserved.get(b.stripe_payment_intent_id ?? '') ?? null,
  ]);

  it('is off until an admin turns it on', async () => {
    for (const rules of [{ proxy_bid_enabled: false }, { max_bid_policy: 'disabled' }, { tie_policy: 'admin_decides' }]) {
      const item = await openItem(rules);
      await expect(upTo(item, ana, 5000)).rejects.toThrow('no automatic bids');
      expect((await auctions.showAuction(item.auction)).automatic_bidding).toBe('disabled');
      expect((await bid(item, ana, 1000)).status).toBe('accepted');
    }
    const required = await openItem({ max_bid_policy: 'required' });
    await expect(bid(required, ana, 1000)).rejects.toThrow('you give a maximum');
    expect((await auctions.showAuction(required.auction)).automatic_bidding).toBe('required');
    expect((await upTo(required, ana, 5000)).status).toBe('accepted');
    expect(stripe.authorizePayment).toHaveBeenCalledTimes(4);
  });

  it('bids only as much as it takes, and the payment moves along', async () => {
    const item = await openItem();
    expect(await upTo(item, ana, 5000)).toMatchObject({ status: 'accepted', amountCents: 1000n });
    expect(await bid(item, bob, 2000)).toMatchObject({ status: 'outbid', amountCents: 2000n });
    expect(await history(item)).toEqual([['ana', 1000, 'outbid', null], ['bob', 2000, 'outbid', 2000], ['ana', 2100, 'accepted', 5000]]);
    expect((await bidsOf(item)).map((b) => [b.bid_type, b.payment_status])).toEqual([['proxy', null], ['live', 'authorized'], ['proxy', 'authorized']]);
    expect(await db.domain_events.count({ where: { aggregate_type: 'AuctionItem', aggregate_id: BigInt(item.id), event_type: 'bid.placed' } })).toBe(3);

    expect(gateway.emitBidPlaced.mock.calls.map(([e]: any) => [e.bidder_id, e.amount_cents])).toEqual([[ana, 1000], [bob, 2000], [ana, 2100]]);
    expect(gateway.emitBidOutbid.mock.calls).toEqual([[expect.objectContaining({ user_id: bob, previous_bid_cents: 2000, leading_bid_cents: 2100 })]]);
    expect(JSON.stringify([gateway.emitBidPlaced.mock.calls, await auctions.showAuction(item.auction), await auctions.listBidsForItem(item.auction, item.id)],
      (_, v) => (typeof v === 'bigint' ? Number(v) : v))).not.toContain('5000');
    expect(await auctions.myBids(item.auction, ana)).toEqual({ data: [{ auction_item_id: BigInt(item.id), leading: true, amount_cents: 2100n, maximum_cents: 5000n }] });
    expect(await auctions.myBids(item.auction, bob)).toEqual({ data: [{ auction_item_id: BigInt(item.id), leading: false, amount_cents: 2000n, maximum_cents: null }] });
    expect(await auctions.myBids(item.auction, eve)).toEqual({ data: [] });
  });

  it('goes to the maximum when a full step is too much, and gives up above it', async () => {
    const item = await openItem();
    await upTo(item, ana, 2050);
    expect((await bid(item, bob, 2000)).status).toBe('outbid');
    expect((await history(item)).at(-1)).toEqual(['ana', 2050, 'accepted', 2050]);
    expect((await bid(item, bob, 2150)).status).toBe('accepted');
    expect((await history(item)).slice(-2)).toEqual([['ana', 2050, 'outbid', 2050], ['bob', 2150, 'accepted', 2150]]);
    expect(await auctions.myBids(item.auction, ana)).toMatchObject({ data: [{ leading: false, maximum_cents: null }] });
    // She comes back with more. The table allows one row of each status.
    await upTo(item, ana, 3000); await bid(item, bob, 3500); await upTo(item, ana, 4000); await bid(item, bob, 4500);
    expect(await db.max_bids.findMany({ where: { auction_item_id: item.id } })).toMatchObject([{ user_id: BigInt(ana), ceiling_cents: 4000n, status: 'exhausted' }]);
  });

  it('of two maximums the higher one leads, one step above the other', async () => {
    const item = await openItem();
    await upTo(item, ana, 3000);
    expect(await upTo(item, bob, 2000)).toMatchObject({ status: 'outbid', amountCents: 2000n });
    expect(await upTo(item, eve, 9000)).toMatchObject({ status: 'accepted', amountCents: 3100n });
    expect(await history(item)).toEqual([
      ['ana', 1000, 'outbid', null], ['bob', 2000, 'outbid', 2000], ['ana', 2100, 'outbid', null], ['ana', 3000, 'outbid', 3000], ['eve', 3100, 'accepted', 9000],
    ]);
    expect(gateway.emitBidOutbid.mock.calls.at(-1)).toEqual([expect.objectContaining({ user_id: ana, previous_bid_cents: 3000, leading_bid_cents: 3100 })]);
  });

  it('of equal maximums the first one leads, or the last one if the rules say so', async () => {
    const first = await openItem();
    await upTo(first, ana, 3000);
    expect((await upTo(first, bob, 3000)).status).toBe('outbid');
    expect((await history(first)).slice(-2)).toEqual([['bob', 3000, 'outbid', 3000], ['ana', 3000, 'accepted', 3000]]);

    const last = await openItem({ tie_policy: 'last_wins' });
    await upTo(last, ana, 3000);
    expect((await bid(last, bob, 3000)).status).toBe('accepted');
    expect((await history(last)).at(-1)).toEqual(['bob', 3000, 'accepted', 3000]);
  });

  it('the leader raises the maximum without raising the price, and the old payment is released', async () => {
    const item = await openItem();
    const { bidId } = await bid(item, ana, 1500);
    expect(await upTo(item, ana, 3000)).toMatchObject({ bidId, status: 'accepted', amountCents: 1500n });
    expect(await upTo(item, ana, 5000)).toMatchObject({ bidId, status: 'accepted', amountCents: 1500n });
    expect(await history(item)).toEqual([['ana', 1500, 'accepted', 5000]]);
    expect([...reserved.values()]).toEqual([5000]);
    await expect(upTo(item, ana, 5000)).rejects.toThrow('must be above EUR 50.00');
    await expect(bid(item, ana, 2000)).rejects.toThrow('we bid for you up to EUR 50.00');
    expect([...reserved.values()]).toEqual([5000]);
  });

  it('goes to the reserve price at once, when the maximum allows it', async () => {
    const item = await openItem({}, 4000n);
    expect((await upTo(item, ana, 3000)).amountCents).toBe(1000n);
    expect((await upTo(item, ana, 6000)).amountCents).toBe(4000n);
    expect(await history(item)).toEqual([['ana', 1000, 'outbid', null], ['ana', 4000, 'accepted', 6000]]);
    expect([...reserved.values()]).toEqual([6000]);
    expect((await upTo(await openItem({ reserve_enabled: false }, 4000n), ana, 6000)).amountCents).toBe(1000n);
  });

  it('closing keeps the payment of the winner and releases the others', async () => {
    const item = await openItem();
    await upTo(item, ana, 5000); await bid(item, bob, 2000); await upTo(item, eve, 3000);
    expect(await new CloseAuctionItemService(db, stripe as any).execute(BigInt(item.id))).toBe('sold');
    expect((await history(item)).at(-1)).toEqual(['ana', 3100, 'won', 5000]);
    expect([...reserved.values()]).toEqual([5000]);
    expect(await auctions.myBids(item.auction, ana)).toMatchObject({ data: [{ leading: true }] });
  });

  it('of many maximums at the same moment the highest one leads', async () => {
    const item = await openItem();
    const people = [ana, bob, eve];
    const results = await Promise.allSettled([4000, 2500, 7000, 3500, 6000, 5000].map((maximum, i) => upTo(item, people[i % 3], maximum)));
    expect(results[2].status).toBe('fulfilled');
    expect((await bidsOf(item)).filter((b) => b.status === 'accepted')).toMatchObject([{ user_id: BigInt(eve) }]);
    expect((await history(item)).at(-1)![3]).toBe(7000);
  });

  /**
   * Random auctions. The rule they are checked with does not follow the code: the highest limit leads,
   * the earlier one if they are equal, and pays at most one step more than the best limit of the others.
   */
  it('always gives the lot to the highest limit, for the lowest price', async () => {
    let seed = 20261230;
    const random = (max: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor((seed / 2147483648) * max); };
    for (let story = 0; story < 12; story++) {
      reserved.clear();
      const item = await openItem();
      const limits: { user: number; limit: number; automatic: boolean }[] = [];
      for (let step = 0; step < 14; step++) {
        const user = [ana, bob, eve][random(3)]; const automatic = random(2) === 0; const limit = 900 + random(60) * 50;
        const before = await history(item);
        try { await place(item, user, limit, automatic); } catch { expect(await history(item)).toEqual(before); continue; }
        limits.push({ user, limit, automatic });

        const lead = limits.reduce((best, l) => (l.limit > best.limit ? l : best));
        const others = Math.max(0, ...limits.filter((l) => l.user !== lead.user).map((l) => l.limit));
        const own = Math.max(0, ...limits.filter((l) => l.user === lead.user && !l.automatic).map((l) => l.limit));
        const bids = await bidsOf(item);
        const accepted = bids.filter((b) => b.status === 'accepted');
        expect(accepted).toHaveLength(1);
        const price = Number(accepted[0].amount_cents);
        const where = `auction ${story}, step ${step}: ${JSON.stringify(limits)} → ${price}`;
        expect([where, Number(accepted[0].user_id)]).toEqual([where, lead.user]);
        expect([where, price >= others && price <= lead.limit && price <= Math.max(1000, others + STEP, own)]).toEqual([where, true]);

        // Each reserved payment belongs to one bid, and covers it.
        const used = bids.flatMap((b) => b.stripe_payment_intent_id ?? []);
        expect([...used].sort()).toEqual([...reserved.keys()].sort());
        expect(reserved.get(accepted[0].stripe_payment_intent_id!)).toBeGreaterThanOrEqual(price);
        const active = await db.max_bids.findMany({ where: { auction_item_id: item.id, status: 'active' } });
        expect(active.map((m) => m.id)).toEqual(lead.automatic ? [accepted[0].max_bid_id] : []);
      }
      expect(limits.length).toBeGreaterThan(1);
    }
  }, 120_000);
});
