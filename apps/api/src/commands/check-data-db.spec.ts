import type { Prisma, PrismaClient } from '@prisma/client';
import { PrismaService } from '../prisma.service';
import { type Finding, checkData, readOnlyClient } from './check-data';

const describeDb = process.env.DATABASE_URL ? describe : describe.skip;
const P = 'checkdata';

describeDb('check-data on MariaDB', () => {
  let db: PrismaService; let reader: PrismaClient;
  beforeAll(async () => {
    db = new PrismaService();
    const [{ name }] = await db.$queryRaw<{ name: string }[]>`SELECT DATABASE() AS name`;
    if (name !== 'arteuction_test') throw new Error(`Refusing to write to database "${name}"`);
    reader = readOnlyClient(process.env.DATABASE_URL!);
  });
  afterAll(() => Promise.all([db.$disconnect(), reader.$disconnect()]));

  const undo = new Error('undo');
  /** The checks of the last `more` that stop the move. */
  let stopping: string[] = [];
  /** What the check finds more after `change`. Everything is taken back. */
  async function more(change: (tx: Prisma.TransactionClient) => Promise<unknown>): Promise<Record<string, number>> {
    const count = (findings: Finding[]) => new Map(findings.map((one) => [one.check, one.count]));
    let found: Record<string, number> = {};
    await expect(db.$transaction(async (tx) => {
      const before = count(await checkData(tx));
      await tx.$executeRaw`SET FOREIGN_KEY_CHECKS = 0`;
      try { await change(tx); } finally { await tx.$executeRaw`SET FOREIGN_KEY_CHECKS = 1`; }
      const now = await checkData(tx);
      stopping = now.filter((one) => one.blocks && one.count !== (before.get(one.check) ?? 0)).map((one) => one.check);
      found = Object.fromEntries([...count(now)].map(([check, now]) => [check, now - (before.get(check) ?? 0)] as const).filter(([, difference]) => difference !== 0));
      throw undo;
    }, { timeout: 30_000 })).rejects.toBe(undo);
    return found;
  }

  it('reads with a connection that cannot write', async () => {
    expect(Array.isArray(await checkData(reader))).toBe(true);
    await expect(reader.user.updateMany({ where: { id: 0n }, data: { name: 'x' } })).rejects.toThrow(/read.only/i);
    await expect(reader.$executeRaw`DELETE FROM jobs`).rejects.toThrow(/read.only/i);
  });

  const lot = (data: object = {}) => ({ artwork_id: 1n, sale_mode: 'auction', status: 'approved', ...data }) as any;
  const offer = (data: object) => ({ art_lot_id: 1n, buyer_id: 1n, offered_price_cents: 1n, currency: 'BGN', ...data }) as any;
  const sale = (n: number, gross_cents: number) => ({
    stripe_payment_intent_id: `pi_${P}_${n}`, stripe_event_id: `evt_${P}_s${n}`, gross_cents, profile_key: 'x', profile_version: 1,
    artist_bps: 4500, fund_bps: 4500, ops_bps: 1000, artist_cents: 0, fund_cents: 0, ops_cents: 0,
  }) as any;
  const times = { starts_at: new Date(), ends_at: new Date() };

  it('finds rows that this API refuses', async () => {
    expect(await more(async (tx) => {
      await tx.art_lots.createMany({ data: [
        lot(), lot({ currency: 'BGN' }), lot({ currency: 'eur' }), lot({ currency: 'BGN', status: 'sold' }), lot({ currency: 'BGN', status: 'unsold' }),
        lot({ split_profile_key: 'other' }), lot({ split_profile_key: 'Library_80_10_10' }), lot({ split_profile_key: 'other', status: 'archived' }),
        lot({ split_profile_key: 'library_80_10_10' }), lot({ split_profile_key: 'library_80_10_10', sale_mode: 'sell_now' }), lot({ sale_mode: 'sell_now' }),
      ] });
      await tx.auction.createMany({ data: [
        { title: P, slug: `${P}-1`, currency: 'BGN', status: 'draft', ...times }, { title: P, slug: `${P}-2`, currency: 'BGN', status: 'closed', ...times }, { title: P, slug: `${P}-3`, ...times },
      ] });
      const book = (slug: string, data: object) => ({ title: P, slug: `${P}-${slug}`, owner_id: 1n, status: 'published', currency: 'BGN', price_cents: 500, ...data }) as any;
      await tx.book.createMany({ data: [
        book('1', {}), book('2', { price_cents: 0 }), book('3', { status: 'draft' }), book('4', { currency: 'EUR' }), book('5', { is_free: true }), book('6', { deleted_at: new Date() }),
      ] });
      await tx.sell_now_offers.createMany({ data: [offer({}), offer({ status: 'countered' }), offer({ status: 'accepted' }), offer({ status: 'rejected' }), offer({ currency: 'EUR' })] });
    })).toEqual({
      'lots for sale that are not in EUR': 2, 'lots for sale with an unknown split profile': 2, 'lots with a fixed price or offers, and a split profile for auctions only': 1,
      'auctions to come that are not in EUR': 1, 'books for sale that are not in EUR': 1,
      'offers that wait for an answer and are not in EUR': 2, 'accepted offers that are not in EUR': 1,
    });
  });

  it('finds won lots whose payment would fail', async () => {
    expect(await more(async (tx) => {
      const auction = async (currency: string) => (await tx.auction.create({ data: { title: P, slug: `${P}-${currency}`, currency, status: 'closed', ...times } })).id;
      const [lev, euro] = [await auction('BGN'), await auction('EUR')];
      let n = 0;
      const item = async (auction_id: bigint, status: string, more: { fulfillment_status?: string; profile?: string; reserve?: string } = {}) => {
        const { id: art_lot_id } = await tx.art_lots.create({ data: lot({ status: 'sold', ...(more.profile && { split_profile_key: more.profile }) }) });
        const { id } = await tx.auctionItem.create({ data: { auction_id, art_lot_id, lot_number: ++n, status, fulfillment_status: more.fulfillment_status ?? 'none' } as any });
        if (more.reserve) await tx.reserves.create({ data: { auction_item_id: id, reserve_price_cents: 2n, highest_bid_cents: 1n, status: more.reserve } as any });
      };
      // found
      await item(lev, 'sold', { fulfillment_status: 'awaiting_payment' });
      await item(lev, 'reserve_not_met');
      await item(lev, 'reserve_not_met', { reserve: 'counter_offered' });
      await item(euro, 'sold', { fulfillment_status: 'awaiting_payment', profile: 'other' });
      // over, or possible
      await item(lev, 'sold', { fulfillment_status: 'paid' });
      await item(lev, 'sold', { fulfillment_status: 'payment_failed' });
      await item(lev, 'passed');
      await item(lev, 'open');
      await item(euro, 'open');
      await item(lev, 'reserve_not_met', { reserve: 'declined' });
      await item(euro, 'sold', { fulfillment_status: 'awaiting_payment' });
    })).toEqual({ 'won lots that are not paid and cannot be settled': 4, 'lots that are open for bids and could not be settled': 1, 'lots that are open for bids now': 2 });
  });

  it('finds payments that nobody has written down', async () => {
    expect(await more(async (tx) => {
      const settled = async (n: number, cents: number) => {
        const { id } = await tx.settlements.create({ data: sale(n, cents) });
        await tx.settlement_lines.create({ data: { settlement_id: id, recipient_type: 'fund', amount_cents: cents } as any });
      };
      for (const n of [1, 2, 3]) await settled(n, 100);
      const pi = (n: number) => ({ stripe_payment_intent_id: `pi_${P}_${n}`, currency: 'EUR' });
      await tx.sell_now_offers.createMany({ data: [
        offer({ status: 'paid', ...pi(1) }), offer({ status: 'paid', ...pi(11) }), offer({ status: 'closed', ...pi(13) }), offer({ status: 'delivered', currency: 'EUR' }), offer({ status: 'accepted', ...pi(12) }),
        offer({ status: 'paid', ...pi(14), currency: 'BGN' }), offer({ status: 'paid', ...pi(15), stripe_checkout_session_id: `cs_${P}_15` }),
      ] });
      await tx.sell_now_offers.updateMany({ where: { stripe_payment_intent_id: `pi_${P}_13` }, data: { stripe_checkout_session_id: `cs_${P}_13` } });
      const said = (n: number, type: string, object: object) => ({ stripe_event_id: `evt_${P}_o${n}`, type, payload: JSON.stringify({ data: { object } }), status: 'processed' }) as any;
      await tx.webhook_events.createMany({ data: [
        said(11, 'payment_intent.succeeded', { id: `pi_${P}_11` }), said(14, 'payment_intent.succeeded', { id: `pi_${P}_14` }),
        said(13, 'checkout.session.completed', { id: `cs_${P}_13`, payment_status: 'paid' }), said(15, 'checkout.session.completed', { id: `cs_${P}_15`, payment_status: 'unpaid' }),
      ] });
      const bid = (n: number, payment_status: string) => ({ auction_item_id: 1n, user_id: 1n, amount_cents: 1n, stripe_payment_intent_id: `pi_${P}_${n}`, payment_status }) as any;
      await tx.bid.createMany({ data: [bid(2, 'captured'), bid(21, 'captured'), bid(22, 'authorized'), bid(23, 'canceled')] });
      const purchase = (n: number, status: string) => ({
        buyer_id: 1n, book_id: 1n, status, price_cents: 1, gross_cents: 1, split_base_cents: 1, profile_key: 'x', profile_version: 1, author_bps: 1, fund_bps: 1, ops_bps: 1,
        idempotency_key: `${P}-${n}`, ...pi(n),
      }) as any;
      await tx.book_purchases.createMany({ data: [purchase(3, 'paid'), purchase(31, 'paid'), purchase(32, 'refunded'), purchase(33, 'pending'), purchase(34, 'failed'), { ...purchase(35, 'pending'), stripe_payment_intent_id: null }] });
    })).toEqual({ 'paid offers without a settlement': 2, 'paid bids without a settlement': 1, 'paid books without a settlement': 3, 'offers that count as paid without a payment': 1, 'paid offers without a settlement that no command can write': 2 });
    expect(stopping).toEqual(['paid offers without a settlement']); // the others wait for a decision, and the move does not
  });

  it('finds what Stripe has told and nobody has written down', async () => {
    expect(await more(async (tx) => {
      const settled = async (n: number, refunds: [number, string][] = []) => {
        const { id } = await tx.settlements.create({ data: sale(n, 100) });
        await tx.settlement_lines.create({ data: { settlement_id: id, recipient_type: 'fund', amount_cents: 100 } as any });
        await tx.refunds.createMany({ data: refunds.map(([amount_cents, refund_status], i) => ({ settlement_id: id, stripe_refund_id: `re_${P}_${n}_${i}`, amount_cents, refund_status }) as any) });
      };
      await settled(1); await settled(2, [[60, 'succeeded']]); await settled(3, [[60, 'succeeded'], [40, 'pending']]); await settled(4, [[100, 'failed']]);
      const pi = (n: number) => `pi_${P}_${n}`;
      const offers = [['paid', 5], ['accepted', 6]] as const;
      await tx.sell_now_offers.createMany({ data: offers.map(([status, n]) => offer({ status, currency: 'EUR', stripe_payment_intent_id: pi(n) })) });
      await tx.bid.createMany({ data: [['captured', 7], ['authorization_expired', 8]].map(([payment_status, n]) => ({ auction_item_id: 1n, user_id: 1n, amount_cents: 1n, stripe_payment_intent_id: pi(n as number), payment_status }) as any) });
      let n = 0;
      const event = (type: string, object: object, account: object = {}) => ({ stripe_event_id: `evt_${P}_t${++n}`, type, payload: JSON.stringify({ type, data: { object }, ...account }), status: 'processed' }) as any;
      const paid = (one: number, account?: object) => event('payment_intent.succeeded', { id: pi(one) }, account);
      const back = (one: number, amount_refunded: number, account?: object) => event('charge.refunded', { id: `ch_${one}`, payment_intent: pi(one), amount_refunded }, account);
      await tx.webhook_events.createMany({ data: [
        paid(1), paid(5), paid(7),
        paid(6), paid(8), paid(9), // accepted, expired, unknown
        paid(10, { account: 'acct_1' }), paid(11, { account: null }), // the second one is ours
        back(1, 100), back(2, 100), // found
        back(2, 60), back(3, 60), back(3, 100), back(4, 100), back(9, 100), back(1, 100, { account: 'acct_1' }),
        event('charge.refunded', { id: 'ch_x', payment_intent: null, amount_refunded: 5 }),
      ] });
    })).toEqual({
      'paid offers without a settlement': 1, 'paid bids without a settlement': 1,
      'events about a payment that belongs to no paid sale': 4, 'events about a refund that is not written down': 2,
    });
  });

  it('finds work that Laravel has not finished', async () => {
    expect(await more(async (tx) => {
      await tx.jobs.create({ data: { queue: 'default', payload: '{}', attempts: 0, available_at: 1, created_at: 1 } });
      const transfer = (n: number, status: string, data: object = {}) => ({ settlement_line_id: 999_998_000n + BigInt(n), stripe_account_id: 'x', amount_cents: 1, stripe_idempotency_key: `${P}-${n}`, status, ...data }) as any;
      await tx.transfer_outbox.createMany({ data: [
        transfer(1, 'processing'), transfer(2, 'pending'), transfer(3, 'dispatched'),
        transfer(4, 'pending', { attempt: 1 }), transfer(5, 'failed', { attempt: 5 }), transfer(6, 'failed', { attempt: 5, external_ref: `${P}-6` }),
      ] });
      const event = (n: number, status: string, days: number | null, type = 'x') => ({ stripe_event_id: `evt_${P}_${n}`, type, payload: '{}', status, created_at: days === null ? null : new Date(Date.now() - days * 864e5) }) as any;
      const winning = 'payment_intent.amount_capturable_updated';
      await tx.webhook_events.createMany({ data: [
        event(1, 'received', 0), event(2, 'processing', 0), event(3, 'processed', 0), event(4, 'received', 5, winning),
        event(5, 'received', 5), event(6, 'failed', 5), event(7, 'received', 9, winning), event(8, 'failed', null), event(9, 'processed', 9),
      ] });
    })).toEqual({ 'jobs in the queue of Laravel': 1, 'transfers that were started': 1, 'transfers that Laravel has tried': 2, 'events from Stripe that came a short time ago and are not finished': 3, 'older events from Stripe that are not finished': 4 });
    expect(stopping).not.toContain('older events from Stripe that are not finished');
  });

  it('finds sales that do not add up', async () => {
    expect(await more(async (tx) => {
      const add = async (n: number, parts: number[], refunds: [number, string][]) => {
        const { id } = await tx.settlements.create({ data: sale(n, 1000) });
        await tx.settlement_lines.createMany({ data: parts.map((amount_cents) => ({ settlement_id: id, recipient_type: 'fund', amount_cents }) as any) });
        await tx.refunds.createMany({ data: refunds.map(([amount_cents, refund_status], i) => ({ settlement_id: id, stripe_refund_id: `re_${P}_${n}_${i}`, amount_cents, refund_status }) as any) });
      };
      await add(1, [450, 450, 100], [[600, 'succeeded'], [400, 'succeeded']]); // right
      await add(2, [450, 450], []);
      await add(3, [], []);
      await add(4, [450, 450, 100], [[600, 'succeeded'], [401, 'succeeded'], [500, 'failed']]);
      await add(5, [450, 450, 100], [[600, 'succeeded'], [600, 'failed']]); // right
      const days = (n: number) => new Date(Date.now() - n * 864e5);
      const { id: settlement_id } = await tx.settlements.create({ data: sale(6, 0) });
      await tx.refunds.createMany({ data: [['pending', 20], ['pending', 1], ['succeeded', 20]].map(([refund_status, age], i) => ({ settlement_id, stripe_refund_id: `re_${P}_6_${i}`, amount_cents: 0, refund_status, created_at: days(age as number) }) as any) });
    })).toEqual({ 'sales whose parts are not the whole': 2, 'sales with more given back than paid': 1, 'refunds that have been waiting for days': 1 });
  });

  it('finds shares that nobody sends or takes back', async () => {
    expect(await more(async (tx) => {
      const { id: settlement_id } = await tx.settlements.create({ data: sale(1, 4500 * 6) });
      const { id: refund_id } = await tx.refunds.create({ data: { settlement_id, stripe_refund_id: `re_${P}_ok`, amount_cents: 5400, refund_status: 'succeeded' } as any });
      const { id: failed } = await tx.refunds.create({ data: { settlement_id, stripe_refund_id: `re_${P}_no`, amount_cents: 1, refund_status: 'failed' } as any });
      const line = async (n: number, data: object, parts: [bigint, number, string][], order = false) => {
        const { id } = await tx.settlement_lines.create({ data: { settlement_id, recipient_type: 'artist', legal_entity_id: BigInt(n), amount_cents: 4500, ...data } as any });
        for (const [refund, amount_cents, status] of parts) {
          const { id: refund_line_id } = await tx.refund_lines.create({ data: { refund_id: refund, settlement_line_id: id, amount_cents, status, recipient_type: 'artist' } as any });
          if (order) await tx.transfer_reversal_orders.create({ data: { refund_line_id, stripe_transfer_id: 'x', amount_cents, idempotency_key: `${P}-${n}`, status: 'pending' } as any });
        }
      };
      const account = { stripe_account_id: 'acct_x' };
      await line(1, { ...account, status: 'canceled' }, [[refund_id, 450, 'pending']]); // stopped, and 40.50 are owed
      await line(2, { ...account, status: 'canceled' }, [[refund_id, 4500, 'reversed']]); // right: nothing is left
      await line(3, { status: 'canceled' }, [[refund_id, 450, 'pending']]); // it has no account, so nothing was to be sent
      await line(4, { ...account, status: 'reversed', stripe_transfer_id: `tr_${P}_4` }, [[refund_id, 450, 'pending']]); // nobody asked for it
      await line(5, { ...account, status: 'reversal_pending', stripe_transfer_id: `tr_${P}_5` }, [[refund_id, 450, 'pending']], true); // right: it is asked for
      await line(6, { ...account, status: 'transferred', stripe_transfer_id: `tr_${P}_6` }, [[failed, 450, 'pending'], [refund_id, 0, 'pending']]); // right: nothing was given back
    })).toEqual({ 'shares that were stopped although a part of them is still owed': 1, 'refunds that were not taken back from a share that was already sent': 1 });
    expect(stopping).toEqual([]);
  });

  it('finds what somebody will ask about', async () => {
    const found = await more(async (tx) => {
      const user = (n: number, password: string, domain = 'test.invalid') => ({ name: 'x', email: `${P}_${n}@${domain}`, password });
      await tx.user.createMany({ data: [user(1, '$2y$12$abc'), user(2, '$2b$12$abc'), user(3, 'md5'), user(4, '', 'erased.invalid'), user(5, '$argon2id$v=19$x')] });
      const work = (n: number, data: object) => ({ user_id: 1n, title: P, slug: `${P}-${n}`, medium: 'painting', primary_image_status: 'confirmed', ...data }) as any;
      await tx.artworks.createMany({ data: [work(1, {}), work(2, { image_derivatives: '[]' }), work(3, { image_derivatives: '{"thumb":"a"}' }), work(4, { primary_image_status: 'pending' })] });
      await tx.user.updateMany({ where: { role: 'admin' }, data: { email_verified_at: null } });
    });
    expect(found).toMatchObject({ 'accounts whose password cannot be read': 2, 'works with an image and no small copies': 2 });
    expect(found['no admin with a confirmed e-mail address'] ?? 1).toBe(1);
  });

  it('knows which migrations are missing', async () => {
    expect(await more((tx) => tx.$executeRaw`INSERT INTO migrations (migration, batch) VALUES ('2099_01_01_000000_later', 9)`)).toEqual({ 'migrations of Laravel that this API does not know': 1 });
    await expect(db.$transaction(async (tx) => {
      await tx.$executeRaw`DELETE FROM migrations WHERE migration = '2026_08_07_000001_create_settlements_table'`;
      const [first, ...rest] = await checkData(tx);
      expect(first).toMatchObject({ check: 'migrations of Laravel that did not run', blocks: true, count: 1, examples: ['2026_08_07_000001_create_settlements_table'] });
      expect(rest).toEqual([]);
      throw undo;
    })).rejects.toBe(undo);
  });
});
