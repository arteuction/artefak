/**
 * An admin creates, fills and runs an auction, on a real MariaDB. Stripe and the live connection are not used.
 *
 * Requires DATABASE_URL pointing to a migrated database named exactly arteuction_test.
 */
import { jest } from '@jest/globals';
import { CloseAuctionItemService } from '../auction/close-auction-item.service';
import { BidConcurrencyService } from '../auction/bid-concurrency.service';
import { ReserveService } from '../reserve/reserve.service';
import { PrismaService } from '../prisma.service';
import { AuctionAdminService } from './auction-admin.service';

const describeWithDb = process.env.DATABASE_URL ? describe : describe.skip;
const P = 'runauction'; // prefix of every row this suite creates
const DAY = 86_400_000;

describeWithDb('Running an auction on MariaDB', () => {
  let db: PrismaService; let auctions: AuctionAdminService; let bids: BidConcurrencyService; let reserves: ReserveService;
  let seller: bigint; let buyer: bigint; let boss: number; let rules: bigint; let n = 0;
  const stripe = { enabled: true, cancelPaymentIntent: jest.fn() as any };

  beforeAll(async () => {
    db = new PrismaService();
    await db.$connect();
    const [{ name }] = await db.$queryRaw<[{ name: string }]>`SELECT DATABASE() AS name`;
    if (name !== 'arteuction_test') throw new Error(`Refusing to write to database "${name}"`);
    await cleanup();
    const closer = new CloseAuctionItemService(db, stripe as any);
    auctions = new AuctionAdminService(db, closer, stripe as any); bids = new BidConcurrencyService(db); reserves = new ReserveService(db, closer, stripe as any);
    const user = async (key: string, role: any) => (await db.user.create({ data: { name: `${P} ${key}`, email: `${P}-${key}@test.invalid`, password: 'x', role } })).id;
    [seller, buyer] = [await user('Seller', 'artist'), await user('Buyer', 'buyer')];
    boss = Number(await user('Boss', 'admin'));
    rules = (await db.auction_rulesets.create({ data: { name: `${P} rules`, default_bid_increment_cents: 500n } })).id;
  }, 60_000);
  afterAll(async () => { await cleanup(); await db.$disconnect(); }, 60_000);

  async function cleanup() {
    const users = `(SELECT id FROM users WHERE email LIKE '${P}-%')`, works = `(SELECT id FROM artworks WHERE slug LIKE '${P}-%')`;
    const lots = `(SELECT id FROM art_lots WHERE artwork_id IN ${works})`, items = `(SELECT id FROM auction_items WHERE art_lot_id IN ${lots})`;
    await db.$transaction(async (tx) => {
      await tx.$executeRawUnsafe('SET FOREIGN_KEY_CHECKS = 0');
      for (const sql of [
        `DELETE FROM activity_log WHERE subject_type = 'App\\\\Models\\\\Auction' AND subject_id IN (SELECT id FROM auctions WHERE title LIKE '${P}%')`,
        `DELETE FROM domain_events WHERE aggregate_type = 'Reserve' AND aggregate_id IN (SELECT id FROM reserves WHERE auction_item_id IN ${items})`,
        `DELETE FROM domain_events WHERE aggregate_type = 'AuctionItem' AND aggregate_id IN ${items}`,
        `DELETE FROM domain_events WHERE aggregate_type = 'ArtLot' AND aggregate_id IN ${lots}`,
        `DELETE FROM reserves WHERE auction_item_id IN ${items}`,
        `DELETE FROM bids WHERE user_id IN ${users}`,
        `DELETE FROM auction_items WHERE art_lot_id IN ${lots}`,
        `DELETE FROM auctions WHERE title LIKE '${P}%'`,
        `DELETE FROM auction_rulesets WHERE name LIKE '${P}%'`,
        `DELETE FROM art_lots WHERE artwork_id IN ${works}`,
        `DELETE FROM artworks WHERE slug LIKE '${P}-%'`,
        `DELETE FROM users WHERE email LIKE '${P}-%'`,
      ]) await tx.$executeRawUnsafe(sql);
      await tx.$executeRawUnsafe('SET FOREIGN_KEY_CHECKS = 1');
    }, { timeout: 30_000 });
  }

  const times = (start = DAY, end = 2 * DAY) => ({ starts_at: new Date(Date.now() + start).toISOString(), ends_at: new Date(Date.now() + end).toISOString() });
  const auction = async (more: object = {}) => Number((await auctions.create({ title: `${P} Winter`, ...times(), ruleset_id: Number(rules), ...more })).data.id);
  async function lot(more: object = {}) {
    const key = `${P}-${++n}`;
    const artwork = await db.artworks.create({ data: { title: `${P} work ${n}`, slug: key, status: 'listed', medium: 'painting', user_id: seller } });
    return Number((await db.art_lots.create({ data: { artwork_id: artwork.id, consignor_id: seller, status: 'active', starting_bid_cents: 1000n, ...more } })).id);
  }
  const add = (id: number, art_lot_id: number, more: object = {}) => auctions.addItem(id, { art_lot_id, ...more }, boss);
  const status = async (id: number) => (await db.auction.findUniqueOrThrow({ where: { id: BigInt(id) } })).status;

  it('creates a draft with an address of its own, and refuses wrong values', async () => {
    const { data } = await auctions.create({ title: ` ${P} Зимен търг `, starts_at: '2027-02-01T18:00:00+02:00', ends_at: '2027-02-02 18:00', description: '' });
    expect(data).toMatchObject({ title: `${P} Зимен търг`, status: 'draft', currency: 'EUR', starts_at: new Date('2027-02-01T16:00:00Z'), ends_at: new Date('2027-02-02T18:00:00Z'), description: null, ruleset_id: null });
    expect(data.slug).toMatch(new RegExp(`^${P}-зимен-търг-[0-9a-f]{8}$`));
    for (const [wrong, message] of [
      [{ title: ' ' }, 'title is required'], [{ starts_at: 'tomorrow' }, 'starts_at must be a date'], [{ ends_at: undefined }, 'ends_at must be a date'],
      [{ ends_at: '2090-01-01' }, 'ends_at must be a date'], [{ ends_at: '2027-02-30T18:00' }, 'ends_at must be a date'], [times(2 * DAY, DAY), 'ends_at must be after starts_at.'], [{ currency: 'USD' }, 'currency must be EUR.'],
      [{ ruleset_id: 999_999_999 }, 'ruleset_id 999999999 does not exist.'], [{ venue_id: 999_999_999 }, 'venue_id 999999999 does not exist.'],
    ] as [object, string][]) await expect(auction(wrong)).rejects.toThrow(message);
  });

  it('takes only lots that can be sold, and each lot in one auction at a time', async () => {
    const [id, other] = [await auction(), await auction({ title: `${P} Spring` })];
    const [first, second] = [await lot(), await lot({ sale_mode: 'hybrid', status: 'catalogued', buy_now_price_cents: 9000n })];
    expect((await add(id, first)).data).toMatchObject({ lot_number: 1, status: 'pending', bid_increment_cents: null });
    expect((await add(id, second, { lot_number: 7, bid_increment_cents: 250 })).data).toMatchObject({ lot_number: 7, bid_increment_cents: 250n });
    expect((await add(id, await lot())).data).toMatchObject({ lot_number: 8 });

    await expect(add(id, first)).rejects.toThrow('This lot is already in the auction.');
    await expect(add(other, first)).rejects.toThrow(`This lot is already in the auction "${P} Winter".`);
    const free = await lot();
    await expect(add(id, free, { lot_number: 7 })).rejects.toThrow('The number 7 is taken.');
    await expect(add(id, free, { bid_increment_cents: 99 })).rejects.toThrow('bid_increment_cents must be a whole number from 100');
    for (const state of ['draft', 'approved', 'sold', 'archived'])
      await expect(add(id, await lot({ status: state }))).rejects.toThrow(`A lot with status '${state}' cannot be sold in an auction.`);
    await expect(add(id, await lot({ sale_mode: 'sell_now' }))).rejects.toThrow('This lot is not for an auction (sell_now).');
    await expect(add(id, await lot({ split_profile_key: 'other_profile' }))).rejects.toThrow("Unknown split profile 'other_profile'");
    await expect(add(id, await lot({ currency: 'USD' }))).rejects.toThrow('The prices of this lot are in USD, the auction is in EUR.');
    await expect(add(id, 999_999_999)).rejects.toThrow('The lot 999999999 does not exist.');

    const seen = async (query: object) => (await auctions.availableLots(other, { q: P, ...query } as any)).data.map((row) => Number(row.id));
    expect(await seen({ per_page: 100 })).toEqual([free]);
    expect(await seen({ q: `${P} seller` })).toEqual([free]);

    // Two admins take the same lot at the same moment.
    const both = await Promise.allSettled([add(id, free), add(other, free)]);
    expect(both.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected']);
  });

  it('runs from the draft to the winner, and cannot be changed after the start', async () => {
    const id = await auction();
    await expect(auctions.publish(id)).rejects.toThrow('at least one pending item');
    const [lotId, spare] = [await lot(), await lot()];
    const item = (await add(id, lotId)).data.id; const extra = (await add(id, spare)).data.id;
    await expect(auctions.update(id, { currency: 'USD' })).rejects.toThrow('currency must be EUR.');
    await expect(auctions.open(id)).rejects.toThrow('Auction must be in [published] to open. Current status: [draft].');
    for (const wrong of [{ currency: 'USD' }, { split_profile_key: 'other_profile' }]) { // joined before the rule
      await db.art_lots.update({ where: { id: BigInt(lotId) }, data: wrong });
      await expect(auctions.publish(id)).rejects.toThrow('could not be settled, remove them first: 1 (');
      await db.art_lots.update({ where: { id: BigInt(lotId) }, data: { currency: 'EUR', split_profile_key: 'social_pilot_45_45_10' } });
    }
    await auctions.publish(id);
    await auctions.removeItem(id, Number(extra));
    await expect(auctions.removeItem(id, Number(item))).rejects.toThrow('A published auction needs at least one lot.');
    await expect(auctions.removeItem(id, Number(extra))).rejects.toThrow('not found in auction');
    expect((await auctions.update(id, { status: 'draft', title: `${P} Late winter` })).data).toMatchObject({ status: 'draft', title: `${P} Late winter`, ruleset_id: rules });
    await auctions.publish(id);
    await expect(bids.placeBid({ auctionItemId: Number(item), bidderId: Number(buyer), amountCents: 1000n } as any)).rejects.toThrow('The auction is not live');

    expect((await auctions.open(id)).data.status).toBe('live');
    for (const late of [() => auctions.update(id, { title: 'x' }), () => add(id, spare), () => auctions.removeItem(id, Number(item)), () => auctions.open(id)])
      await expect(late()).rejects.toThrow('Current status: [live]');
    await bids.placeBid({ auctionItemId: Number(item), bidderId: Number(buyer), amountCents: 1500n } as any);
    expect((await auctions.show(id)).data).toMatchObject({
      title: `${P} Late winter`, status: 'live', ruleset: { id: rules, reserve_enabled: true },
      items: [{ id: item, lot_number: 1, status: 'open', highest_bid_cents: 1500n, bids: 1, lot: { id: BigInt(lotId), starting_bid_cents: 1000n }, artwork: { artist: { id: seller } } }],
    });

    expect((await auctions.close(id)).data.status).toBe('closed');
    expect(await db.auctionItem.findUniqueOrThrow({ where: { id: item } })).toMatchObject({ status: 'sold', winner_user_id: buyer });
    await expect(auctions.close(id)).rejects.toThrow('Current status: [closed]');
    const log = await db.activity_log.findMany({ where: { subject_type: 'App\\Models\\Auction', subject_id: BigInt(id) }, orderBy: { id: 'asc' } });
    expect(log.map(({ attribute_changes }) => JSON.parse(attribute_changes!).attributes.status).filter(Boolean)).toEqual(['draft', 'published', 'draft', 'published', 'live', 'closed']);
  });

  it('does not start with a lot that was sold meanwhile, nor after its end', async () => {
    const id = await auction(); const lotId = await lot(); await add(id, lotId); await auctions.publish(id);
    await db.art_lots.update({ where: { id: BigInt(lotId) }, data: { status: 'sold' } });
    await expect(auctions.open(id)).rejects.toThrow('These lots can no longer be sold, remove them first: 1 (sold).');
    await db.art_lots.update({ where: { id: BigInt(lotId) }, data: { status: 'active' } });
    await db.auction.update({ where: { id: BigInt(id) }, data: { starts_at: new Date(Date.now() - 2 * DAY), ends_at: new Date(Date.now() - DAY) } });
    await expect(auctions.open(id)).rejects.toThrow('The end of this auction has passed already.');
    expect(await status(id)).toBe('published');
  });

  it('starts only under rules that count the reserve prices of its lots', async () => {
    const id = await auction({ ruleset_id: null });
    for (const reserve_price_cents of [null, 5000n, 0n]) await add(id, await lot({ reserve_price_cents }));
    await expect(auctions.publish(id)).rejects.toThrow('These lots have a reserve price, but the rules of this auction ignore it: 2.');
    await expect(auctions.update(id, { status: 'published' })).rejects.toThrow('ignore it: 2.');
    expect((await auctions.update(id, { status: 'published', ruleset_id: Number(rules) })).data.status).toBe('published');
    await expect(auctions.update(id, { ruleset_id: null })).rejects.toThrow('ignore it: 2.');
    await db.auction_rulesets.update({ where: { id: rules }, data: { reserve_enabled: false } });
    await expect(auctions.open(id)).rejects.toThrow('ignore it: 2.');
    await db.auction_rulesets.update({ where: { id: rules }, data: { reserve_enabled: true } });
    expect((await auctions.open(id)).data.status).toBe('live');
  });

  it('a lot whose highest bid waits for the seller moves on only when that bid is declined', async () => {
    const [id, next] = [await auction(), await auction({ title: `${P} Spring` })];
    const lotId = await lot({ reserve_price_cents: 50_000n });
    const item = (await add(id, lotId)).data.id;
    await auctions.publish(id); await auctions.open(id);
    await bids.placeBid({ auctionItemId: Number(item), bidderId: Number(buyer), amountCents: 2000n } as any);
    await auctions.close(id);
    const reserve = await db.reserves.findUniqueOrThrow({ where: { auction_item_id: item } });
    expect(reserve.status).toBe('not_reached');

    expect((await auctions.availableLots(next, { q: `${P} work ${n}` } as any)).data).toEqual([expect.objectContaining({ id: BigInt(lotId), undecided: { auction: { id: BigInt(id), title: `${P} Winter` }, highest_bid_cents: 2000n } })]);
    await expect(add(next, lotId)).rejects.toThrow(`The highest bid for this lot in "${P} Winter" is still waiting for the seller.`);
    await db.bid.updateMany({ where: { auction_item_id: item }, data: { stripe_payment_intent_id: `pi_${P}`, payment_status: 'authorized' } });
    stripe.cancelPaymentIntent.mockClear();
    await add(next, lotId, { decline_bid: true });
    expect(stripe.cancelPaymentIntent.mock.calls).toEqual([[`pi_${P}`]]);
    expect(await db.bid.findFirstOrThrow({ where: { auction_item_id: item } })).toMatchObject({ status: 'outbid' });
    expect(await db.reserves.findUniqueOrThrow({ where: { id: reserve.id } })).toMatchObject({ status: 'declined', decided_by: BigInt(boss) });
    await expect(reserves.waive(Number(reserve.id), { id: boss, role: 'admin' } as any)).rejects.toThrow('already resolved');
  });
});
