/**
 * Lot closing, bidding broadcasts, transfers and their refunds on a real MariaDB.
 * Only the Stripe API and the websocket gateway are faked.
 *
 * Requires DATABASE_URL pointing to a migrated database named exactly arteuction_test.
 */
import { jest } from '@jest/globals';
import { AdminService } from '../admin/admin.service';
import { AuctionAdminService } from '../admin/auction-admin.service';
import { OpsService } from '../admin/ops.service';
import { AuctionModule } from '../auction/auction.module';
import { BidConcurrencyService } from '../auction/bid-concurrency.service';
import { CloseAuctionItemService } from '../auction/close-auction-item.service';
import { PrismaModule } from '../prisma.module';
import { PrismaService } from '../prisma.service';
import { StripeModule } from '../stripe/stripe.module';
import { BidGateway } from '../realtime/bid.gateway';
import { CreateSettlement } from '../settlement/create-settlement';
import { Money } from '../settlement/money';
import { RefundService } from '../settlement/refund.service';
import { saleRecipients } from '../settlement/sale-recipients';
import { SettlementCalculator } from '../settlement/settlement-calculator';
import { SplitProfile } from '../settlement/split-profile';
import { ReserveService } from '../reserve/reserve.service';
import { openProblems } from './operational-alerts.service';
import { SchedulerService } from './scheduler.service';
import { Test } from '@nestjs/testing';

const describeWithDb = process.env.DATABASE_URL ? describe : describe.skip;
const P = 'lotdb'; // prefix of every row this suite creates
const fn = () => jest.fn() as any;

describeWithDb('Lots and transfers on MariaDB', () => {
  let db: PrismaService;
  let bids: BidConcurrencyService;
  let closer: CloseAuctionItemService;
  let scheduler: SchedulerService;
  let admin: AdminService;
  let refunds: RefundService;
  let reserves: ReserveService;
  let alice: bigint; let bob: bigint; let artworkId: bigint;
  let n = 0;
  const gateway = { emitBidPlaced: fn(), emitBidOutbid: fn(), emitLotClosed: fn() };
  const stripe = {
    enabled: true, cancelPaymentIntent: fn(), createTransfer: fn(), retrieveTransfer: fn(),
    findTransferByGroup: fn(), createTransferReversal: fn(), listReversals: fn(),
  };

  beforeAll(async () => {
    db = new PrismaService();
    await db.$connect();
    const [{ name }] = await db.$queryRaw<[{ name: string }]>`SELECT DATABASE() AS name`;
    if (name !== 'arteuction_test') throw new Error(`Refusing to write to database "${name}"`);
    await cleanup();

    bids      = new BidConcurrencyService(db, gateway as any);
    closer    = new CloseAuctionItemService(db, stripe as any, gateway as any);
    scheduler = new SchedulerService(db, stripe as any, closer, { alert: fn() } as any);
    admin     = new AdminService(db);
    refunds   = new RefundService(db);
    reserves  = new ReserveService(db, closer, stripe as any);

    const user = async (key: string) => (await db.user.create({
      data: { name: `Lot ${key}`, email: `${P}_${key}@test.invalid`, password: 'x' } as any,
    })).id;
    alice = await user('alice'); bob = await user('bob');
    artworkId = (await db.artworks.create({
      data: { user_id: alice, title: 'Lot artwork', slug: `${P}-artwork`, medium: 'painting', status: 'in_auction' } as any,
    })).id;
  }, 60_000);

  beforeEach(() => {
    jest.resetAllMocks();
    stripe.findTransferByGroup.mockResolvedValue(null);
    stripe.listReversals.mockResolvedValue([]);
  });
  afterAll(async () => { await cleanup(); await db.$disconnect(); }, 60_000);

  async function cleanup() {
    await db.$transaction(async (tx) => {
      await tx.$executeRawUnsafe('SET FOREIGN_KEY_CHECKS = 0');
      const settlements = `SELECT id FROM settlements WHERE stripe_payment_intent_id LIKE 'pi_${P}%'`;
      const lines = `SELECT id FROM settlement_lines WHERE settlement_id IN (${settlements})`;
      const items = `SELECT i.id FROM auction_items i JOIN auctions a ON a.id = i.auction_id WHERE a.slug LIKE '${P}-%'`;
      const lots  = `SELECT l.id FROM art_lots l JOIN artworks a ON a.id = l.artwork_id WHERE a.slug = '${P}-artwork'`;
      for (const sql of [
        `DELETE o FROM transfer_reversal_orders o JOIN refund_lines rl ON rl.id = o.refund_line_id WHERE rl.settlement_line_id IN (${lines})`,
        `DELETE FROM refund_lines WHERE settlement_line_id IN (${lines})`,
        `DELETE FROM refunds WHERE settlement_id IN (${settlements})`,
        `DELETE FROM transfer_outbox WHERE settlement_line_id IN (${lines})`,
        `DELETE FROM ledger_entries WHERE settlement_id IN (${settlements})`,
        `DELETE FROM settlement_lines WHERE settlement_id IN (${settlements})`,
        `DELETE FROM settlements WHERE stripe_payment_intent_id LIKE 'pi_${P}%'`,
        `DELETE FROM domain_events WHERE aggregate_type = 'AuctionItem' AND aggregate_id IN (${items})`,
        `DELETE FROM domain_events WHERE aggregate_type = 'ArtLot' AND aggregate_id IN (${lots})`,
        `DELETE FROM domain_events WHERE aggregate_type = 'Reserve' AND aggregate_id IN (SELECT id FROM reserves WHERE auction_item_id IN (${items}))`,
        `DELETE FROM reserves WHERE auction_item_id IN (${items})`,
        `DELETE FROM bids WHERE auction_item_id IN (${items})`,
        `DELETE i FROM auction_items i JOIN auctions a ON a.id = i.auction_id WHERE a.slug LIKE '${P}-%'`,
        `DELETE FROM auctions WHERE slug LIKE '${P}-%'`,
        `DELETE FROM auction_rulesets WHERE name LIKE '${P}-%'`,
        `DELETE l FROM art_lots l JOIN artworks a ON a.id = l.artwork_id WHERE a.slug = '${P}-artwork'`,
        `DELETE FROM artworks WHERE slug = '${P}-artwork'`,
        `DELETE FROM users WHERE email LIKE '${P}_%'`,
      ]) await tx.$executeRawUnsafe(sql);
      await tx.$executeRawUnsafe('SET FOREIGN_KEY_CHECKS = 1');
    }, { timeout: 30_000 });
  }

  // ── lots ───────────────────────────────────────────────────────────────────

  async function openLot(opts: { reserve?: bigint; ended?: boolean; reserveEnabled?: boolean } = {}) {
    const k = ++n;
    const ruleset = await db.auction_rulesets.create({ data: { name: `${P}-${k}`, reserve_enabled: opts.reserveEnabled ?? true } });
    const auction = await db.auction.create({
      data: { title: 'Lot auction', slug: `${P}-auction-${k}`, ruleset_id: ruleset.id, status: 'live', starts_at: new Date(Date.now() - 864e5),
              ends_at: new Date(Date.now() + (opts.ended ? -6e4 : 864e5)) },
    });
    const lot = await db.art_lots.create({
      data: { artwork_id: artworkId, sale_mode: 'auction', status: 'active', starting_bid_cents: 1000n, reserve_price_cents: opts.reserve ?? null } as any,
    });
    const item = await db.auctionItem.create({
      data: { auction_id: auction.id, art_lot_id: lot.id, lot_number: 1, status: 'open', bid_increment_cents: 100n },
    });
    return { auction, lot, item };
  }
  const bid = (itemId: bigint, user: bigint, cents: number) =>
    bids.placeBid({ auctionItemId: Number(itemId), bidderId: Number(user), amountCents: BigInt(cents) });
  const itemRow = (id: bigint) => db.auctionItem.findUniqueOrThrow({ where: { id } });

  it('bids are broadcast, and only the previous leader hears that they were outbid', async () => {
    const { item } = await openLot();
    await bid(item.id, alice, 1000);
    expect(gateway.emitBidOutbid).not.toHaveBeenCalled();
    await bid(item.id, bob, 2000);
    expect(gateway.emitBidPlaced).toHaveBeenCalledTimes(2);
    expect(gateway.emitBidOutbid.mock.calls).toEqual([[{
      user_id: Number(alice), lotId: Number(item.id), previous_bid_cents: 1000, leading_bid_cents: 2000, currency: 'EUR',
    }]]);
    await expect(bid(item.id, alice, 2001)).rejects.toThrow('below the minimum');
    expect(gateway.emitBidPlaced).toHaveBeenCalledTimes(2);
  });

  it('a sold lot: winner, payment deadline, events, art lot, and released outbid authorizations', async () => {
    const { item, lot, auction } = await openLot({ reserve: 2000n });
    await bid(item.id, alice, 1000);
    await bid(item.id, bob, 2000); // exactly the reserve
    await db.bid.updateMany({ where: { auction_item_id: item.id, user_id: alice }, data: { stripe_payment_intent_id: `pi_${P}_out` } });

    expect(await closer.execute(item.id)).toBe('sold');

    const row = await itemRow(item.id);
    const win = await db.bid.findFirstOrThrow({ where: { auction_item_id: item.id, status: 'won' } });
    expect(row).toMatchObject({ status: 'sold', winning_bid_id: win.id, winner_user_id: bob, fulfillment_status: 'awaiting_payment' });
    expect(Math.abs(row.payment_deadline!.getTime() - Date.now() - 48 * 36e5)).toBeLessThan(60_000);
    expect((await db.art_lots.findUniqueOrThrow({ where: { id: lot.id } })).status).toBe('sold');
    const events = await db.domain_events.findMany({
      where: { idempotency_key: { in: [`auction_item.sold:${item.id}`, `art_lot.sold.auction:${lot.id}:${item.id}`] } }, orderBy: { id: 'asc' },
    });
    expect(events.map((e) => [e.event_type, JSON.parse(e.payload)])).toEqual([
      ['auction_item.sold', { auction_id: Number(auction.id), winning_bid_id: Number(win.id), winning_bid_cents: 2000, winner_id: Number(bob), art_lot_id: Number(lot.id) }],
      ['art_lot.sold', { sold_price_cents: 2000, buyer_id: Number(bob) }],
    ]);
    expect(gateway.emitLotClosed).toHaveBeenCalledWith({ lotId: Number(item.id), winner_user_id: Number(bob), winning_bid_cents: 2000, currency: 'EUR' });
    expect(stripe.cancelPaymentIntent.mock.calls).toEqual([[`pi_${P}_out`]]);

    expect(await closer.execute(item.id)).toBeNull(); // already closed
    expect(gateway.emitLotClosed).toHaveBeenCalledTimes(1);
  });

  it('below the reserve the lot waits for the seller and nobody wins', async () => {
    const { item, lot } = await openLot({ reserve: 2001n });
    await bid(item.id, bob, 2000);
    expect(await closer.execute(item.id)).toBe('reserve_not_met');
    expect(await itemRow(item.id)).toMatchObject({ status: 'reserve_not_met', winning_bid_id: null, winner_user_id: null });
    expect(await db.reserves.findFirst({ where: { auction_item_id: item.id } }))
      .toMatchObject({ status: 'not_reached', reserve_price_cents: 2001n, highest_bid_cents: 2000n });
    expect((await db.art_lots.findUniqueOrThrow({ where: { id: lot.id } })).status).toBe('active');
  });

  async function belowReserve() {
    const lot = await openLot({ reserve: 3000n });
    await db.art_lots.update({ where: { id: lot.lot.id }, data: { consignor_id: alice } });
    await bid(lot.item.id, bob, 2000);
    await closer.execute(lot.item.id);
    const reserve = await db.reserves.findFirstOrThrow({ where: { auction_item_id: lot.item.id } });
    return { ...lot, reserveId: Number(reserve.id) };
  }
  const seller = () => ({ id: Number(alice), role: 'artist', email: '', emailVerifiedAt: null }) as any;

  it('waiving the reserve sells the lot to the highest bidder, once', async () => {
    const { item, lot, reserveId } = await belowReserve();
    const results = await Promise.allSettled([reserves.waive(reserveId, seller(), 'ok'), reserves.waive(reserveId, seller())]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(await db.reserves.findUnique({ where: { id: reserveId } })).toMatchObject({ status: 'waived', decided_by: alice });
    expect(await itemRow(item.id)).toMatchObject({ status: 'sold', winner_user_id: bob, fulfillment_status: 'awaiting_payment' });
    expect((await db.art_lots.findUniqueOrThrow({ where: { id: lot.id } })).status).toBe('sold');
    expect(await db.domain_events.count({ where: { idempotency_key: `reserve.waived:${reserveId}` } })).toBe(1);
  });

  it('the seller keeps the work: the bid ends once, and its reserved money is free', async () => {
    const { item, lot, reserveId } = await belowReserve();
    await db.bid.updateMany({ where: { auction_item_id: item.id }, data: { stripe_payment_intent_id: `pi_${P}_kept`, payment_status: 'authorized' } });
    await expect(reserves.decline(reserveId, { ...seller(), id: Number(bob) })).rejects.toMatchObject({ status: 403 });
    await reserves.decline(reserveId, seller());
    expect(await db.reserves.findUnique({ where: { id: reserveId } })).toMatchObject({ status: 'declined', decided_by: alice });
    expect(stripe.cancelPaymentIntent.mock.calls).toEqual([[`pi_${P}_kept`]]);
    expect(await itemRow(item.id)).toMatchObject({ status: 'reserve_not_met', winner_user_id: null });
    expect((await db.art_lots.findUniqueOrThrow({ where: { id: lot.id } })).status).toBe('active');
    expect(await db.bid.count({ where: { auction_item_id: item.id, status: 'accepted' } })).toBe(0);

    // Two decisions at the same moment: one counts.
    const next = (await belowReserve()).reserveId;
    const results = await Promise.allSettled([reserves.decline(next, seller()), reserves.waive(next, seller()), reserves.decline(next, seller())]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  });

  it('a counter-offer can be taken back too', async () => {
    const { reserveId } = await belowReserve();
    await reserves.counterOffer(reserveId, seller(), { counter_offer_cents: 2500 });
    expect(await reserves.decline(reserveId, seller())).toMatchObject({ status: 'declined', decided_by: alice });
    await expect(reserves.decline(reserveId, seller())).rejects.toThrow('already resolved');
    expect(await db.domain_events.count({ where: { idempotency_key: `reserve.declined:${reserveId}` } })).toBe(1);
  });

  it('nobody bids on their own lot', async () => {
    const { item, lot } = await openLot();
    await db.art_lots.update({ where: { id: lot.id }, data: { consignor_id: alice } });
    await expect(bid(item.id, alice, 5000)).rejects.toThrow('You cannot bid on your own lot.');
    await bid(item.id, bob, 1000);
    expect(await db.bid.count({ where: { auction_item_id: item.id } })).toBe(1);
  });

  it('a counter-offer must be between the highest bid and the reserve, and is final', async () => {
    const { item, reserveId } = await belowReserve();
    for (const cents of [2000, 3000])
      await expect(reserves.counterOffer(reserveId, seller(), { counter_offer_cents: cents })).rejects.toMatchObject({ status: 422 });
    await reserves.counterOffer(reserveId, seller(), { counter_offer_cents: 2500, expires_in_hours: 24 });
    const row = await db.reserves.findUniqueOrThrow({ where: { id: reserveId } });
    expect(row).toMatchObject({ status: 'counter_offered', counter_offer_cents: 2500n });
    expect(Math.abs(row.counter_offer_expires_at!.getTime() - Date.now() - 24 * 36e5)).toBeLessThan(60_000);
    await expect(reserves.waive(reserveId, seller())).rejects.toMatchObject({ status: 422 });
    expect((await itemRow(item.id)).status).toBe('reserve_not_met');
  });

  it('the reserve is ignored when the ruleset disables it', async () => {
    const { item } = await openLot({ reserve: 9999n, reserveEnabled: false });
    await bid(item.id, bob, 2000);
    expect(await closer.execute(item.id)).toBe('sold');
  });

  it('the cron closes ended lots only; without bids they pass', async () => {
    const ended = await openLot({ ended: true });
    const running = await openLot();
    await scheduler.closeExpiredLots();
    expect((await itemRow(ended.item.id)).status).toBe('passed');
    expect((await itemRow(running.item.id)).status).toBe('open');
  });

  it('a bid racing with the close either wins or is rejected', async () => {
    const { item } = await openLot();
    await bid(item.id, alice, 1000);
    const [placed] = await Promise.allSettled([bid(item.id, bob, 2000), closer.execute(item.id)]);
    const accepted = await db.bid.count({ where: { auction_item_id: item.id, status: 'accepted' } });
    expect(accepted).toBe(0); // no bid is left hanging on a closed lot
    expect((await itemRow(item.id)).winner_user_id).toBe(placed.status === 'fulfilled' ? bob : alice);
  });

  it('two workers closing one lot sell it once', async () => {
    const { item } = await openLot();
    await bid(item.id, alice, 1000);
    const results = await Promise.all([closer.execute(item.id), closer.execute(item.id)]);
    expect(results.filter(Boolean)).toEqual(['sold']);
  });

  it('an expired authorization is released and marked, but never after the money was taken', async () => {
    const { item } = await openLot();
    await bid(item.id, alice, 1000);
    const set = (data: object) => db.bid.updateMany({ where: { auction_item_id: item.id }, data });
    const status = async () => (await db.bid.findFirstOrThrow({ where: { auction_item_id: item.id } })).payment_status;
    await set({ stripe_payment_intent_id: `pi_${P}_exp`, payment_status: 'authorized', authorization_expires_at: new Date(Date.now() - 60_000) });

    stripe.cancelPaymentIntent.mockRejectedValueOnce(new Error('This payment has succeeded'));
    await scheduler.expireBidAuthorizations();
    expect(await status()).toBe('authorized');

    // The settlement takes the money while this job waits for Stripe.
    stripe.cancelPaymentIntent.mockImplementationOnce(async () => { await set({ payment_status: 'captured' }); });
    await scheduler.expireBidAuthorizations();
    expect(await status()).toBe('captured');

    await set({ payment_status: 'authorized' });
    await scheduler.expireBidAuthorizations();
    expect(stripe.cancelPaymentIntent).toHaveBeenLastCalledWith(`pi_${P}_exp`);
    expect(await status()).toBe('authorization_expired');
  });

  it('admin: publish, open and close an auction', async () => {
    const { auction, item } = await openLot();
    await db.auction.update({ where: { id: auction.id }, data: { status: 'draft' } });
    await db.auctionItem.update({ where: { id: item.id }, data: { status: 'pending' } });
    const id = Number(auction.id);
    const auctions = new AuctionAdminService(db, closer, stripe as any);
    await auctions.publish(id);
    await auctions.open(id);
    await bid(item.id, bob, 1500);
    expect((await auctions.close(id)).data).toMatchObject({ status: 'closed' });
    expect(await itemRow(item.id)).toMatchObject({ status: 'sold', winner_user_id: bob });
  });

  // ── transfers ──────────────────────────────────────────────────────────────

  async function settledSale() {
    const pi = `pi_${P}_${++n}`;
    const result = new SettlementCalculator().calculate(Money.fromCents(10000), SplitProfile.fromKey('social_pilot_45_45_10'));
    const recipients = saleRecipients(result, { id: alice, name: 'Alice' });
    recipients[0].stripeAccountId = 'acct_alice';
    const settlementId = BigInt(await new CreateSettlement(db).execute(result, pi, 'evt', recipients));
    const line = await db.settlement_lines.findFirstOrThrow({ where: { settlement_id: settlementId, recipient_type: 'artist' } });
    const outbox = await db.transfer_outbox.findFirstOrThrow({ where: { settlement_line_id: line.id } });
    return {
      pi, line, outbox,
      lineNow:   () => db.settlement_lines.findUniqueOrThrow({ where: { id: line.id } }),
      outboxNow: () => db.transfer_outbox.findUniqueOrThrow({ where: { id: outbox.id } }),
      due:       () => db.transfer_outbox.update({ where: { id: outbox.id }, data: { next_attempt_at: new Date(Date.now() - 1000) } }),
      refund:    (amountCents = 10000, part = '') => refunds.process({ stripeRefundId: `re_${pi}${part}`, paymentIntentId: pi, amountCents }),
    };
  }

  it('nobody gets their share while the buyer disputes the payment at the bank', async () => {
    const sale = await settledSale();
    const { id } = await db.payment_disputes.create({ data: { stripe_dispute_id: `du_${sale.pi}`, stripe_payment_intent_id: sale.pi, amount_cents: 10000n, currency: 'EUR', status: 'needs_response', last_event_at: new Date() } });
    try {
      await expect(admin.disburseSettlementLine(Number(sale.line.id))).rejects.toThrow('disputes this payment');
      await sale.due();
      await scheduler.dispatchTransferOutbox();
      expect(stripe.createTransfer).not.toHaveBeenCalled();
      const waiting = await sale.outboxNow();
      expect(waiting).toMatchObject({ status: 'pending', attempt: 0 });
      expect(waiting.next_attempt_at!.getTime()).toBeGreaterThan(Date.now() + 50 * 60_000);
      expect(await sale.lineNow()).toMatchObject({ status: 'pending' });
      expect((await openProblems(db)).find(({ alert_type }) => alert_type === 'payment_disputed')!.count).toBeGreaterThan(0);
      expect((await admin.getSettlement(Number(sale.line.settlement_id))).payment_disputes).toMatchObject([{ status: 'needs_response', amount_cents: 10000n }]);

      await db.payment_disputes.update({ where: { id }, data: { status: 'won' } });
      await admin.disburseSettlementLine(Number(sale.line.id));
      await sale.due();
      stripe.createTransfer.mockResolvedValue({ transfer_id: `tr_${sale.pi}` });
      await scheduler.dispatchTransferOutbox();
      expect(await sale.lineNow()).toMatchObject({ status: 'transferred' });
    } finally { await db.payment_disputes.delete({ where: { id } }); }
  });

  it('a transfer that reached Stripe before the dispute is recorded, and one that did not is not sent', async () => {
    const dispute = (pi: string) => db.payment_disputes.create({ data: { stripe_dispute_id: `du_${pi}`, stripe_payment_intent_id: pi, amount_cents: 10000n, currency: 'EUR', status: 'lost', last_event_at: new Date() } });
    const [sent, unsent, late] = [await settledSale(), await settledSale(), await settledSale()];
    const made: bigint[] = [];
    try {
      for (const sale of [sent, unsent]) {
        await db.transfer_outbox.update({ where: { id: sale.outbox.id }, data: { attempt: 1, external_ref: `to-${sale.outbox.id}-1` } });
        made.push((await dispute(sale.pi)).id);
        await sale.due();
      }
      stripe.findTransferByGroup.mockImplementation(async ({ externalRef }: any) => (externalRef === `to-${sent.outbox.id}-1` ? { transfer_id: `tr_${sent.pi}` } : null));
      await scheduler.dispatchTransferOutbox();
      expect(await sent.lineNow()).toMatchObject({ status: 'transferred', stripe_transfer_id: `tr_${sent.pi}` });
      expect(await unsent.lineNow()).toMatchObject({ status: 'pending' });
      expect(await unsent.outboxNow()).toMatchObject({ status: 'pending', attempt: 1, external_ref: `to-${unsent.outbox.id}-1` });
      expect((await unsent.outboxNow()).next_attempt_at!.getTime()).toBeGreaterThan(Date.now() + 50 * 60_000);

      // The dispute comes while we ask Stripe.
      await late.due();
      stripe.findTransferByGroup.mockImplementation(async () => { made.push((await dispute(late.pi)).id); return null; });
      await scheduler.dispatchTransferOutbox();
      expect(await late.outboxNow()).toMatchObject({ status: 'pending', attempt: 0 });
      expect(stripe.createTransfer).not.toHaveBeenCalled();
    } finally {
      stripe.findTransferByGroup.mockReset();
      stripe.findTransferByGroup.mockResolvedValue(null);
      await db.payment_disputes.deleteMany({ where: { id: { in: made } } });
    }
  });

  it('no transfer is sent until an admin releases it; then it is sent once with the row key', async () => {
    const sale = await settledSale();
    await scheduler.dispatchTransferOutbox();
    expect(stripe.createTransfer).not.toHaveBeenCalled();

    await admin.disburseSettlementLine(Number(sale.line.id));
    await admin.disburseSettlementLine(Number(sale.line.id)); // double click
    await sale.due();
    stripe.createTransfer.mockResolvedValue({ transfer_id: `tr_${sale.pi}` });
    await Promise.all([scheduler.dispatchTransferOutbox(), scheduler.dispatchTransferOutbox()]);

    expect(stripe.createTransfer).toHaveBeenCalledTimes(1);
    expect(stripe.createTransfer).toHaveBeenCalledWith(expect.objectContaining({
      amount_cents: 4500, currency: 'EUR', destination: 'acct_alice', idempotency_key: `${sale.pi}_${sale.line.id}`,
    }));
    expect(await sale.lineNow()).toMatchObject({ status: 'transferred', stripe_transfer_id: `tr_${sale.pi}` });
    await expect(admin.disburseSettlementLine(Number(sale.line.id))).rejects.toThrow('Cannot disburse');
  });

  it('a rejected transfer stops after 5 attempts', async () => {
    const sale = await settledSale();
    stripe.createTransfer.mockRejectedValue(new Error('account closed'));
    for (let attempt = 1; attempt <= 6; attempt++) {
      if (attempt <= 5) await sale.due();
      await scheduler.dispatchTransferOutbox();
      if (attempt === 1) {
        const row = await sale.outboxNow();
        expect(row.status).toBe('pending');
        expect(Math.abs(row.next_attempt_at!.getTime() - Date.now() - 120_000)).toBeLessThan(10_000);
      }
    }
    expect(stripe.createTransfer).toHaveBeenCalledTimes(5);
    expect(await sale.outboxNow()).toMatchObject({ status: 'failed', attempt: 5, next_attempt_at: null, last_error: 'account closed' });
    expect((await sale.lineNow()).status).toBe('pending');
  });

  it('a refund during a successful transfer creates the reversal order, which is then executed', async () => {
    const sale = await settledSale();
    await sale.due();
    stripe.createTransfer.mockImplementation(async () => { await sale.refund(); return { transfer_id: `tr_${sale.pi}` }; });
    await scheduler.dispatchTransferOutbox();

    const order = await db.transfer_reversal_orders.findFirstOrThrow({ where: { stripe_transfer_id: `tr_${sale.pi}` } });
    expect(order).toMatchObject({ amount_cents: 4500, status: 'pending', idempotency_key: `rev_re_${sale.pi}_line_${sale.line.id}` });

    stripe.createTransferReversal.mockResolvedValue({ reversal_id: 'trr_1' });
    await scheduler.dispatchTransferReversals();
    expect((await sale.lineNow()).status).toBe('reversed');
  });

  it('a refund during the last attempt, whose answer is lost: the worker looks for the transfer again', async () => {
    const sale = await settledSale();
    await db.transfer_outbox.update({ where: { id: sale.outbox.id }, data: { attempt: 4, external_ref: 'to-last' } });
    await sale.due();
    stripe.createTransfer.mockImplementationOnce(async () => { await sale.refund(); throw new Error('connection lost'); });
    await scheduler.dispatchTransferOutbox();
    const row = await sale.outboxNow();
    expect(row).toMatchObject({ status: 'pending', attempt: 0, external_ref: 'to-last', stripe_idempotency_key: sale.outbox.stripe_idempotency_key });
    expect(row.next_attempt_at!.getTime()).toBeGreaterThan(Date.now() + 4 * 60_000); // it may still be on its way

    await sale.due();
    stripe.findTransferByGroup.mockResolvedValueOnce({ transfer_id: `tr_${sale.pi}`, amount: 4500 });
    await scheduler.dispatchTransferOutbox();
    expect(await db.transfer_reversal_orders.count({ where: { stripe_transfer_id: `tr_${sale.pi}`, status: 'pending' } })).toBe(1);

    // If that does not help either, it gives up as usual.
    const other = await settledSale();
    await db.transfer_outbox.update({ where: { id: other.outbox.id }, data: { attempt: 4, external_ref: 'to-other' } });
    await db.settlement_lines.update({ where: { id: other.line.id }, data: { status: 'reversal_pending' } });
    await other.due();
    stripe.findTransferByGroup.mockRejectedValueOnce(new Error('no answer'));
    await scheduler.dispatchTransferOutbox();
    expect(await other.outboxNow()).toMatchObject({ status: 'failed', next_attempt_at: null });
  });

  it('a reversal that Stripe refuses can be tried again when the recipient has money', async () => {
    const sale = await settledSale();
    await sale.due();
    stripe.createTransfer.mockResolvedValueOnce({ transfer_id: `tr_${sale.pi}` });
    await scheduler.dispatchTransferOutbox();
    await sale.refund();
    const order = () => db.transfer_reversal_orders.findFirstOrThrow({ where: { stripe_transfer_id: `tr_${sale.pi}` } });
    const keys = new Set<string>();
    stripe.createTransferReversal.mockImplementation(async ({ transfer_id, idempotency_key }: any) => {
      if (transfer_id === `tr_${sale.pi}`) keys.add(idempotency_key);
      throw Object.assign(new Error('insufficient balance'), { statusCode: 400 });
    });
    for (let attempt = 1; attempt <= 5; attempt++) {
      await db.transfer_reversal_orders.updateMany({ where: { stripe_transfer_id: `tr_${sale.pi}` }, data: { next_attempt_at: null } });
      await scheduler.dispatchTransferReversals();
    }
    expect(await order()).toMatchObject({ status: 'failed', attempt: 5, next_attempt_at: null });
    expect(keys.size).toBe(5); // Stripe repeats a refusal for the same key

    const operator = new OpsService(db);
    expect((await operator.failedReversals()).data.map((row) => row.id)).toContain((await order()).id);
    await operator.retryReversal(Number((await order()).id));
    stripe.createTransferReversal.mockImplementation(async ({ order_id }: any) => ({ reversal_id: `trr_${order_id}` }));
    await scheduler.dispatchTransferReversals();
    expect((await order()).status).toBe('reversed');
    expect((await sale.lineNow()).status).toBe('reversed');
  });

  it('a reversal from before a restore is found again, but never one of another order', async () => {
    const [sale, another] = [await settledSale(), await settledSale()];
    const orders = [];
    for (const { due, refund, pi } of [sale, another]) {
      await due();
      stripe.createTransfer.mockResolvedValueOnce({ transfer_id: `tr_${pi}` });
      await scheduler.dispatchTransferOutbox();
      await refund();
      orders.push(await db.transfer_reversal_orders.findFirstOrThrow({ where: { stripe_transfer_id: `tr_${pi}` } }));
    }
    const [{ id, amount_cents: amount }, other] = orders as [(typeof orders)[0], (typeof orders)[0]];
    await db.transfer_reversal_orders.update({ where: { id: other.id }, data: { status: 'reversed', stripe_reversal_id: `trr_${sale.pi}_taken` } });
    const made = (reversal: string, mark: bigint | string | null, cents = amount) => ({ reversal_id: `trr_${sale.pi}_${reversal}`, amount_cents: cents, order_id: mark === null ? null : String(mark) });
    const attempt = async (...reversals: object[]) => {
      stripe.createTransferReversal.mockRejectedValue(new Error('no answer')); // so the order waits when nothing is found
      stripe.listReversals.mockResolvedValue(reversals);
      await db.transfer_reversal_orders.update({ where: { id }, data: { attempt: 1, next_attempt_at: null } });
      await scheduler.dispatchTransferReversals();
      const { status, stripe_reversal_id } = await db.transfer_reversal_orders.findUniqueOrThrow({ where: { id } });
      return [status, stripe_reversal_id];
    };
    expect(await attempt(made('taken', '999999999999'), made('of_other', other.id), made('less', '999999999999', amount - 1))).toEqual(['pending', null]);
    expect(await attempt(made('of_other', other.id), made('lost', '999999999999'))).toEqual(['reversed', `trr_${sale.pi}_lost`]);
  });

  it('a full refund during a failed transfer ends it: nothing was sent, nothing is taken back', async () => {
    const sale = await settledSale();
    await sale.due();
    stripe.createTransfer.mockImplementationOnce(async () => { await sale.refund(); throw new Error('timeout'); });
    await scheduler.dispatchTransferOutbox();
    await sale.due();
    await scheduler.dispatchTransferOutbox();
    expect(stripe.createTransfer).toHaveBeenCalledTimes(1);
    expect(await sale.outboxNow()).toMatchObject({ status: 'canceled', last_error: expect.stringContaining('refunded') });
    expect((await sale.lineNow()).status).toBe('canceled');
    expect(await db.refund_lines.count({ where: { settlement_line_id: sale.line.id, status: 'pending' } })).toBe(0);
  });

  it('a slow run does not lose the mark of a transfer that another run has made', async () => {
    const [slow, sale] = [await settledSale(), await settledSale()];
    await slow.due(); await sale.due();
    await db.transfer_outbox.update({ where: { id: slow.outbox.id }, data: { next_attempt_at: new Date(Date.now() - 60_000) } }); // the first in the list

    let mark = '';
    stripe.createTransfer.mockImplementation(async ({ idempotency_key, metadata }: any) => {
      if (idempotency_key.startsWith(slow.pi)) {
        // Meanwhile a second run sends the other transfer. Stripe makes it, but the answer is lost.
        await scheduler.dispatchTransferOutbox();
        await sale.due();
        return { transfer_id: `tr_${slow.pi}` };
      }
      mark = metadata.external_ref;
      throw new Error('connection lost');
    });
    stripe.findTransferByGroup.mockImplementation(async ({ externalRef }: any) => (mark && externalRef === mark ? { transfer_id: `tr_${sale.pi}`, amount: 4500 } : null));
    await scheduler.dispatchTransferOutbox();

    expect(stripe.createTransfer).toHaveBeenCalledTimes(2); // one for each sale
    expect(await sale.outboxNow()).toMatchObject({ status: 'dispatched', external_ref: mark, stripe_transfer_id: `tr_${sale.pi}`, attempt: 2 });
    expect((await sale.lineNow()).status).toBe('transferred');
  });

  it('a transfer that another run has just tried waits for its time', async () => {
    const [slow, sale] = [await settledSale(), await settledSale()];
    await slow.due(); await sale.due();
    await db.transfer_outbox.update({ where: { id: slow.outbox.id }, data: { next_attempt_at: new Date(Date.now() - 60_000) } });
    stripe.createTransfer.mockImplementation(async ({ idempotency_key }: any) => {
      if (!idempotency_key.startsWith(slow.pi)) throw new Error('connection lost');
      await scheduler.dispatchTransferOutbox();
      return { transfer_id: `tr_${slow.pi}` };
    });
    await scheduler.dispatchTransferOutbox();
    expect(await sale.outboxNow()).toMatchObject({ status: 'pending', attempt: 1 });
  });

  it('a refund after a transfer with a lost answer takes the money back', async () => {
    const sale = await settledSale();
    await sale.due();
    stripe.createTransfer.mockRejectedValueOnce(new Error('connection lost'));
    await scheduler.dispatchTransferOutbox();
    await sale.refund();
    expect((await sale.lineNow()).status).toBe('reversal_pending');

    await sale.due();
    stripe.findTransferByGroup.mockResolvedValueOnce({ transfer_id: `tr_${sale.pi}`, amount: 4500 });
    await scheduler.dispatchTransferOutbox();
    expect(await db.transfer_reversal_orders.findFirst({ where: { stripe_transfer_id: `tr_${sale.pi}` } })).toMatchObject({ amount_cents: 4500, status: 'pending' });
    expect(stripe.createTransfer).toHaveBeenCalledTimes(1);
  });

  it('a refund before any attempt cancels the transfer', async () => {
    const sale = await settledSale();
    await sale.refund();
    expect([(await sale.lineNow()).status, (await sale.outboxNow()).status]).toEqual(['canceled', 'canceled']);
  });

  it('a partial refund before the payout leaves the rest to be paid', async () => {
    const sale = await settledSale();
    await sale.refund(1000);
    await admin.disburseSettlementLine(Number(sale.line.id));
    await sale.due();
    stripe.createTransfer.mockResolvedValueOnce({ transfer_id: `tr_${sale.pi}` });
    await scheduler.dispatchTransferOutbox();
    expect(stripe.createTransfer).toHaveBeenCalledWith(expect.objectContaining({ amount_cents: 4050 }));
    expect((await sale.lineNow()).status).toBe('transferred');
    expect(await db.transfer_reversal_orders.count({ where: { stripe_transfer_id: `tr_${sale.pi}` } })).toBe(0);
  });

  it('what was taken off the payout before it was sent is not taken back again', async () => {
    const sale = await settledSale();
    await sale.refund(1000);
    await sale.due();
    stripe.createTransfer.mockImplementationOnce(async () => { await sale.refund(2000, '_2'); return { transfer_id: `tr_${sale.pi}` }; });
    await scheduler.dispatchTransferOutbox();
    const orders = await db.transfer_reversal_orders.findMany({ where: { stripe_transfer_id: `tr_${sale.pi}` } });
    expect(orders).toMatchObject([{ amount_cents: 900, idempotency_key: `rev_re_${sale.pi}_2_line_${sale.line.id}` }]);
  });

  /**
   * Payouts, refunds, refusals, lost answers and stopped processes in random order, with a Stripe that
   * keeps its own books. When everything has settled, the artist must have exactly their share
   * without what was refunded, however it came to that.
   */
  it.each(Array.from({ length: 14 }, (_, i) => i + 1))('money sent and taken back matches the refunds, random story %i', async (seed) => {
    let state = seed * 7919;
    const random = (n: number) => { state = (state * 48271) % 2147483647; return state % n; };
    const story: string[] = [];
    const sale = await settledSale();
    const books = { transfers: [] as { id: string; ref: string; amount: number; group: string }[], keys: new Map<string, { amount: number; id: string }>(), refused: new Set<string>(), reversals: new Map<string, { reversal_id: string; amount_cents: number; order_id: string; transfer: string }>() };
    /** Stripe repeats its answer to a key, also a refusal. */
    const refuse = (key: string, now: boolean, what: string) => {
      if (now) books.refused.add(key);
      if (!books.refused.has(key)) return;
      story.push(what);
      throw Object.assign(new Error('insufficient balance'), { statusCode: 400 });
    };
    let trouble = true;
    let refunded = 0; let part = 0;
    const refundSome = async () => {
      const amount = random(8) === 0 ? 10000 - refunded : Math.min(10000 - refunded, 1 + random(4000));
      if (amount === 0) return;
      refunded += amount;
      story.push(`refund ${amount}`);
      await sale.refund(amount, `_${++part}`);
    };
    const fake = {
      enabled: true,
      async createTransfer(p: any) {
        const fate = trouble ? random(5) : 4;
        refuse(p.idempotency_key, fate === 0 && !books.keys.has(p.idempotency_key), 'refused');
        if (fate === 1) await refundSome();
        const known = books.keys.get(p.idempotency_key);
        if (known && known.amount !== p.amount_cents) throw new Error('Keys for idempotent requests can only be used with the same parameters');
        if (!known) {
          const id = `tr_${sale.pi}_${books.transfers.length + 1}`;
          books.transfers.push({ id, ref: p.metadata.external_ref, amount: p.amount_cents, group: p.transfer_group });
          books.keys.set(p.idempotency_key, { amount: p.amount_cents, id });
        }
        if (fate === 2) { story.push('answer lost'); throw new Error('connection lost'); }
        story.push(`sent ${p.amount_cents}`);
        return { transfer_id: books.keys.get(p.idempotency_key)!.id };
      },
      async findTransferByGroup(p: any) {
        if (trouble && random(4) === 0) { story.push('search failed'); throw new Error('no answer'); }
        const found = books.transfers.filter((t) => t.group === p.transferGroup);
        if (found.length === 0) return null;
        if (found.length > 1 || found[0].amount !== p.amountCents) throw new Error('Check Stripe by hand');
        return { transfer_id: found[0].id, amount: found[0].amount };
      },
      async retrieveTransfer(id: string) { return { transfer_id: id }; },
      async createTransferReversal(p: any) {
        if (!books.transfers.some((t) => t.id === p.transfer_id)) return { reversal_id: `trr_${p.order_id}` }; // of another test
        const fate = trouble ? random(4) : 3;
        refuse(p.idempotency_key, fate === 0 && !books.reversals.has(p.idempotency_key), 'reversal refused');
        if (!books.reversals.has(p.idempotency_key))
          books.reversals.set(p.idempotency_key, { reversal_id: `trr_${sale.pi}_${books.reversals.size}`, amount_cents: p.amount_cents, order_id: p.order_id, transfer: p.transfer_id });
        if (fate === 1) { story.push('answer to the reversal lost'); throw Object.assign(new Error('no answer'), random(2) ? { statusCode: 500 } : {}); }
        story.push(`took back ${p.amount_cents}`);
        return books.reversals.get(p.idempotency_key)!;
      },
      async listReversals(id: string) { return [...books.reversals.values()].filter((reversal) => reversal.transfer === id); },
    };
    const worker = new SchedulerService(db, fake as any, closer, { alert: fn() } as any);
    const operator = new OpsService(db);
    (worker as any).logger = { log: fn(), warn: fn(), error: fn() };
    const past = new Date(Date.now() - 1000);
    const run = async () => {
      await db.transfer_outbox.updateMany({ where: { id: sale.outbox.id, status: 'pending', next_attempt_at: { not: null } }, data: { next_attempt_at: past } });
      await worker.dispatchTransferOutbox();
      await db.transfer_reversal_orders.updateMany({ where: { refund_lines: { settlement_line_id: sale.line.id }, status: 'pending' }, data: { next_attempt_at: past } });
      await worker.dispatchTransferReversals();
    };
    /** The process stops after it has taken the row. Later another one takes over. */
    const stop = async () => {
      await db.transfer_outbox.updateMany({ where: { id: sale.outbox.id, status: 'pending', next_attempt_at: { not: null } }, data: { next_attempt_at: past } });
      if (!await (worker as any).claimTransfer(sale.outbox.id, sale.line.id)) return;
      story.push('stopped');
      if (random(2)) await refundSome();
      await db.transfer_outbox.update({ where: { id: sale.outbox.id }, data: { lease_expires_at: past } });
      await worker.recoverStaleClaims();
    };
    const release = async () => { await admin.disburseSettlementLine(Number(sale.line.id)).then(() => story.push('released'), () => undefined); };
    const retry = async () => {
      if ((await sale.outboxNow()).status === 'failed') { story.push('retried'); await operator.retryTransfer(Number(sale.outbox.id)); }
      for (const { id } of await db.transfer_reversal_orders.findMany({ where: { refund_lines: { settlement_line_id: sale.line.id }, status: 'failed' } })) {
        story.push('reversal retried'); await operator.retryReversal(Number(id));
      }
    };

    if (random(4)) await release();
    for (let step = 0; step < 9; step++) await [run, run, run, refundSome, stop, retry, release][random(7)]();
    trouble = false;
    await release();
    for (let i = 0; i < 4; i++) { await retry(); await run(); }
    for (let i = random(3); i > 0; i--) { await refundSome(); await run(); } // refunds long after the payout

    const debits = await db.ledger_entries.aggregate({ _sum: { amount_cents: true }, where: { settlement_line_id: sale.line.id, type: 'debit' } });
    const sent = books.transfers.reduce((sum, t) => sum + t.amount, 0);
    const back = [...books.reversals.values()].reduce((sum, reversal) => sum + reversal.amount_cents, 0);
    const end = { story, kept: sent - back, transfers: books.transfers.length, open: await db.refund_lines.count({ where: { settlement_line_id: sale.line.id, status: 'pending' } }), row: (await sale.outboxNow()).status };
    expect(end).toEqual({ story, kept: 4500 - (debits._sum.amount_cents ?? 0), transfers: sent ? 1 : 0, open: 0, row: sent ? 'dispatched' : 'canceled' });
  });

  it('AuctionModule wires the live gateway into bidding and closing', async () => {
    const module = await Test.createTestingModule({ imports: [PrismaModule, StripeModule, AuctionModule] }).compile();
    const live = module.get(BidGateway, { strict: false });
    expect((module.get(BidConcurrencyService) as any).gateway).toBe(live);
    expect((module.get(CloseAuctionItemService) as any).gateway).toBe(live);
  });
});
