/**
 * Payment webhooks end to end on a real MariaDB: event row → handler → money tables.
 * Mocks cannot catch what this suite is for: enum values, NOT NULL columns, unique keys, locks.
 * Only Stripe's API (capture) and email are faked.
 *
 * Requires DATABASE_URL pointing to a migrated database named exactly arteuction_test.
 */
import { jest } from '@jest/globals';
import { readFileSync } from 'node:fs';
import { findTransfers, missedEvents, runningAuctions, skipNumbers, takesNothing, untilOf } from '../commands/after-restore';
import { processEvent, processOffer } from '../commands/process-event';
import { LibraryService } from '../library/library.service';
import { PrismaService } from '../prisma.service';
import { ConnectedPayoutService } from './connected-payout.service';
import { CreateSettlement } from './create-settlement';
import { FinalizeBookPurchaseService } from './finalize-book-purchase.service';
import { assertNotRefunded } from './assert-not-refunded';
import { RefundService } from './refund.service';
import { SettleAuctionService } from './settle-auction.service';
import { SettleSellNowService } from './settle-sell-now.service';
import { HANDLED_EVENTS, WebhookHandlerService } from './webhook-handler.service';

const describeWithDb = process.env.DATABASE_URL ? describe : describe.skip;
const P = 'paydb'; // prefix of every row this suite creates

describeWithDb('Payment webhooks on MariaDB', () => {
  let db: PrismaService;
  let handler: WebhookHandlerService;
  let writer: CreateSettlement;
  let n = 0;
  let artist: bigint; let coAuthor: bigint; let buyer: bigint; let artworkId: bigint;
  const capture = jest.fn<(id: string, amountCents: number) => Promise<{ amount_received: number }>>();
  const listRefunds = jest.fn<(charge: string) => Promise<object[]>>();
  /** Each of them becomes one e-mail to the buyer and one to the seller. */
  const told = (offer: { id: bigint }) => db.domain_events.count({ where: { idempotency_key: `payment.confirmed:sell_now:${offer.id}` } });

  beforeAll(async () => {
    db = new PrismaService();
    await db.$connect();
    const [{ name }] = await db.$queryRaw<[{ name: string }]>`SELECT DATABASE() AS name`;
    if (name !== 'arteuction_test') throw new Error(`Refusing to write to database "${name}"`);
    await cleanup();

    writer = new CreateSettlement(db);
    handler = new WebhookHandlerService(
      db, new RefundService(db), new SettleSellNowService(db, writer),
      new SettleAuctionService(db, { capturePaymentIntent: capture } as any, writer),
      new FinalizeBookPurchaseService(db, writer), new ConnectedPayoutService(db), { listRefunds } as any,
    );

    const user = async (key: string) => (await db.user.create({
      data: { name: `Pay ${key}`, email: `${P}_${key}@test.invalid`, password: 'x' } as any,
    })).id;
    artist = await user('artist'); coAuthor = await user('coauthor'); buyer = await user('buyer');
    artworkId = (await db.artworks.create({
      data: { user_id: artist, title: 'Pay artwork', slug: `${P}-artwork`, medium: 'painting', status: 'listed' } as any,
    })).id;
  }, 60_000);

  beforeEach(() => { capture.mockReset(); listRefunds.mockReset(); });

  afterAll(async () => { await cleanup(); await db.$disconnect(); }, 60_000);

  async function cleanup() {
    await db.$transaction(async (tx) => {
      await tx.$executeRawUnsafe('SET FOREIGN_KEY_CHECKS = 0');
      const mine = `IN (SELECT id FROM settlements WHERE stripe_payment_intent_id LIKE 'pi_${P}%')`;
      for (const sql of [
        `DELETE FROM transfer_outbox WHERE stripe_idempotency_key LIKE '${P}-%'`,
        `DELETE rl FROM refund_lines rl JOIN refunds r ON r.id = rl.refund_id WHERE r.settlement_id ${mine}`,
        `DELETE FROM refunds WHERE settlement_id ${mine}`,
        `DELETE FROM ledger_entries WHERE settlement_id ${mine}`,
        `DELETE FROM settlement_lines WHERE settlement_id ${mine}`,
        `DELETE FROM payment_disputes WHERE stripe_payment_intent_id LIKE 'pi_${P}%'`,
        `DELETE FROM settlements WHERE stripe_payment_intent_id LIKE 'pi_${P}%'`,
        `DELETE FROM webhook_events WHERE stripe_event_id LIKE 'evt_${P}%'`,
        `DELETE FROM connected_account_payouts WHERE stripe_payout_id LIKE 'po_${P}%'`,
        `DELETE d FROM domain_events d JOIN art_lots l ON l.id = d.aggregate_id AND d.aggregate_type = 'ArtLot'
           JOIN artworks a ON a.id = l.artwork_id WHERE a.slug = '${P}-artwork'`,
        `DELETE o FROM sell_now_offers o JOIN users u ON u.id = o.buyer_id WHERE u.email LIKE '${P}_%'`,
        `DELETE b FROM bids b JOIN users u ON u.id = b.user_id WHERE u.email LIKE '${P}_%'`,
        `DELETE m FROM max_bids m JOIN users u ON u.id = m.user_id WHERE u.email LIKE '${P}_%'`,
        `DELETE i FROM auction_items i JOIN auctions a ON a.id = i.auction_id WHERE a.slug LIKE '${P}-%'`,
        `DELETE FROM auctions WHERE slug LIKE '${P}-%'`,
        `DELETE l FROM art_lots l JOIN artworks a ON a.id = l.artwork_id WHERE a.slug = '${P}-artwork'`,
        `DELETE FROM artworks WHERE slug = '${P}-artwork'`,
        `DELETE f FROM book_files f JOIN books b ON b.id = f.book_id WHERE b.slug LIKE '${P}-%'`,
        `DELETE e FROM book_entitlements e JOIN books b ON b.id = e.book_id WHERE b.slug LIKE '${P}-%'`,
        `DELETE p FROM book_purchases p JOIN books b ON b.id = p.book_id WHERE b.slug LIKE '${P}-%'`,
        `DELETE a FROM book_authors a JOIN books b ON b.id = a.book_id WHERE b.slug LIKE '${P}-%'`,
        `DELETE FROM books WHERE slug LIKE '${P}-%'`,
        `DELETE FROM users WHERE email LIKE '${P}_%'`,
      ]) await tx.$executeRawUnsafe(sql);
      await tx.$executeRawUnsafe('SET FOREIGN_KEY_CHECKS = 1');
    }, { timeout: 30_000 });
  }

  // ── helpers ────────────────────────────────────────────────────────────────

  async function store(type: string, object: object, extra: object = {}): Promise<number> {
    const id = `evt_${P}_${++n}`;
    const row = await db.webhook_events.create({
      data: { stripe_event_id: id, type, payload: JSON.stringify({ id, type, data: { object }, ...extra }),
              status: 'received', created_at: new Date(), updated_at: new Date() },
    });
    return Number(row.id);
  }
  const deliver = async (type: string, object: object, extra?: object) =>
    handler.processWebhookEvent(await store(type, object, extra));

  /** The settlement with its lines, after checking that ledger credits equal lines and gross. */
  async function settled(pi: string) {
    const s = await db.settlements.findUniqueOrThrow({
      where: { stripe_payment_intent_id: pi },
      include: { settlement_lines: { orderBy: { id: 'asc' } }, ledger_entries: { where: { type: 'credit' } } },
    });
    const sum = (rows: { amount_cents: number }[]) => rows.reduce((t, r) => t + r.amount_cents, 0);
    expect(sum(s.settlement_lines)).toBe(s.gross_cents);
    for (const line of s.settlement_lines) expect(line.user_id).toBe(line.legal_entity_id); // the payout page of a person looks for user_id
    expect(sum(s.ledger_entries)).toBe(s.gross_cents);
    expect(s.ledger_entries).toHaveLength(s.settlement_lines.length);
    return s;
  }
  const lines = (s: Awaited<ReturnType<typeof settled>>) =>
    s.settlement_lines.map((l) => [l.recipient_type, l.amount_cents, l.legal_entity_id]);

  async function lot(status = 'active') {
    return db.art_lots.create({ data: { artwork_id: artworkId, sale_mode: 'hybrid', status, currency: 'EUR' } as any });
  }
  async function offer(status = 'accepted', extra: object = {}) {
    const k = ++n;
    const row = await db.sell_now_offers.create({
      data: { art_lot_id: (await lot()).id, buyer_id: buyer, offered_price_cents: 40000n, agreed_price_cents: 33333n,
              currency: 'EUR', status, stripe_checkout_session_id: `cs_${P}_${k}`, ...extra } as any,
    });
    const session = { id: `cs_${P}_${k}`, payment_intent: `pi_${P}_${k}`, payment_status: 'paid', amount_total: 33333,
                      metadata: { sell_now_offer_id: String(row.id) } };
    return { row, session, pi: session.payment_intent };
  }
  async function purchase(authors: [bigint, number][], base = 1001, extra: object = {}) {
    const k = ++n;
    const book = await db.book.create({
      data: { owner_id: artist, title: 'Pay book', slug: `${P}-book-${k}`, status: 'published', price_cents: 1200 } as any,
    });
    for (const [author_id, share_bps] of authors) await db.bookAuthor.create({ data: { book_id: book.id, author_id, share_bps } });
    const row = await db.book_purchases.create({
      data: { buyer_id: buyer, book_id: book.id, price_cents: 1200, gross_cents: 1200, tax_cents: 1200 - base,
              split_base_cents: base, profile_key: 'library_80_10_10', profile_version: 1, author_bps: 0, fund_bps: 0,
              ops_bps: 0, idempotency_key: `${P}-${k}`, stripe_checkout_session_id: `cs_${P}_${k}`, ...extra } as any,
    });
    const pi = `pi_${P}_${k}`;
    return { row, pi, session: { id: `cs_${P}_${k}`, payment_intent: pi, payment_status: 'paid', amount_total: 1200,
                                 currency: 'eur', metadata: { book_purchase_id: String(row.id) } } };
  }

  // ── sell now ───────────────────────────────────────────────────────────────

  it('sell-now: pays the offer, settles it and queues payment.confirmed', async () => {
    const { row, session, pi } = await offer();
    expect(await deliver('checkout.session.completed', session)).toBe(true);

    const s = await settled(pi);
    expect(s.status).toBe('completed');
    expect(lines(s)).toEqual([['artist', 14999, artist], ['fund', 14999, null], ['ops', 3335, null]]);
    expect(await db.sell_now_offers.findUnique({ where: { id: row.id } })).toMatchObject({ status: 'paid', stripe_payment_intent_id: pi });
    expect(await told(row)).toBe(1);
  });

  it('sell-now: two events for one sale, at the same time, settle it once', async () => {
    const { row, session, pi } = await offer();
    const ids = [await store('checkout.session.completed', session), await store('checkout.session.completed', session)];
    await Promise.all(ids.map((id) => handler.processWebhookEvent(id)));
    await settled(pi);
    expect(await told(row)).toBe(1);
  });

  it('sell-now: a paid offer without a settlement is settled', async () => {
    const { row, session, pi } = await offer('paid');
    await deliver('checkout.session.completed', session);
    await settled(pi);
    // it was confirmed by hand, and a refund finds the sale by this number
    expect((await db.sell_now_offers.findUnique({ where: { id: row.id } }))!.stripe_payment_intent_id).toBe(pi);
    expect(await told(row)).toBe(0);
  });

  it('sell-now: an event from months ago that counts as processed gives the settlement, and its refund too', async () => {
    for (const status of ['paid', 'delivered', 'closed']) {
      const { row, session, pi } = await offer(status);
      const old = { created: 1_700_000_000 };
      const [sale, paid, refund] = [
        await store('checkout.session.completed', session, old), await store('payment_intent.succeeded', { id: pi }, old),
        await store('charge.refunded', { id: `ch_${pi}`, payment_intent: pi, refunds: { data: [{ id: `re_${pi}`, amount: 33333, currency: 'eur', status: 'succeeded' }] } }, old),
      ];
      await db.webhook_events.updateMany({ where: { id: { in: [sale, paid, refund].map(BigInt) } }, data: { status: 'processed' } });
      await expect(processEvent(db, handler, BigInt(sale))).rejects.toThrow('counts as processed');
      expect(await processOffer(db, handler, row.id)).toEqual([`checkout.session.completed (${sale})`, `payment_intent.succeeded (${paid})`, `charge.refunded (${refund})`]);
      expect((await settled(pi)).status).toBe('refunded');
      expect((await db.sell_now_offers.findUnique({ where: { id: row.id } }))!.status).toBe(status);
      // a second time changes nothing
      await processOffer(db, handler, row.id);
      expect(await db.refunds.count({ where: { stripe_refund_id: `re_${pi}` } })).toBe(1);
      expect(await db.webhook_events.count({ where: { id: { in: [sale, paid, refund].map(BigInt) }, status: 'processed', error: null } })).toBe(3);
    }
  });

  it('a stored event: nothing that takes money, nothing that is not there, and a failure stays visible', async () => {
    const takes = await store('payment_intent.amount_capturable_updated', { id: `pi_${P}_x` });
    await expect(processEvent(db, handler, BigInt(takes))).rejects.toThrow('would take the money');
    expect(capture).not.toHaveBeenCalled();
    await expect(processEvent(db, handler, 999_999_999n)).rejects.toThrow('There is no event');
    await expect(processOffer(db, handler, (await offer('paid')).row.id)).rejects.toThrow('No stored event says');
    const { row, session } = await offer('rejected');
    await store('checkout.session.completed', session);
    await expect(processOffer(db, handler, row.id)).rejects.toThrow('nothing was written');
    const unknown = await store('payment_intent.succeeded', { id: `pi_${P}_unknown` });
    await expect(processEvent(db, handler, BigInt(unknown))).rejects.toThrow('nothing was written');
    const later = await store('checkout.session.completed', { ...session, payment_status: 'unpaid' });
    expect(await processEvent(db, handler, BigInt(later))).toEqual([`checkout.session.completed (${later}), which says that the money has not come`]);
    const lost = await store('charge.refunded', { id: 'ch_lost', payment_intent: `pi_${P}_lost`, refunds: { data: [{ id: 're_lost', amount: 1, currency: 'eur', status: 'succeeded' }] } }, { created: 1_700_000_000 });
    await expect(processEvent(db, handler, BigInt(lost))).rejects.toThrow(`pi_${P}_lost`);
    expect((await db.webhook_events.findUnique({ where: { id: BigInt(lost) } }))!.status).toBe('failed');
  });

  // ── after a restore ────────────────────────────────────────────────────────

  const DAY = 86_400;
  const nowSeconds = () => Math.floor(Date.now() / 1000);
  const site = 'https://site.test';
  /** An event, three days old. Each one is a second newer than the one before. */
  const past = (type: string, object: object, later = ++n) => ({ id: `evt_${P}_${++n}`, type, created: nowSeconds() - 3 * DAY + later, data: { object } });
  /** Stripe as this command asks it. */
  function atStripe(events: ReturnType<typeof past>[], more: { transfers?: object[]; intents?: Record<string, { status: string; amountCents: number }> } = {}) {
    const asked: unknown[] = [];
    const stripe = {
      enabled: true, asked,
      async *events(types: readonly string[], since: Date) { asked.push(types, since); yield* [...events].sort((a, b) => b.created - a.created); },
      async *transfers() { yield* more.transfers ?? []; },
      retrievePaymentIntent: async (id: string) => ({ createdAt: new Date(), ...more.intents![id] }),
      cancelPaymentIntent: jest.fn(async () => undefined), capturePaymentIntent: capture,
    } as any;
    return { stripe, run: () => missedEvents(db, stripe, handler, new SettleAuctionService(db, takesNothing(stripe) as any, writer)) };
  }
  const page = (session: object) => ({ currency: 'eur', ...session, created: nowSeconds() - 3 * DAY, success_url: `${site}/offers?payment=success` });
  const offerOf = (id: bigint) => db.sell_now_offers.findUniqueOrThrow({ where: { id } });

  it('a payment in the account of somebody else, or in another currency, pays for nothing here', async () => {
    const { row, pi, session } = await offer();
    const count = () => db.settlements.count({ where: { stripe_payment_intent_id: pi } });
    await db.webhook_events.create({ data: { stripe_event_id: `evt_${P}_foreign`, type: 'checkout.session.completed', status: 'received', payload: JSON.stringify({ id: `evt_${P}_foreign`, type: 'checkout.session.completed', account: 'acct_other', data: { object: session } }) } });
    const { id } = await db.webhook_events.findUniqueOrThrow({ where: { stripe_event_id: `evt_${P}_foreign` } });
    await handler.processWebhookEvent(Number(id));
    expect([await count(), (await offerOf(row.id)).status]).toEqual([0, 'accepted']);
    await expect(deliver('checkout.session.completed', { ...session, currency: 'huf' })).rejects.toThrow('expected EUR');
    expect([await count(), (await offerOf(row.id)).status]).toEqual([0, 'accepted']);
  });

  it('a book whose whole price is given back cannot be downloaded any more', async () => {
    const { row, pi, session } = await purchase([[artist, 10_000]], 1200); // without tax: the settlement does not have it
    await deliver('checkout.session.completed', session);
    const access = async () => (await db.book_entitlements.findFirstOrThrow({ where: { book_purchase_id: row.id } })).revoked_at;
    const back = (refunds: [string, number][]) => deliver('charge.refunded', { id: `ch_${pi}`, payment_intent: pi, refunds: { data: refunds.map(([key, amount]) => ({ id: `re_${pi}_${key}`, amount, currency: 'eur', status: 'succeeded' })) } });
    await back([['a', 200]]);
    expect(await access()).toBeNull(); // a part only
    await back([['a', 200], ['b', 1000]]);
    expect(await access()).not.toBeNull();
  });

  it('somebody who paid twice for a book gets one payment back and keeps the book', async () => {
    const first = await purchase([[artist, 10_000]], 1200);
    await deliver('checkout.session.completed', first.session);
    const again = await db.book_purchases.create({ data: { ...first.row, id: undefined, idempotency_key: `${first.row.idempotency_key}-2`, stripe_checkout_session_id: `${first.session.id}_2` } as any });
    const pi = `${first.pi}_2`;
    await deliver('checkout.session.completed', { ...first.session, id: `${first.session.id}_2`, payment_intent: pi, metadata: { book_purchase_id: String(again.id) } });
    const back = (payment: string) => deliver('charge.refunded', { id: `ch_${payment}`, payment_intent: payment, refunds: { data: [{ id: `re_${payment}`, amount: 1200, currency: 'eur', status: 'succeeded' }] } });
    const access = () => db.book_entitlements.findFirstOrThrow({ where: { user_id: buyer, book_id: first.row.book_id } });
    expect(await access()).toMatchObject({ book_purchase_id: again.id });
    await back(pi);
    expect(await access()).toMatchObject({ book_purchase_id: first.row.id, revoked_at: null });
    await back(first.pi);
    expect((await access()).revoked_at).not.toBeNull();
  });

  it('two payment pages of one book purchase: the second payment is not lost without a word', async () => {
    const { session, pi } = await purchase([[artist, 10_000]], 1200);
    await deliver('checkout.session.completed', session);
    expect((await settled(pi)).status).toBe('completed');
    await expect(deliver('checkout.session.completed', { ...session, id: `${session.id}_b`, payment_intent: `${pi}_b` })).rejects.toThrow('paid a second time');
    await deliver('checkout.session.completed', session); // the same payment once more
  });

  it('a book whose payment is disputed at the bank cannot be downloaded, unless we gave it as well', async () => {
    const { row, pi, session } = await purchase([[artist, 10_000]], 1200);
    await deliver('checkout.session.completed', session);
    await db.book_files.create({ data: { book_id: row.book_id, type: 'full', status: 'published', version: 1, path: `x/${pi}`, filename: 'x.pdf', mime: 'application/pdf', size_bytes: 1n, sha256: 'a'.repeat(64), uploaded_by: artist } as any });
    const library = new LibraryService(db, { presignDownload: async () => 'https://files.test/x' } as any, {} as any);
    const open = () => library.bookDownloadUrl(String(row.book_id), Number(buyer));
    expect((await open()).url).toBe('https://files.test/x');
    await deliver('charge.dispute.created', { id: `du_${pi}`, payment_intent: pi, amount: 1200, currency: 'eur', status: 'needs_response' }, { created: 1_780_000_000 });
    await expect(open()).rejects.toThrow('disputes this payment');
    await library.grantAccess(String(row.book_id), Number(buyer));
    expect((await open()).url).toBe('https://files.test/x');
  });

  describe('after a restore', () => {
    const before = process.env.APP_URL;
    beforeAll(() => { process.env.APP_URL = site; });
    afterAll(() => { if (before === undefined) delete process.env.APP_URL; else process.env.APP_URL = before; });

    it('processes what Stripe knows and the backup does not', async () => {
      // The offer was accepted before the backup. The page on which it was paid is newer.
      const sold = await offer('accepted', { stripe_checkout_session_id: null });
      const book = await purchase([[artist, 10_000]], 1001, { stripe_checkout_session_id: `cs_${P}_older` });
      const known = await offer(); const stored = past('checkout.session.completed', page(known.session));
      await db.webhook_events.create({ data: { stripe_event_id: stored.id, type: stored.type, payload: '{}', status: 'processed' } });
      // A run before this one has stored the event and then stopped.
      const halfway = await offer(); const begun = past('checkout.session.completed', page(halfway.session));
      await db.webhook_events.create({ data: { stripe_event_id: begun.id, type: begun.type, payload: JSON.stringify(begun), status: 'received' } });
      const events = [
        past('charge.refunded', { id: `ch_${sold.pi}`, payment_intent: sold.pi, refunded: true, refunds: { data: [{ id: `re_${sold.pi}`, amount: 33333, currency: 'eur', status: 'succeeded' }] } }, -10), // it seems older than its sale
        past('checkout.session.completed', page(sold.session)), past('payment_intent.succeeded', { id: sold.pi }),
        past('checkout.session.completed', page(book.session)), stored, begun,
        past('payment_intent.amount_capturable_updated', { id: `pi_${P}_bid_lost`, metadata: { site } }), past('payment_intent.amount_capturable_updated', { id: `pi_${P}_bid_lost`, metadata: { site } }),
        past('payment_intent.amount_capturable_updated', { id: `pi_${P}_elsewhere`, metadata: { site: 'https://another.test' } }),
      ];
      const { stripe, run } = atStripe(events);
      expect(await run()).toMatchObject({ processed: 5, open: [], lostBids: 1, found: 0, stopped: 0 });
      expect(stripe.asked[0]).toEqual(HANDLED_EVENTS);
      expect((await settled(sold.pi)).status).toBe('refunded');
      expect((await settled(book.pi)).gross_cents).toBe(1001);
      expect((await settled(halfway.pi)).status).toBe('completed');
      expect((await offerOf(sold.row.id)).status).toBe('paid');
      expect(await db.settlements.count({ where: { stripe_payment_intent_id: known.pi } })).toBe(0); // its event was processed already
      expect(capture).not.toHaveBeenCalled();
      // A second time there is nothing new, except the bid: nothing is stored about it.
      expect(await run()).toMatchObject({ processed: 0, open: [], lostBids: 1 });
      // An event that cannot be processed stays visible, also the next time.
      events.push(past('charge.refunded', { id: 'ch_x', payment_intent: `pi_${P}_nobody`, refunds: { data: [{ id: `re_${P}_x`, amount: 1, currency: 'eur', status: 'succeeded' }] } }));
      for (let time = 0; time < 2; time++) {
        const { processed, open } = await run();
        expect([processed, open.length]).toEqual([0, 1]);
        expect((await db.webhook_events.findUnique({ where: { id: open[0]! } }))!.error).toContain(`pi_${P}_nobody`);
      }
    });

    it('takes a work off sale when its sale is lost, and names the payment', async () => {
      const lost = async (key: string, refunded = false, success = `${site}/offers`) => {
        const { id } = await lot();
        const [pi, metadata] = [`pi_${P}_${key}`, { sell_now_offer_id: '999999999999' }];
        return { id, pi, events: [
          past('payment_intent.succeeded', { id: pi, metadata: { ...metadata, art_lot_id: String(id) } }),
          past('checkout.session.completed', { ...page({ id: `cs_${P}_${key}`, payment_intent: pi, payment_status: 'paid', amount_total: 700, metadata }), success_url: success }),
          ...(refunded ? [past('charge.refunded', { id: `ch_${pi}`, payment_intent: pi, refunded: true, refunds: { data: [] } })] : []),
        ] };
      };
      const [gone, back, elsewhere] = [await lost('gone'), await lost('back', true), await lost('other_site', false, 'https://another.test/offers')];
      // Here the buyer still waits for an answer. In the lost hours the seller has accepted, and the buyer has paid.
      const waits = await offer('submitted', { stripe_checkout_session_id: null });
      // The same number and the same price, but this offer is newer than the page: the page was of a lost one.
      const newer = await offer('accepted', { stripe_checkout_session_id: null, created_at: new Date() });
      const { run } = atStripe([...gone.events, ...back.events, ...elsewhere.events, ...[waits, newer].map(({ session }) => past('checkout.session.completed', page(session)))]);
      const { unknown } = await run();
      expect(unknown.map(({ payment, lot: number, outcome }) => [payment, number, outcome])).toEqual([
        [gone.pi, gone.id, 'off sale'], [waits.pi, waits.row.art_lot_id, 'off sale'], [newer.pi, newer.row.art_lot_id, 'off sale'],
      ]);
      const status = async (id: bigint) => (await db.art_lots.findUniqueOrThrow({ where: { id } })).status;
      expect([await status(gone.id), await status(back.id), await status(elsewhere.id)]).toEqual(['approved', 'active', 'active']);
      expect((await offerOf(newer.row.id))).toMatchObject({ status: 'accepted', stripe_checkout_session_id: null });
      expect((await run()).unknown.map(({ outcome }) => outcome)).toEqual(['not for sale', 'not for sale', 'not for sale']);
    });

    it('a page that is paid only after the restore finds its sale', async () => {
      const old = new Date(Date.now() - 5 * DAY * 1000);
      const [fits, price, late] = [
        await offer('accepted', { stripe_checkout_session_id: null, created_at: old }), await offer('accepted', { stripe_checkout_session_id: null, agreed_price_cents: 5n, created_at: old }),
        await offer('accepted', { stripe_checkout_session_id: null, created_at: new Date() }),
      ];
      const book = await purchase([[artist, 10_000]], 1001, { stripe_checkout_session_id: null });
      for (const { session } of [fits, price, late, book]) await deliver('checkout.session.completed', page(session));
      expect((await settled(fits.pi)).gross_cents).toBe(33333);
      expect((await settled(book.pi)).gross_cents).toBe(1001);
      for (const { pi } of [price, late]) expect(await db.settlements.count({ where: { stripe_payment_intent_id: pi } })).toBe(0);
      // A debit that is on its way: nobody may open a second page meanwhile.
      const debit = await offer('accepted', { stripe_checkout_session_id: null });
      await deliver('checkout.session.completed', page({ ...debit.session, payment_status: 'unpaid' }));
      expect(await offerOf(debit.row.id)).toMatchObject({ status: 'accepted', stripe_checkout_session_id: debit.session.id });
    });

    it('a transfer that was sent already is found and not sent again', async () => {
      const { pi, session } = await offer();
      await deliver('checkout.session.completed', session);
      const { settlement_lines: of } = await settled(pi);
      await db.transfer_outbox.deleteMany({ where: { settlement_line_id: { in: of.map(({ id }) => id) } } });
      const row = (k: number, data: object = {}) => db.transfer_outbox.create({ data: { settlement_line_id: of[k % 3]!.id, stripe_account_id: `acct_${P}`, amount_cents: 1000 + k, stripe_idempotency_key: `${P}-${k}`, status: 'pending', ...data } as any });
      const [own, similar, free, tried] = [await row(0), await row(1), await row(2), await row(3, { attempt: 2 })];
      const sent = (amountCents: number, outboxId: string, externalRef: string | null) => ({ id: `tr_${amountCents}`, amountCents, currency: 'EUR', destination: `acct_${P}`, outboxId, externalRef });
      const transfers = [sent(1000, String(own.id), `to-${own.id}-1`), sent(1001, '999999999999', 'to-999999999999-1'), sent(1003, '999999999998', 'to-999999999998-1')];
      const now = new Date(Math.floor(Date.now() / 1000) * 1000);
      expect(await findTransfers(db, transfers, now)).toEqual({ found: 1, stopped: 1 });
      expect(await findTransfers(db, transfers, now)).toEqual({ found: 0, stopped: 0 });
      const rows = await db.transfer_outbox.findMany({ where: { id: { in: [own, similar, free, tried].map(({ id }) => id) } }, orderBy: { id: 'asc' } });
      expect(rows.map(({ status, attempt, external_ref, next_attempt_at }) => [status, attempt, external_ref, next_attempt_at])).toEqual([
        ['pending', 1, `to-${own.id}-1`, now], ['failed', 1, null, null], ['pending', 0, null, null], ['pending', 2, null, null],
      ]);
      expect(rows[1]!.last_error).toContain('tr_1001');
      // The refund came after the transfer, so the share has to be taken back and is not only canceled.
      await atStripe([past('charge.refunded', { id: `ch_${pi}`, payment_intent: pi, refunded: true, refunds: { data: [{ id: `re_${pi}`, amount: 33333, currency: 'eur', status: 'succeeded' }] } })], { transfers }).run();
      expect((await settled(pi)).settlement_lines.map(({ status }) => status)).toEqual(['reversal_pending', 'reversal_pending', 'canceled']);
    });

    /** An auction with one lot and the bids on it, the highest first. */
    async function auction(key: string, ends: number, status: string, item: string, bids: object[] = []) {
      const { id } = await db.auction.create({ data: { title: 'x', slug: `${P}-restore-${key}`, status, starts_at: new Date(Date.now() - 9 * 3_600_000), ends_at: new Date(Date.now() + ends * 3_600_000) } as any });
      const made = await db.auctionItem.create({ data: { auction_id: id, art_lot_id: (await lot()).id, lot_number: 1, status: item } as any });
      const given = [];
      for (const bid of bids) given.push(await db.bid.create({ data: { auction_item_id: made.id, user_id: buyer, ...bid } as any }));
      if (item === 'sold') await db.auctionItem.update({ where: { id: made.id }, data: { winning_bid_id: given[0]!.id, winner_user_id: buyer, fulfillment_status: 'awaiting_payment' } });
      return { id, item: made.id, lot: made.art_lot_id, bids: given };
    }

    it('a winner who has reserved the money again is not asked once more, and money that was taken is written down', async () => {
      const expired = { amount_cents: 15_000n, status: 'won', payment_status: 'authorization_expired' };
      const [taken, waits] = [await auction('taken', -5, 'closed', 'sold', [{ ...expired, stripe_payment_intent_id: `pi_${P}_old1` }]), await auction('waits', -5, 'closed', 'sold', [{ ...expired, stripe_payment_intent_id: `pi_${P}_old2` }])];
      const renewed = ({ id, item, bids: [bid] }: typeof taken, pi: string) => ({ id: pi, amount: 15_000, amount_received: 15_000, currency: 'eur', metadata: { bid_id: String(bid!.id), auction_item_id: String(item), auction_id: String(id), re_authorization: 'true', site } });
      const [first, second] = [renewed(taken, `pi_${P}_new1`), renewed(waits, `pi_${P}_new2`)];
      capture.mockResolvedValue({ amount_received: 15_000 });
      const { run } = atStripe([past('payment_intent.amount_capturable_updated', first), past('payment_intent.succeeded', first, 5), past('payment_intent.amount_capturable_updated', second)], {
        intents: { [first.id]: { status: 'succeeded', amountCents: 15_000 }, [second.id]: { status: 'requires_capture', amountCents: 15_000 } },
      });
      for (let time = 0; time < 2; time++) expect(await run()).toMatchObject({ open: [], unknown: [], lostBids: 0 });
      expect((await settled(first.id)).gross_cents).toBe(15_000);
      const bid = (of: typeof taken) => db.bid.findUniqueOrThrow({ where: { id: of.bids[0]!.id } });
      expect(await bid(taken)).toMatchObject({ stripe_payment_intent_id: first.id, payment_status: 'captured' });
      expect(await bid(waits)).toMatchObject({ stripe_payment_intent_id: second.id, payment_status: 'authorized' });
      expect(capture.mock.calls).toEqual([[first.id, 15_000]]); // only what Stripe had taken before
    });

    it('a lot that somebody has paid for goes to nobody else, and its auction gets no new end', async () => {
      const bid = (pi: string, amount: bigint) => ({ amount_cents: amount, status: 'accepted', stripe_payment_intent_id: `pi_${P}_${pi}` });
      const [leads, lost, over, runs, closed] = [
        await auction('leads', -1, 'live', 'open', [bid('leads', 900n)]), await auction('lost', -1, 'live', 'open', [bid('loser', 500n)]),
        await auction('over', -1, 'live', 'open'), await auction('runs', 5, 'live', 'open'), await auction('closed', -1, 'closed', 'passed'),
      ];
      const payment = (pi: string, of: typeof leads) => past('payment_intent.succeeded', { id: `pi_${P}_${pi}`, amount: 900, amount_received: 900, currency: 'eur', metadata: { auction_item_id: String(of.item), auction_id: String(of.id), site } });
      const { stripe, run } = atStripe([payment('leads', leads), payment('winner', lost)]);
      const { unknown, ended } = await run();
      expect(unknown.map(({ payment: pi, lot: number, outcome }) => [pi, number, outcome])).toEqual([[`pi_${P}_leads`, leads.lot, 'leads'], [`pi_${P}_winner`, lost.lot, 'off sale']]);
      expect([...ended]).toEqual([leads.id, lost.id]);
      expect(await db.auctionItem.findUnique({ where: { id: lost.item } })).toMatchObject({ status: 'canceled' });
      expect(await db.bid.findUnique({ where: { id: lost.bids[0]!.id } })).toMatchObject({ status: 'outbid' });
      expect(stripe.cancelPaymentIntent.mock.calls).toEqual([[`pi_${P}_loser`]]);

      const all = [leads, lost, over, runs, closed].map(({ id }) => id);
      const mine = async (until?: Date) => (await runningAuctions(db, until, ended)).filter(({ id }) => all.includes(id));
      expect(await mine()).toEqual([{ id: leads.id, over: true, lots: 1 }, { id: over.id, over: true, lots: 1 }, { id: runs.id, over: false, lots: 1 }]);
      const until = new Date(Math.floor(Date.now() / 1000) * 1000 + 2 * 3_600_000);
      expect((await mine(until)).map((one) => one.over)).toEqual([true, false, false]);
      const ends = (await db.auction.findMany({ where: { id: { in: [over.id, runs.id, closed.id] } }, orderBy: { id: 'asc' } })).map(({ ends_at }) => ends_at.getTime());
      expect([ends[0] === until.getTime(), ends[1]! > until.getTime(), ends[2]! < Date.now()]).toEqual([true, true, true]); // nobody gets less time
    });

    it('numbers are not given twice, also after a second restore', async () => {
      const first = (await offer()).row.id;
      for (const more of [10_000n, 20_000n]) {
        expect(await skipNumbers(db, ['sell_now_offers', 'migrations'])).toBe(1); // `migrations` has small numbers
        if (more === 20_000n) expect((await offer()).row.id).toBeGreaterThan(first + more);
      }
    });
  });

  it('after a restore: the moment has to be one, and every event of the handler is asked for', () => {
    expect(untilOf(undefined)).toBeUndefined();
    expect(untilOf('2099-01-05T18:00:00Z')).toEqual(new Date('2099-01-05T18:00:00Z'));
    for (const wrong of ['2099-01-05', '2099-01-05T18:00', 'tomorrow', '2020-01-05T18:00:00Z', '2099-13-05T18:00:00Z']) expect(() => untilOf(wrong)).toThrow('--auctions-until');
    const cases = [...readFileSync('src/settlement/webhook-handler.service.ts', 'utf8').matchAll(/^ {6}case '([a-z_.]+)':/gm)].map(([, type]) => type);
    expect([...HANDLED_EVENTS].sort()).toEqual(cases.sort());
  });

  it('sell-now: money that came days after the checkout gives the settlement', async () => {
    const { row, session, pi } = await offer('paid');
    await db.sell_now_offers.update({ where: { id: row.id }, data: { stripe_payment_intent_id: pi } });
    await store('checkout.session.completed', { ...session, payment_status: 'unpaid' });
    await expect(processOffer(db, handler, row.id)).rejects.toThrow('No stored event says');
    const paid = await store('payment_intent.succeeded', { id: pi, amount_received: 33333, currency: 'eur' });
    expect(await processOffer(db, handler, row.id)).toEqual([`payment_intent.succeeded (${paid})`]);
    expect((await settled(pi)).status).toBe('completed');
    await deliver('payment_intent.succeeded', { id: pi, amount_received: 33333, currency: 'eur' });
    await settled(pi);
  });

  it('a refund that waited is booked when Stripe says that it is over', async () => {
    const { session, pi } = await offer();
    await deliver('checkout.session.completed', session);
    const refund = (status: string) => ({ id: `re_${pi}`, amount: 33333, currency: 'eur', status });
    const back = await store('charge.refunded', { id: `ch_${pi}`, payment_intent: pi, refunds: { data: [refund('pending')] } });
    listRefunds.mockResolvedValueOnce([refund('pending')]);
    await processEvent(db, handler, BigInt(back));
    expect((await settled(pi)).status).toBe('completed');
    listRefunds.mockResolvedValueOnce([refund('succeeded')]);
    await processEvent(db, handler, BigInt(back), true);
    expect((await settled(pi)).status).toBe('refunded');
    expect(listRefunds).toHaveBeenLastCalledWith(`ch_${pi}`);
  });

  it('a stored event that fails again stays as finished as it was', async () => {
    const { row, session, pi } = await offer('paid', { currency: 'BGN' });
    const id = await store('checkout.session.completed', session);
    await db.webhook_events.update({ where: { id: BigInt(id) }, data: { status: 'processed' } });
    await expect(processOffer(db, handler, row.id)).rejects.toThrow('EUR');
    expect(await db.webhook_events.findUnique({ where: { id: BigInt(id) } })).toMatchObject({ status: 'processed', error: expect.stringContaining('EUR') });
    expect(await db.settlements.count({ where: { stripe_payment_intent_id: pi } })).toBe(0);
  });

  it('book: its payment event books the sale, then the refund that came later', async () => {
    const { row, pi } = await purchase([]);
    await db.book_purchases.update({ where: { id: row.id }, data: { stripe_payment_intent_id: pi } });
    const paid = await store('payment_intent.succeeded', { id: pi, amount_received: 1200, currency: 'eur' });
    const back = await store('charge.refunded', { id: `ch_${pi}`, payment_intent: pi, refunds: { data: [{ id: `re_${pi}`, amount: 1001, currency: 'eur', status: 'succeeded' }] } });
    await db.webhook_events.update({ where: { id: BigInt(back) }, data: { status: 'processed' } });
    expect(await processEvent(db, handler, BigInt(paid))).toEqual([`payment_intent.succeeded (${paid})`, `charge.refunded (${back})`]);
    expect((await settled(pi)).status).toBe('refunded');
  });

  it('sell-now: a different amount books nothing and the event can be retried', async () => {
    const { row, session, pi } = await offer();
    const id = await store('checkout.session.completed', { ...session, amount_total: 100 });
    await expect(handler.processWebhookEvent(id)).rejects.toThrow('expected 33333 cents');
    expect(await db.settlements.count({ where: { stripe_payment_intent_id: pi } })).toBe(0);
    expect((await db.sell_now_offers.findUnique({ where: { id: row.id } }))!.status).toBe('accepted');
    expect((await db.webhook_events.findUnique({ where: { id: BigInt(id) } }))!.status).toBe('received');
  });

  it('sell-now: a full refund debits every recipient', async () => {
    const { session, pi } = await offer();
    await deliver('checkout.session.completed', session);
    await deliver('charge.refunded', {
      id: 'ch_1', payment_intent: pi, refunds: { data: [{ id: `re_${pi}`, amount: 33333, currency: 'eur', status: 'succeeded' }] },
    });
    const s = await settled(pi);
    const debits = await db.ledger_entries.aggregate({ _sum: { amount_cents: true }, where: { settlement_id: s.id, type: 'debit' } });
    expect(debits._sum.amount_cents).toBe(33333);
    expect(s.status).toBe('refunded');
  });

  it('one event claimed twice at the same time is processed once', async () => {
    const { row, session } = await offer();
    const id = await store('checkout.session.completed', session);
    const results = await Promise.all([handler.processWebhookEvent(id), handler.processWebhookEvent(id)]);
    expect(results).toContain(true);
    expect(await told(row)).toBe(1);
  });

  // ── books ──────────────────────────────────────────────────────────────────

  it('book: splits split_base, not gross, between co-authors and grants access', async () => {
    const { row, session, pi } = await purchase([[coAuthor, 5000], [artist, 5000]]);
    await deliver('checkout.session.completed', session);

    // base 1001: authors 800, fund 100, ops 101
    expect(lines(await settled(pi))).toEqual([['author', 400, coAuthor], ['author', 400, artist], ['fund', 100, null], ['ops', 101, null]]);
    expect(await db.book_purchases.findUnique({ where: { id: row.id } }))
      .toMatchObject({ status: 'paid', author_bps: 8000, fund_bps: 1000, ops_bps: 1000, stripe_payment_intent_id: pi });
    expect(await db.book_entitlements.findFirst({ where: { book_purchase_id: row.id } }))
      .toMatchObject({ user_id: buyer, source: 'paid', revoked_at: null });
  });

  it('book: the rounding cent goes to the first author by position, not by lowest id', async () => {
    expect(coAuthor > artist).toBe(true);
    const { session, pi } = await purchase([[coAuthor, 5000], [artist, 5000]], 1002); // author pool 801
    await deliver('checkout.session.completed', session);
    expect(lines(await settled(pi)).slice(0, 2)).toEqual([['author', 401, coAuthor], ['author', 400, artist]]);
  });

  it('book: payment_intent.succeeded before the session, then after it, settles once', async () => {
    const { session, pi } = await purchase([]);
    const succeeded = { id: pi, amount: 1200, amount_received: 1200, currency: 'eur' };
    await deliver('payment_intent.succeeded', succeeded); // purchase not linked to the PI yet
    await deliver('checkout.session.completed', session);
    await deliver('payment_intent.succeeded', succeeded);
    expect(lines(await settled(pi))[0]).toEqual(['author', 800, artist]); // no authors: the owner
  });

  it('book: buying again after a refund restores the revoked access', async () => {
    const first = await purchase([]);
    await deliver('checkout.session.completed', first.session);
    await db.book_entitlements.updateMany({ where: { book_purchase_id: first.row.id }, data: { revoked_at: new Date() } });

    const second = await purchase([], 1001, { book_id: first.row.book_id });
    await deliver('checkout.session.completed', second.session);
    expect(await db.book_entitlements.findMany({ where: { user_id: buyer, book_id: first.row.book_id } }))
      .toEqual([expect.objectContaining({ revoked_at: null, book_purchase_id: second.row.id })]);
  });

  it('book: an unknown split profile grants nothing', async () => {
    const { row, session } = await purchase([], 1001, { profile_key: 'book_default' });
    await expect(deliver('checkout.session.completed', session)).rejects.toThrow('Unknown split profile');
    expect((await db.book_purchases.findUnique({ where: { id: row.id } }))!.status).toBe('pending');
    expect(await db.book_entitlements.count({ where: { book_purchase_id: row.id } })).toBe(0);
  });

  // ── auctions ───────────────────────────────────────────────────────────────

  async function soldAuction(bids: { cents: number; payment?: string }[]) {
    const k = ++n;
    const auction = await db.auction.create({
      data: { title: 'Pay auction', slug: `${P}-auction-${k}`, starts_at: new Date(), ends_at: new Date(), status: 'closed' },
    });
    const items: { id: bigint; pi: string }[] = [];
    for (const [i, b] of bids.entries()) {
      const pi = `pi_${P}_${k}_${i}`;
      const item = await db.auctionItem.create({
        data: { auction_id: auction.id, art_lot_id: (await lot('sold')).id, lot_number: i + 1, status: 'sold',
                fulfillment_status: 'awaiting_payment', payment_deadline: new Date() },
      });
      const bid = await db.bid.create({
        data: { auction_item_id: item.id, user_id: buyer, amount_cents: BigInt(b.cents), status: 'won',
                stripe_payment_intent_id: pi, payment_status: (b.payment ?? 'authorized') as any },
      });
      await db.auctionItem.update({ where: { id: item.id }, data: { winning_bid_id: bid.id } });
      items.push({ id: item.id, pi });
    }
    return { auction, items };
  }
  const capturable = (pi: string) => deliver('payment_intent.amount_capturable_updated', { id: pi });

  it('auction: captures and settles every sold lot; a second event captures nothing', async () => {
    const { auction, items } = await soldAuction([{ cents: 10001 }, { cents: 20000 }]);
    capture.mockImplementation(async (_pi, amount) => ({ amount_received: amount })); // not more than the bid, also if the card has reserved more

    await capturable(items[0].pi);
    await capturable(items[1].pi);

    expect(capture).toHaveBeenCalledTimes(2);
    const s = await settled(items[0].pi);
    expect(s).toMatchObject({ auction_id: auction.id, status: 'completed' });
    expect(lines(s)).toEqual([['artist', 4500, artist], ['fund', 4500, null], ['ops', 1001, null]]);
    await settled(items[1].pi);
    expect(await db.auctionItem.findUnique({ where: { id: items[0].id } }))
      .toMatchObject({ status: 'sold', fulfillment_status: 'paid', payment_deadline: null });
    expect(await db.bid.count({ where: { payment_status: 'captured', stripe_payment_intent_id: { in: items.map((i) => i.pi) } } })).toBe(2);
  });

  it('auction: a failed capture does not block other lots and is retried', async () => {
    const { items } = await soldAuction([{ cents: 5000 }, { cents: 6000 }]);
    capture.mockImplementation(async (pi) => {
      if (pi === items[0].pi) throw new Error('card declined');
      return { amount_received: 6000 };
    });
    const id = await store('payment_intent.amount_capturable_updated', { id: items[1].pi });
    await expect(handler.processWebhookEvent(id)).rejects.toThrow('card declined');
    await settled(items[1].pi);
    expect(await db.settlements.count({ where: { stripe_payment_intent_id: items[0].pi } })).toBe(0);

    capture.mockReset().mockResolvedValueOnce({ amount_received: 5000 });
    expect(await handler.processWebhookEvent(id)).toBe(true);
    await settled(items[0].pi);
  });

  it('auction: an expired authorization is not captured', async () => {
    const { items } = await soldAuction([{ cents: 5000, payment: 'authorization_expired' }]);
    await capturable(items[0].pi);
    expect(capture).not.toHaveBeenCalled();
  });

  // ── disputes at the bank ───────────────────────────────────────────────────

  it('a payment disputed at the bank stops the sale until we win, whatever the order of the events', async () => {
    const { row, pi, session } = await offer();
    const paid = () => db.payment_disputes.findMany({ where: { stripe_payment_intent_id: pi } });
    const tell = (type: string, status: string, created: number, id = `du_${pi}`) => deliver(`charge.dispute.${type}`, {
      id, payment_intent: pi, amount: 33333, currency: 'eur', reason: 'fraudulent', status, evidence_details: { due_by: 1790000000 },
    }, { created: 1_780_000_000 + created });
    const allowed = () => assertNotRefunded(db, pi);

    await tell('created', 'needs_response', 1000); // before the sale is booked
    await deliver('checkout.session.completed', session);
    expect((await offerOf(row.id)).status).toBe('paid');
    expect(await paid()).toMatchObject([{ status: 'needs_response', amount_cents: 33333n, currency: 'EUR', reason: 'fraudulent', evidence_due_by: new Date(1790000000 * 1000) }]);
    await expect(allowed()).rejects.toThrow('disputes this payment');
    await tell('updated', 'under_review', 3000);
    await tell('updated', 'needs_response', 2000); // late
    expect(await paid()).toMatchObject([{ status: 'under_review' }]);

    await tell('closed', 'won', 4000);
    await tell('funds_reinstated', 'under_review', 5000); // never back from the end
    expect(await paid()).toMatchObject([{ status: 'won' }]);
    await allowed();

    await tell('closed', 'lost', 6000, `du_${pi}_2`);
    await expect(allowed()).rejects.toThrow('disputes this payment');
    // The books stay as they are: who bears the loss is for a person to decide.
    expect((await settled(pi)).status).toBe('completed');
    expect(await db.refunds.count({ where: { settlements: { stripe_payment_intent_id: pi } } })).toBe(0);
  });

  // ── payouts ────────────────────────────────────────────────────────────────

  it('payout: recorded once; failed replaces paid, paid never replaces failed; no ledger entry', async () => {
    const before = await db.ledger_entries.count();
    const payout = { id: `po_${P}_1`, amount: 12345, currency: 'eur', arrival_date: 1790000000 };
    const account = { account: 'acct_1' };
    const row = () => db.connected_account_payouts.findMany({ where: { stripe_payout_id: payout.id } });

    await deliver('payout.paid', payout, account);
    await deliver('payout.paid', payout, account);
    expect(await row()).toEqual([expect.objectContaining({
      status: 'paid', amount_cents: 12345n, currency: 'EUR', stripe_account_id: 'acct_1', arrival_date: new Date(1790000000 * 1000),
    })]);

    await deliver('payout.failed', { ...payout, failure_code: 'account_closed' }, account);
    await deliver('payout.paid', payout, account);
    expect(await row()).toEqual([expect.objectContaining({ status: 'failed', failure_code: 'account_closed' })]);
    expect(await db.ledger_entries.count()).toBe(before);
  });
});
