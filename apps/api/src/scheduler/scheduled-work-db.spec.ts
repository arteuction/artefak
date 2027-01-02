/**
 * Domain events, their e-mails, operational alerts and the nightly comparison on a real MariaDB.
 * Only the mail server, Stripe and the live connection are faked.
 *
 * Requires DATABASE_URL pointing to a migrated database named exactly arteuction_test.
 */
import { jest } from '@jest/globals';
import { BidConcurrencyService } from '../auction/bid-concurrency.service';
import { EmailService } from '../email/email.service';
import { PrismaService } from '../prisma.service';
import { OpsService } from '../admin/ops.service';
import { appendDomainEvent } from '../settlement/append-domain-event';
import { compareWithStripe } from '../settlement/compare-with-stripe';
import { DomainEventsService } from './domain-events.service';
import { AuctionFulfillmentService } from '../auction/auction-fulfillment.service';
import { CloseAuctionItemService } from '../auction/close-auction-item.service';
import { EventMailsService } from './event-mails.service';
import { NightlyReconciliationService } from './nightly-reconciliation.service';
import { OperationalAlertsService } from './operational-alerts.service';
import { SchedulerService } from './scheduler.service';

const describeWithDb = process.env.DATABASE_URL ? describe : describe.skip;
const P = 'schedb'; // prefix of every row this suite creates
const DAY = new Date('2033-05-04T00:00:00Z');
const fn = () => jest.fn() as any;

describeWithDb('Scheduled work on MariaDB', () => {
  let db: PrismaService;
  let bids: BidConcurrencyService;
  let events: DomainEventsService;
  let alerts: OperationalAlertsService;
  let nightly: NightlyReconciliationService;
  let email: EmailService;
  let ana: bigint; let bob: bigint; let eve: bigint; let gone: bigint; let artworkId: bigint;
  let n = 0;
  const sendMail = fn();
  const gateway = { emitAdminAlert: fn() };
  const stripe = { enabled: true, balanceTotals: fn() };

  beforeAll(async () => {
    db = new PrismaService();
    await db.$connect();
    const [{ name }] = await db.$queryRaw<[{ name: string }]>`SELECT DATABASE() AS name`;
    if (name !== 'arteuction_test') throw new Error(`Refusing to write to database "${name}"`);
    await cleanup();

    email = new EmailService();
    Object.assign(email, { enabled: true, transport: { sendMail } });
    bids    = new BidConcurrencyService(db);
    events  = new DomainEventsService(db, new EventMailsService(db, email));
    alerts  = new OperationalAlertsService(db, gateway as any, { enabled: false } as any);
    nightly = new NightlyReconciliationService(db, stripe as any, alerts);
    for (const service of [events, alerts, nightly]) (service as any).logger = { log: fn(), warn: fn(), error: fn() };

    const user = async (name: string, address = `${P}_${name}@test.invalid`) =>
      (await db.user.create({ data: { name, email: address, password: 'x' } as any })).id;
    [ana, bob, eve, gone] = [await user('ana'), await user('bob'), await user('eve'), await user('gone', `${P}_gone@erased.invalid`)];
    artworkId = (await db.artworks.create({
      data: { user_id: ana, title: 'Sea & <Sky>', slug: `${P}-artwork`, medium: 'painting', status: 'in_auction' } as any,
    })).id;
    await db.domain_events.updateMany({ where: { status: 'pending' }, data: { status: 'dispatched' } }); // left by other suites
  }, 60_000);

  beforeEach(() => { sendMail.mockReset(); gateway.emitAdminAlert.mockReset(); stripe.balanceTotals.mockReset(); });
  afterAll(async () => { await cleanup(); await db.$disconnect(); }, 60_000);

  async function cleanup() {
    await db.$transaction(async (tx) => {
      await tx.$executeRawUnsafe('SET FOREIGN_KEY_CHECKS = 0');
      const items = `SELECT i.id FROM auction_items i JOIN auctions a ON a.id = i.auction_id WHERE a.slug LIKE '${P}-%'`;
      const users = `SELECT id FROM users WHERE email LIKE '${P}_%'`;
      for (const sql of [
        `DELETE FROM notification_records WHERE user_id IN (${users})`,
        `DELETE FROM domain_events WHERE aggregate_type = 'AuctionItem' AND aggregate_id IN (${items})`,
        `DELETE FROM domain_events WHERE idempotency_key LIKE '${P}%'`,
        `DELETE FROM reconciliation_runs WHERE period_start BETWEEN '2033-05-01' AND '2033-05-31'`,
        `DELETE FROM settlements WHERE stripe_payment_intent_id LIKE 'pi_${P}%'`,
        `DELETE FROM transfer_outbox WHERE stripe_idempotency_key LIKE '${P}%'`,
        `DELETE FROM direct_sale_deliveries WHERE sell_now_offer_id IN (SELECT id FROM sell_now_offers WHERE buyer_id IN (${users}))`,
        `DELETE FROM sell_now_offers WHERE buyer_id IN (${users})`,
        `DELETE FROM consignments WHERE owner_id IN (${users})`,
        `DELETE FROM galleries WHERE slug LIKE '${P}-%'`,
        `DELETE FROM reserves WHERE auction_item_id IN (${items})`,
        `DELETE FROM auction_fulfillments WHERE auction_item_id IN (${items})`,
        `DELETE FROM bids WHERE auction_item_id IN (${items})`,
        `DELETE i FROM auction_items i JOIN auctions a ON a.id = i.auction_id WHERE a.slug LIKE '${P}-%'`,
        `DELETE FROM auctions WHERE slug LIKE '${P}-%'`,
        `DELETE l FROM art_lots l JOIN artworks a ON a.id = l.artwork_id WHERE a.slug LIKE '${P}-%'`,
        `DELETE FROM artworks WHERE slug LIKE '${P}-%'`,
        `DELETE FROM users WHERE email LIKE '${P}_%'`,
      ]) await tx.$executeRawUnsafe(sql);
      await tx.$executeRawUnsafe('SET FOREIGN_KEY_CHECKS = 1');
    }, { timeout: 30_000 });
  }

  const lotOf = (extra: object) => db.art_lots.create({ data: { artwork_id: artworkId, sale_mode: 'auction', status: 'active', ...extra } as any });
  async function openLot() {
    const auction = await db.auction.create({ data: {
      title: 'A', slug: `${P}-${++n}`, status: 'live', starts_at: new Date(Date.now() - 864e5), ends_at: new Date(Date.now() + 864e5) } });
    const lot = await lotOf({ starting_bid_cents: 1000n });
    return db.auctionItem.create({ data: { auction_id: auction.id, art_lot_id: lot.id, lot_number: 1, status: 'open', bid_increment_cents: 105n } });
  }
  const bid = (item: { id: bigint }, user: bigint, cents: number) =>
    bids.placeBid({ auctionItemId: Number(item.id), bidderId: Number(user), amountCents: BigInt(cents) });
  const append = (eventType: string, aggregateId: bigint, payload: Record<string, unknown>) =>
    appendDomainEvent(db as any, { aggregateType: 'Test', aggregateId, eventType, payload, idempotencyKey: `${P}:${++n}` });
  const last = () => db.domain_events.findFirstOrThrow({ orderBy: { id: 'desc' } });
  const due = (id: bigint) => db.domain_events.update({ where: { id }, data: { next_attempt_at: new Date(Date.now() - 1000) } });
  const mails = () => (sendMail.mock.calls as any[]).map(([m]) => ({ to: m.to.split('@')[0], text: m.text as string }));

  it('a new event is handled at once, also one without an e-mail', async () => {
    await append('art_lot.published', 1n, {});
    await events.dispatch();
    expect(await last()).toMatchObject({ status: 'dispatched', attempt: 1, dispatched_at: expect.any(Date), lease_expires_at: null, last_error: null });
    expect(sendMail).not.toHaveBeenCalled();
  });

  it('who loses the lead gets one e-mail with the price of now', async () => {
    const item = await openLot();
    await bid(item, ana, 1000);
    await bid(item, ana, 2000); // raises their own bid
    await events.dispatch();
    expect(sendMail).not.toHaveBeenCalled();

    await bid(item, bob, 3000);
    await bid(item, eve, 4005);
    await events.dispatch();
    expect(mails().map((m) => m.to)).toEqual([`${P}_ana`, `${P}_bob`]);
    for (const { text } of mails()) expect(text).toContain('EUR 40.05. Your next bid must be at least EUR 41.10.');
    expect(sendMail.mock.calls[0][0].html).toContain('Sea &#38; &#60;Sky&#62;');
    await events.dispatch();
    expect(sendMail).toHaveBeenCalledTimes(2);
  });

  it('no e-mail to a bidder who has bid again, nor about a closed lot, nor to an erased account', async () => {
    const item = await openLot();
    await bid(item, ana, 1000);
    await bid(item, bob, 2000);
    await bid(item, ana, 3000);
    await events.dispatch();
    expect(mails().map((m) => m.to)).toEqual([`${P}_bob`]); // ana leads again

    await bid(item, gone, 4000);
    await bid(item, eve, 5000);
    await bid(item, bob, 6000);
    await db.auctionItem.update({ where: { id: item.id }, data: { status: 'sold' } });
    await events.dispatch();
    expect(sendMail).toHaveBeenCalledTimes(1);

    const other = await openLot();
    await bid(other, gone, 1000);
    await bid(other, eve, 2000);
    await events.dispatch();
    expect(sendMail).toHaveBeenCalledTimes(1);
  });

  it('the buyer hears that the offer was accepted, the owner which changes the gallery wants', async () => {
    const lot = await lotOf({ sale_mode: 'sell_now' });
    const offer = await db.sell_now_offers.create({ data: { art_lot_id: lot.id, buyer_id: bob, offered_price_cents: 90_000n, agreed_price_cents: 95_005n, status: 'accepted' } });
    await append('offer.accepted', lot.id, { offer_id: Number(offer.id) });
    const gallery = await db.galleries.create({ data: { name: 'Gallery "One"', slug: `${P}-g` } });
    const consignment = await db.consignments.create({ data: { artwork_id: artworkId, owner_id: ana, consignor_id: eve, gallery_id: gallery.id } });
    await append('consignment.changes_requested', consignment.id, { requested_by: Number(eve), reason: 'Add a photo of the back' });
    await events.dispatch();

    const [accepted, changes] = mails();
    expect(accepted).toMatchObject({ to: `${P}_bob`, text: expect.stringContaining('Agreed price: EUR 950.05.') });
    expect(changes).toMatchObject({ to: `${P}_ana`, text: expect.stringContaining('Reason: Add a photo of the back') });
    expect(changes.text).toContain('Gallery "One" looked at');
  });

  it('whoever reported a problem hears the answer', async () => {
    const lot = await lotOf({ sale_mode: 'sell_now' });
    const offer = await db.sell_now_offers.create({ data: { art_lot_id: lot.id, buyer_id: bob, offered_price_cents: 100n, status: 'paid' } });
    const { title } = await db.artworks.findUniqueOrThrow({ where: { id: artworkId } });
    const ids: bigint[] = [];
    try {
      for (const subject of [{ sell_now_offer_id: offer.id }, { art_lot_id: 999_999_999n }]) { // the second one is about something that is gone
        const { id } = await db.disputes.create({ data: { type: 'other', description: P, opened_by: bob, status: 'resolved', resolution: 'We send a new frame', ...subject } });
        ids.push(id);
        await append('dispute.resolved', id, {});
      }
      await events.dispatch();
      const texts = mails().map(({ text }) => text);
      expect(mails().map(({ to }) => to)).toEqual([`${P}_bob`, `${P}_bob`]);
      expect(texts[0]).toContain(`with "${title}"`);
      for (const text of texts) expect(text).toMatch(/Our answer: We send a new frame[\s\S]*\/reports$/);
    } finally { await db.disputes.deleteMany({ where: { id: { in: ids } } }); }
  });

  it('a direct sale: both hear of the payment, and the buyer of the shipment', async () => {
    const lot = await lotOf({ sale_mode: 'sell_now', consignor_id: ana });
    const offer = await db.sell_now_offers.create({ data: { art_lot_id: lot.id, buyer_id: bob, offered_price_cents: 90_000n, agreed_price_cents: 95_005n, status: 'paid' } });
    await append('payment.confirmed', lot.id, { channel: 'sell_now', offer_id: Number(offer.id) });
    await append('payment.confirmed', lot.id, { channel: 'auction', offer_id: Number(offer.id) }); // not about an offer
    await events.dispatch();
    expect(mails().sort((a, b) => a.to.localeCompare(b.to))).toEqual([
      { to: `${P}_ana`, text: expect.stringContaining('The buyer has paid EUR 950.05') },
      { to: `${P}_bob`, text: expect.stringMatching(/EUR 950\.05[\s\S]*where to send the work[\s\S]*\/offers$/) },
    ]);

    sendMail.mockReset();
    const payment = `pi_${P}_back`; // given back, or disputed at the bank, before the mail could go out
    await db.sell_now_offers.update({ where: { id: offer.id }, data: { stripe_payment_intent_id: payment } });
    const settlement = await db.settlements.create({ data: { stripe_payment_intent_id: payment, stripe_event_id: 'e', profile_key: 'k', profile_version: 1, artist_bps: 4500, fund_bps: 4500, ops_bps: 1000, artist_cents: 0, fund_cents: 0, ops_cents: 0, gross_cents: 95_005, status: 'refunded' } });
    await append('payment.confirmed', lot.id, { channel: 'sell_now', offer_id: Number(offer.id) });
    await events.dispatch();
    await db.settlements.delete({ where: { id: settlement.id } });
    const dispute = await db.payment_disputes.create({ data: { stripe_dispute_id: `du_${P}`, stripe_payment_intent_id: payment, amount_cents: 1n, currency: 'EUR', status: 'needs_response' } });
    await append('payment.confirmed', lot.id, { channel: 'sell_now', offer_id: Number(offer.id) });
    await events.dispatch();
    await db.payment_disputes.delete({ where: { id: dispute.id } });
    expect(mails()).toEqual([]);

    await db.direct_sale_deliveries.create({ data: { sell_now_offer_id: offer.id, shipping_name: 'Bob', shipping_line1: 'Street 1', shipping_city: 'Sofia', shipping_postal_code: '1000', shipping_country: 'BG', carrier: 'DHL', tracking_number: 'X1' } });
    await append('artwork.shipped', lot.id, { channel: 'sell_now', offer_id: Number(offer.id) });
    await events.dispatch();
    expect(mails()).toEqual([{ to: `${P}_bob`, text: expect.stringMatching(/Carrier: DHL\. Tracking number: X1\.[\s\S]*\/offers$/) }]);
  });

  it('the winner and the seller hear of the sale once each, and the winner of the shipment', async () => {
    const item = await openLot();
    await db.art_lots.update({ where: { id: item.art_lot_id }, data: { consignor_id: ana } });
    await bid(item, bob, 3005);
    await events.dispatch();
    await new CloseAuctionItemService(db, { enabled: false } as any, { emitAuctionClosed: fn(), emitLotClosed: fn() } as any).execute(item.id);
    sendMail.mockImplementation(async ({ to }: any) => { if (to.startsWith(`${P}_bob`)) throw new Error('later'); });
    await events.dispatch(); // the winner's mail fails, and is tried again without a second one to the seller
    sendMail.mockReset();
    await db.domain_events.updateMany({ where: { event_type: 'auction_item.sold', aggregate_id: item.id }, data: { next_attempt_at: new Date(Date.now() - 1000) } });
    await events.dispatch();
    expect(mails()).toEqual([{ to: `${P}_bob`, text: expect.stringContaining('your bid of EUR 30.05 has won') }]);
    const told = await db.notification_records.findMany({ where: { user_id: ana, type: 'auction_item.sold' } });
    expect(told).toEqual([expect.objectContaining({ status: 'sent' })]);

    sendMail.mockReset();
    await db.auctionItem.update({ where: { id: item.id }, data: { fulfillment_status: 'paid' } });
    const fulfillment = new AuctionFulfillmentService(db);
    await fulfillment.saveAddress(Number(item.id), Number(bob), { name: 'Bob', line1: 'Street 1', city: 'Sofia', postal_code: '1000', country: 'BG' });
    await fulfillment.ship(Number(item.id), { carrier: 'DHL', tracking_number: 'X1' });
    await events.dispatch();
    expect(mails()).toEqual([{ to: `${P}_bob`, text: expect.stringContaining('Carrier: DHL. Tracking number: X1.') }]);
  });

  it('the side that has to answer an offer or a low highest bid gets a mail, not after the answer', async () => {
    const lot = await lotOf({ sale_mode: 'sell_now', consignor_id: ana });
    const offer = await db.sell_now_offers.create({ data: { art_lot_id: lot.id, buyer_id: bob, offered_price_cents: 90_000n, status: 'submitted' } });
    const tell = async (type: string) => { await append(type, lot.id, { offer_id: Number(offer.id) }); await events.dispatch(); };
    await tell('offer.submitted');
    await db.sell_now_offers.update({ where: { id: offer.id }, data: { status: 'countered', counter_price_cents: 95_000n } });
    await tell('offer.submitted'); // late: it was answered
    await tell('offer.countered');
    expect(mails()).toEqual([{ to: `${P}_ana`, text: expect.stringContaining('EUR 900.00') }, { to: `${P}_bob`, text: expect.stringContaining('EUR 950.00') }]);

    sendMail.mockReset();
    const item = await openLot();
    await db.art_lots.update({ where: { id: item.art_lot_id }, data: { consignor_id: ana } });
    await db.auctionItem.update({ where: { id: item.id }, data: { status: 'reserve_not_met' } });
    const reserve = await db.reserves.create({ data: { auction_item_id: item.id, reserve_price_cents: 9000n, highest_bid_cents: 5000n, status: 'not_reached' } });
    await append('reserve.not_met', item.id, {});
    await events.dispatch();
    expect(mails()).toEqual([{ to: `${P}_ana`, text: expect.stringContaining('The highest bid is EUR 50.00') }]);
    expect(mails()[0].text).not.toContain('90.00'); // the reserve price stays out of mailboxes
    await db.reserves.update({ where: { id: reserve.id }, data: { status: 'declined' } });
    await append('reserve.not_met', item.id, {});
    await events.dispatch();
    expect(sendMail).toHaveBeenCalledTimes(1);
  });

  it('a refused e-mail is tried for a day, later each time, without the address in the error', async () => {
    const lot = await lotOf({ sale_mode: 'sell_now' });
    const offer = await db.sell_now_offers.create({ data: { art_lot_id: lot.id, buyer_id: bob, offered_price_cents: 1n, agreed_price_cents: 1n, status: 'accepted' } });
    await append('offer.accepted', lot.id, { offer_id: Number(offer.id) });
    const { id } = await last();
    sendMail.mockRejectedValue(Object.assign(new Error(`550 <${P}_bob@test.invalid> unknown`), { code: 'EENVELOPE', responseCode: 550 }));

    for (const [attempt, wait] of [[0, 15], [1, 30], [2, 60], [7, 1920], [8, 3600], [28, 3600]]) {
      await db.domain_events.update({ where: { id }, data: { attempt } });
      const before = Date.now();
      await events.dispatch();
      const row = await last();
      expect(row).toMatchObject({ status: 'pending', last_error: 'The e-mail was not sent (EENVELOPE 550).' });
      expect(Math.abs((row.next_attempt_at!.getTime() - before) / 1000 - wait)).toBeLessThan(4);
      await events.dispatch(); // not due yet
      expect((await last()).attempt).toBe(row.attempt);
      await due(id);
    }
    await events.dispatch();
    expect(await last()).toMatchObject({ status: 'failed', attempt: 30, next_attempt_at: null });
    const record = () => db.notification_records.findUniqueOrThrow({ where: { idempotency_key: `domain_event:${id}` } });
    expect(await record()).toMatchObject({ status: 'failed', type: 'offer.accepted', user_id: bob });

    // An operator starts it again, twice: one e-mail.
    sendMail.mockReset();
    const ops = new OpsService(db);
    await ops.retryDomainEvent(Number(id));
    await events.dispatch();
    expect((await last()).status).toBe('dispatched');
    await expect(ops.retryDomainEvent(Number(id))).rejects.toMatchObject({ status: 422 });
    await expect(ops.retryDomainEvent(999_999_999)).rejects.toMatchObject({ status: 404 });
    await db.domain_events.update({ where: { id }, data: { status: 'failed' } });
    await ops.retryDomainEvent(Number(id));
    await events.dispatch();
    expect((await last()).status).toBe('dispatched');
    expect(sendMail).toHaveBeenCalledTimes(1);
    expect((await record()).status).toBe('sent');
  });

  it('two instances handle an event once', async () => {
    const item = await openLot();
    await bid(item, ana, 1000);
    await bid(item, bob, 2000);
    sendMail.mockImplementation(() => new Promise((done) => setTimeout(done, 50)));
    await Promise.all([events.dispatch(), events.dispatch()]);
    expect(sendMail).toHaveBeenCalledTimes(1);
  });

  it('events of a stopped process come back, whichever application claimed them', async () => {
    const old = new Date(Date.now() - 6 * 60_000);
    const ids: bigint[] = [];
    for (const data of [
      { lease_expires_at: old },                                              // ours
      { processing_started_at: old },                                         // Laravel's
      { processing_started_at: old, lease_expires_at: old, attempt: 30 },     // stopped each time
      { processing_started_at: new Date() },                                  // still working
      { processing_started_at: old, lease_expires_at: new Date(Date.now() + 6e4) },
    ]) {
      await append('art_lot.published', 1n, {});
      ids.push((await last()).id);
      await db.domain_events.update({ where: { id: ids.at(-1)! }, data: { status: 'processing', attempt: 1, ...data } });
    }
    await events.recover();
    const rows = await db.domain_events.findMany({ where: { id: { in: ids } }, orderBy: { id: 'asc' } });
    expect(rows.map((r) => r.status)).toEqual(['pending', 'pending', 'failed', 'processing', 'processing']);
    await db.domain_events.deleteMany({ where: { id: { in: ids } } });
  });

  const counts = async () => {
    gateway.emitAdminAlert.mockReset();
    await alerts.check();
    return Object.fromEntries((gateway.emitAdminAlert.mock.calls as any[]).map(([a]) => [a.alert_type, a.context.count])) as Record<string, number>;
  };

  it('operators hear about missing policies and disputes that wait', async () => {
    const { escalation_waiting: waiting = 0 } = await counts();
    const missing = (await counts()).policy_missing ?? 0;
    const policy = (type: 'terms_of_service' | 'privacy_policy') => db.governance_policies.create({ data: { type, version: P, effective_from: new Date(), is_active: true } });
    const { id } = await db.disputes.create({ data: { type: 'x', description: P, opened_by: ana } });
    try {
      await policy('terms_of_service'); await policy('privacy_policy');
      for (const days of [6, 8]) await db.dispute_escalations.create({ data: { dispute_id: id, escalated_by: ana, created_at: new Date(Date.now() - days * 86_400_000) } });
      const now = await counts();
      expect(missing).toBeLessThanOrEqual(2);
      expect(now).not.toHaveProperty('policy_missing');
      expect(now.escalation_waiting).toBe(waiting + 1);
    } finally {
      await db.disputes.delete({ where: { id } }); // its escalations go with it
      await db.governance_policies.deleteMany({ where: { version: P } });
    }
    expect((await counts()).policy_missing ?? 0).toBe(missing);
  });

  describe('e-mails to the admins', () => {
    const mails = () => (sendMail.mock.calls as any[]).map(([mail]) => mail).filter((mail) => mail.to.startsWith(P));
    let telling: OperationalAlertsService; let rows: bigint[] = [];
    const wait = async (type: string) => {
      const { id } = await db.domain_events.create({ data: { event_type: type, aggregate_type: 'X', aggregate_id: 1n, payload: '{}', idempotency_key: `${P}-mail-${type}`, status: 'failed', created_at: new Date(), updated_at: new Date() } as any });
      rows.push(id);
    };
    beforeEach(async () => {
      telling = new OperationalAlertsService(db, gateway as any, email);
      (telling as any).logger = { error: fn() };
      await db.user.updateMany({ where: { id: { in: [ana, bob, gone] } }, data: { role: 'admin', email_verified_at: new Date() } });
      await db.user.update({ where: { id: eve }, data: { role: 'admin', email_verified_at: null } });
      await wait('x.failed');
    });
    afterEach(async () => {
      await db.user.updateMany({ where: { id: { in: [ana, bob, eve, gone] } }, data: { role: 'buyer', email_verified_at: null } });
      await db.notification_records.deleteMany({ where: { type: { startsWith: 'alert.' } } });
      await db.domain_events.deleteMany({ where: { id: { in: rows } } }); rows = [];
    });

    it('tell every admin with a confirmed address once a day, also with several instances', async () => {
      await Promise.all([telling.check(), telling.check(), telling.check()]);
      await telling.check();
      const told = mails();
      // Two instances can share the problems between them, but nobody hears of one twice.
      for (const name of ['ana', 'bob']) {
        const text = told.filter((mail) => mail.to === `${P}_${name}@test.invalid`).map((mail) => mail.text).join();
        expect(text.match(/domain event\(s\) failed/g)).toHaveLength(1);
        expect(text).toContain('/admin/operations');
      }
      expect(told.some((mail) => /eve|gone/.test(mail.to))).toBe(false);

      // The next day the same problem is told again.
      const tomorrow = new Date(Date.now() + 86_400_000);
      sendMail.mockReset();
      jest.useFakeTimers({ now: tomorrow, doNotFake: ['nextTick', 'setImmediate', 'clearImmediate', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'queueMicrotask', 'performance', 'hrtime'] });
      try { await telling.check(); } finally { jest.useRealTimers(); }
      expect(mails().map((mail) => mail.to).sort()).toEqual([`${P}_ana@test.invalid`, `${P}_bob@test.invalid`]);
    });

    it('are tried again after a failure, and a failure for one admin does not stop the others', async () => {
      sendMail.mockImplementation(async (mail: any) => { if (mail.to.startsWith(`${P}_ana`)) throw Object.assign(new Error(`no ${mail.to}`), { responseCode: 451 }); });
      await telling.check();
      expect(mails().map((mail) => mail.to).sort()).toEqual([`${P}_ana@test.invalid`, `${P}_bob@test.invalid`]);
      const logged = (telling as any).logger.error.mock.calls.join();
      expect(logged).toContain(`Admin ${ana} was not told about`);
      expect(logged).toContain('451');
      expect(logged).not.toContain('@');

      sendMail.mockReset();
      await telling.check();
      expect(mails().map((mail) => mail.to)).toEqual([`${P}_ana@test.invalid`]);
    });

    it('say nothing about people, and a new kind of problem is told the same day', async () => {
      await telling.check();
      expect(mails()[0].text).not.toMatch(/ana|bob|@/);
      sendMail.mockReset();
      const { id } = await db.disputes.create({ data: { type: 'x', description: P, opened_by: ana } });
      try {
        const waiting = (await counts()).escalation_waiting ?? 0;
        await db.dispute_escalations.create({ data: { dispute_id: id, escalated_by: ana, created_at: new Date(Date.now() - 8 * 86_400_000) } });
        await telling.check();
        const [mail] = mails();
        if (waiting === 0) {
          expect(mail.subject).toBe('ARTeuCtion needs you: one thing to look at');
          expect(mail.text).toContain('1 escalated dispute(s) are waiting');
          expect(mail.text).not.toContain('domain event');
        } else expect(mail).toBeUndefined(); // the data of a demo has one already
      } finally { await db.disputes.delete({ where: { id } }); }
    });
  });

  it('operators hear about work that needs them: every time in the room, once in the log', async () => {
    const before = await counts();
    const old = new Date(Date.now() - 11 * 60_000);
    await db.$transaction(async (tx) => {
      await tx.$executeRawUnsafe('SET FOREIGN_KEY_CHECKS = 0');
      const row = (key: string, data: object) => tx.transfer_outbox.create({ data: {
        settlement_line_id: 999_999_000n + BigInt(++n), stripe_account_id: 'acct_x', amount_cents: 1, stripe_idempotency_key: `${P}-${key}`, ...data } });
      await row('failed', { status: 'failed' });
      await row('laravel', { status: 'processing', processing_started_at: old });
      await row('ours', { status: 'processing', lease_expires_at: old });
      await row('working', { status: 'processing', processing_started_at: old, lease_expires_at: new Date() });
      await tx.$executeRawUnsafe('SET FOREIGN_KEY_CHECKS = 1');
    });
    await append('x', 1n, {});
    await db.domain_events.update({ where: { id: (await last()).id }, data: { created_at: old } });

    const logger = (alerts as any).logger;
    logger.error.mockReset();
    const after = await counts();
    expect((await new OpsService(db).alerts()).data).toEqual((gateway.emitAdminAlert.mock.calls as any[]).map(([{ alert_type, message, context }]) => ({ alert_type, message, count: context.count })));
    const more = (type: string) => (after[type] ?? 0) - (before[type] ?? 0);
    expect([more('transfer_failed'), more('outbox_lease_abandoned'), more('domain_event_stuck'), more('domain_event_failed')]).toEqual([1, 2, 1, 0]);
    expect(logger.error).toHaveBeenCalledTimes(3);
    expect(await counts()).toEqual(after);
    expect(logger.error).toHaveBeenCalledTimes(3);
    await events.dispatch();
  });

  it('operators see a winner whose card reservation has ended, until the winner confirms again', async () => {
    const winners = async () => (await counts()).winner_must_renew ?? 0;
    const before = await winners();
    const item = await openLot();
    await bid(item, bob, 1000);
    const { id } = await db.bid.findFirstOrThrow({ where: { auction_item_id: item.id } });
    await db.bid.update({ where: { id }, data: { status: 'won', payment_status: 'authorization_expired' } });
    expect(await winners()).toBe(before); // not the winning bid of a closed lot yet
    await db.auctionItem.update({ where: { id: item.id }, data: { winning_bid_id: id, fulfillment_status: 'awaiting_payment' } });
    expect(await winners()).toBe(before + 1);
    await db.bid.update({ where: { id }, data: { payment_status: 'authorized' } });
    expect(await winners()).toBe(before);
  });

  it('the winner gets an e-mail when the card reservation ends, and time to confirm again', async () => {
    const item = await openLot();
    await bid(item, bob, 1000);
    const { id } = await db.bid.findFirstOrThrow({ where: { auction_item_id: item.id } });
    await events.dispatch();
    await db.bid.update({ where: { id }, data: { status: 'won', payment_status: 'authorized', authorization_expires_at: new Date(Date.now() - 60_000) } });
    await db.auctionItem.update({ where: { id: item.id }, data: { status: 'sold', winning_bid_id: id, fulfillment_status: 'awaiting_payment', payment_deadline: new Date(Date.now() - 60_000) } });
    sendMail.mockReset();
    await new SchedulerService(db, { enabled: false } as any, {} as any, { alert: () => undefined } as any).expireBidAuthorizations();
    expect((await db.auctionItem.findUniqueOrThrow({ where: { id: item.id } })).payment_deadline!.getTime()).toBeGreaterThan(Date.now() + 47 * 3_600_000);
    await events.dispatch();
    expect(mails()).toEqual([{ to: expect.stringContaining('bob'), text: expect.stringContaining('confirm the payment again') }]);
  });

  it('operators see an event from Stripe that nobody could work through', async () => {
    const stuck = async () => (await counts()).webhook_stuck ?? 0;
    const before = await stuck();
    const event = await db.webhook_events.create({ data: { stripe_event_id: `evt_${P}_stuck`, type: 'charge.refunded', payload: '{}', status: 'received', created_at: new Date(), updated_at: new Date() } });
    try {
      expect(await stuck()).toBe(before);
      await db.webhook_events.update({ where: { id: event.id }, data: { created_at: new Date(Date.now() - 2 * 3_600_000) } });
      expect(await stuck()).toBe(before + 1);
    } finally { await db.webhook_events.delete({ where: { id: event.id } }); }
  });

  it('every night yesterday is compared with Stripe once, to the cent', async () => {
    await db.settlements.create({ data: {
      stripe_payment_intent_id: `pi_${P}_1`, stripe_event_id: 'e', profile_key: 'k', profile_version: 1, artist_bps: 4500, fund_bps: 4500, ops_bps: 1000,
      artist_cents: 0, fund_cents: 0, ops_cents: 0, gross_cents: 1005, created_at: new Date('2033-05-04T23:59:59Z') } });
    const run = () => db.reconciliation_runs.findFirstOrThrow({ where: { period_start: DAY }, orderBy: { id: 'desc' } });
    const { reconciliation_open: earlier = 0 } = await counts();
    const open = async () => ((await counts()).reconciliation_open ?? 0) - earlier;

    stripe.balanceTotals.mockRejectedValueOnce(new Error('timeout'));
    await nightly.day(DAY);
    expect(await run()).toMatchObject({ status: 'error', run_by: null, stripe_received_cents: null });
    expect(gateway.emitAdminAlert).toHaveBeenCalledWith(expect.objectContaining({ alert_type: 'reconciliation_error' }));
    expect(await open()).toBe(1);

    stripe.balanceTotals.mockResolvedValue({ received: 1005n, transferred: 0n });
    await nightly.day(DAY);
    expect(stripe.balanceTotals).toHaveBeenLastCalledWith(DAY, new Date('2033-05-05T00:00:00Z'));
    expect(await run()).toMatchObject({ status: 'matched', delta_received_cents: 0n, internal_settlement_count: 1 });
    expect(await open()).toBe(0);
    await nightly.day(DAY);
    expect(await db.reconciliation_runs.count({ where: { period_start: DAY } })).toBe(2);

    gateway.emitAdminAlert.mockReset();
    const next = new Date('2033-05-05T00:00:00Z');
    stripe.balanceTotals.mockResolvedValue({ received: 1n, transferred: 20n });
    await nightly.day(next);
    expect(gateway.emitAdminAlert.mock.calls).toEqual([[expect.objectContaining({
      alert_type: 'reconciliation_mismatch', context: expect.objectContaining({ delta_received_cents: -1, delta_transferred_cents: -20 }),
    })]]);

    // It stays open until a comparison of that day matches. One that differs again does not close it.
    expect(await open()).toBe(1);
    const again = (received: bigint) => compareWithStripe(db, { start: next, end: next, received, transferred: 0n, runBy: ana });
    await again(5n);
    expect(await open()).toBe(1);
    await again(0n);
    expect(await open()).toBe(0);
  });

  it('two instances that start the night together compare each day once', async () => {
    const day = jest.spyOn(nightly, 'day').mockImplementation(() => new Promise((done) => setTimeout(done, 50)));
    await Promise.all([nightly.night(), nightly.night()]);
    expect(day).toHaveBeenCalledTimes(3);

    // The lock of a process that was stopped ends by itself.
    await db.cache_locks.create({ data: { key: 'nestjs:nightly-reconciliation', owner: 'gone', expiration: Math.floor(Date.now() / 1000) - 1 } });
    await nightly.night();
    expect(day).toHaveBeenCalledTimes(6);
    expect(await db.cache_locks.count({ where: { key: 'nestjs:nightly-reconciliation' } })).toBe(0);
    day.mockRestore();
  });
});
