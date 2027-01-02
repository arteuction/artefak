/**
 * The lists of money for administrators, on a real MariaDB.
 *
 * Requires DATABASE_URL pointing to a migrated database named exactly arteuction_test.
 */
import { PrismaService } from '../prisma.service';
import { AdminService } from './admin.service';
import { BackOfficeService } from './back-office.service';

const describeWithDb = process.env.DATABASE_URL ? describe : describe.skip;
const P = 'moneylist'; // prefix of every row this suite creates

describeWithDb('Lists of money on MariaDB', () => {
  let db: PrismaService; let admin: AdminService;
  let first: bigint; let second: bigint; let third: bigint; let artist: bigint; let offer: bigint;

  beforeAll(async () => {
    db = new PrismaService();
    await db.$connect();
    const [{ name }] = await db.$queryRaw<[{ name: string }]>`SELECT DATABASE() AS name`;
    if (name !== 'arteuction_test') throw new Error(`Refusing to write to database "${name}"`);
    await cleanup();
    admin = new AdminService(db);
    artist = (await db.user.create({ data: { name: `${P} Ana`, email: `${P}-ana@test.invalid`, password: 'x', role: 'artist' } })).id;
    const settlement = async (key: string, more: object, seconds: number) => (await db.settlements.create({ data: {
      stripe_payment_intent_id: `pi_${P}_${key}`, stripe_event_id: `evt_${P}_${key}`, gross_cents: 10_000, profile_key: 'social_pilot_45_45_10', profile_version: 1,
      artist_bps: 4500, fund_bps: 4500, ops_bps: 1000, artist_cents: 4500, fund_cents: 4500, ops_cents: 1000, created_at: new Date(Date.UTC(2026, 0, 1, 0, 0, seconds)), ...more,
    } })).id;
    first  = await settlement('a', { status: 'partially_refunded', auction_id: 987_654_321n }, 1);
    second = await settlement('b', { status: 'completed', currency: 'USD', book_purchase_id: 5n }, 2);
    third  = await settlement('c', { status: 'completed' }, 3);
    const line = async (settlement_id: bigint, recipient_type: 'artist' | 'author' | 'fund', more: object) => (await db.settlement_lines.create({ data: { settlement_id, recipient_type, amount_cents: 4500, ...more } })).id;
    const paid = await line(first, 'artist', { user_id: artist, status: 'transferred', stripe_transfer_id: `tr_${P}` });
    const fund = await line(first, 'fund', { entity_name: `${P} Fund` });
    // An author is known only by the number of the user. The number of anybody else may mean something different.
    const author = await line(second, 'author', { legal_entity_id: artist, status: 'canceled' });
    await line(second, 'fund', { legal_entity_id: artist });
    const refund = async (key: string, settlement_id: bigint, refund_status: 'succeeded' | 'failed', lines: [bigint, 'pending' | 'reversed', string?][]) => {
      const { id } = await db.refunds.create({ data: { stripe_refund_id: `re_${P}_${key}`, settlement_id, amount_cents: 2000, is_partial: true, refund_status, reconciliation_status: 'pending' } });
      for (const [settlement_line_id, status, order] of lines) {
        const row = await db.refund_lines.create({ data: { refund_id: id, settlement_line_id, amount_cents: 900, recipient_type: 'artist', status } });
        if (order) await db.transfer_reversal_orders.create({ data: { refund_line_id: row.id, stripe_transfer_id: `tr_${P}`, amount_cents: 900, idempotency_key: `${P}:${row.id}`, status: order as any } });
      }
    };
    await refund('stuck', first, 'succeeded', [[paid, 'pending', 'failed'], [fund, 'reversed']]);
    await refund('open', first, 'succeeded', [[paid, 'pending', 'pending'], [fund, 'reversed']]);
    await refund('back', first, 'succeeded', [[paid, 'reversed', 'reversed'], [fund, 'reversed']]);
    await refund('unpaid', second, 'succeeded', [[author, 'pending']]); // the share was never paid out
    await refund('refused', first, 'failed', []);
    const artwork = await db.artworks.create({ data: { user_id: artist, title: `${P} Work`, slug: `${P}-work`, medium: 'painting', status: 'sold' } as any });
    const lot = await db.art_lots.create({ data: { artwork_id: artwork.id, consignor_id: artist, sale_mode: 'sell_now', status: 'sold' } });
    offer = (await db.sell_now_offers.create({ data: { art_lot_id: lot.id, buyer_id: artist, offered_price_cents: 10_000n, status: 'closed', stripe_payment_intent_id: `pi_${P}_c` } })).id;
    const entry = (settlement_id: bigint, type: 'credit' | 'debit', amount_cents: number, currency: string) =>
      db.ledger_entries.create({ data: { settlement_id, type, amount_cents, currency, idempotency_key: `${P}:${settlement_id}:${type}:${amount_cents}`, created_at: new Date() } });
    await entry(first, 'credit', 4_000_000_000, 'EUR'); await entry(first, 'credit', 4_000_000_000 - 1, 'EUR'); await entry(first, 'debit', 2000, 'EUR'); await entry(second, 'credit', 700, 'USD');
  }, 60_000);
  afterAll(async () => { await cleanup(); await db.$disconnect(); }, 60_000);

  async function cleanup() {
    const settlements = `(SELECT id FROM settlements WHERE stripe_payment_intent_id LIKE 'pi_${P}_%')`;
    for (const sql of [
      `DELETE FROM sell_now_offers WHERE stripe_payment_intent_id LIKE 'pi_${P}_%'`, `DELETE l FROM art_lots l JOIN artworks a ON a.id = l.artwork_id WHERE a.slug = '${P}-work'`, `DELETE FROM artworks WHERE slug = '${P}-work'`,
      `DELETE FROM transfer_reversal_orders WHERE stripe_transfer_id = 'tr_${P}'`, `DELETE FROM refund_lines WHERE refund_id IN (SELECT id FROM refunds WHERE stripe_refund_id LIKE 're_${P}_%')`,
      `DELETE FROM ledger_entries WHERE settlement_id IN ${settlements}`, `DELETE FROM refunds WHERE settlement_id IN ${settlements}`,
      `DELETE FROM settlement_lines WHERE settlement_id IN ${settlements}`, `DELETE FROM settlements WHERE stripe_payment_intent_id LIKE 'pi_${P}_%'`,
      `DELETE FROM admin_audit_log WHERE subject_type = '${P}'`,
      `DELETE FROM users WHERE email LIKE '${P}-%'`,
    ]) await db.$executeRawUnsafe(sql);
  }
  const ids = (page: { data: { id: bigint }[] }) => page.data.map(({ id }) => id);

  it('finds settlements by status, auction and payment', async () => {
    expect(ids(await admin.listSettlements({ auction_id: '987654321', status: 'partially_refunded' }))).toEqual([first]);
    expect(ids(await admin.listSettlements({ auction_id: '987654321', status: 'completed' }))).toEqual([]);
    const { data: [row] } = await admin.listSettlements({ q: ` pi_${P}_b ` });
    expect(row).toMatchObject({ id: second, book_purchase_id: 5n, auction_id: null, currency: 'USD', artist_cents: 4500, ops_bps: 1000 });
    expect(row).not.toHaveProperty('stripe_event_id');
    expect(row.offer).toBeNull();
    // A direct sale is known only by its payment.
    expect((await admin.listSettlements({ q: `pi_${P}_c` })).data[0]).toMatchObject({ id: third, auction_id: null, book_purchase_id: null, offer: { id: offer, artwork: { title: `${P} Work`, slug: `${P}-work` } } });
    await expect(admin.listSettlements({ status: 'gone' })).rejects.toThrow('status must be one of');
    await expect(admin.listSettlements({ auction_id: 'x' })).rejects.toThrow('auction_id must be a whole number');
    expect((await admin.listSettlements({ per_page: '100000' })).meta.per_page).toBe(100);
  });

  it('shows who gets what from a settlement, and its refunds', async () => {
    expect(await admin.getSettlement(Number(first))).toMatchObject({
      id: first, gross_cents: 10_000,
      settlement_lines: [
        // The amount stays as it was sold. Three refunds of 9.00 are counted, the refused one is not.
        { recipient_type: 'artist', name: `${P} Ana`, amount_cents: 4500, refunded_cents: 2700, status: 'transferred', stripe_transfer_id: `tr_${P}` },
        { recipient_type: 'fund', name: `${P} Fund`, amount_cents: 4500, refunded_cents: 2700, status: 'pending' },
      ],
      refunds: expect.arrayContaining([expect.objectContaining({ amount_cents: 2000, refund_status: 'failed' })]),
    });
    const book = await admin.getSettlement(Number(second));
    expect(book.settlement_lines).toMatchObject([{ recipient_type: 'author', name: `${P} Ana` }, { recipient_type: 'fund', name: null, refunded_cents: 0 }]);
    expect(book.settlement_lines[0]).not.toHaveProperty('legal_entity_id');
    expect((await admin.settlementStatement(Number(second))).pdf.subarray(0, 5).toString()).toBe('%PDF-');
    expect(ids(await admin.listSettlementLines({ settlement_id: String(first), recipient_type: 'fund', status: 'pending' }))).toHaveLength(1);
    expect(ids(await admin.listSettlementLines({ settlement_id: String(first), status: 'reversed' }))).toEqual([]);
  });

  it('adds the ledger up for one settlement, one currency and more than 21 million', async () => {
    const page = await admin.listLedger({ settlement_id: String(first), type: 'debit' });
    expect(page.data).toEqual([expect.objectContaining({ settlement_id: first, type: 'debit', amount_cents: 2000 })]);
    // The type limits the rows, not the balance.
    expect(page.balances).toEqual([{ currency: 'EUR', credit_cents: 7_999_999_999n, debit_cents: 2000n, balance_cents: 7_999_997_999n }]);
    expect((await admin.listLedger({ settlement_id: String(second) })).balances).toEqual([{ currency: 'USD', credit_cents: 700n, debit_cents: 0n, balance_cents: 700n }]);
    const all = (await admin.listLedger()).balances;
    expect(all.map(({ currency }) => currency)).toEqual(expect.arrayContaining(['EUR', 'USD']));
    expect(typeof all[0].balance_cents).toBe('bigint');
    expect((await admin.listLedger({ settlement_id: '999999999' })).balances).toEqual([]);
  });

  it('says of each refund whether the shares that were paid out have come back', async () => {
    const found = async (query: object) => (await admin.listRefunds({ settlement_id: String(first), ...query })).data.map((row) => [row.stripe_refund_id.split('_')[2], row.take_back]);
    expect(Object.fromEntries(await found({}))).toEqual({ stuck: 'failed', open: 'pending', back: 'completed', refused: null });
    expect(await found({ take_back: 'failed' })).toEqual([['stuck', 'failed']]);
    expect(await found({ take_back: 'pending' })).toEqual([['open', 'pending']]);
    expect(await found({ take_back: 'completed' })).toEqual([['back', 'completed']]);
    expect(await found({ take_back: 'completed', refund_status: 'failed' })).toEqual([]);
    // Nothing has to come back of a share that was never paid out.
    expect(await found({ settlement_id: String(second), take_back: 'completed' })).toEqual([['unpaid', 'completed']]);
    expect(await found({ settlement_id: String(second), take_back: 'pending' })).toEqual([]);
    await expect(admin.listRefunds({ take_back: 'gone' })).rejects.toThrow('take_back must be one of');
  });

  it('leaves the sign-ins of all users out of what was changed', async () => {
    const office = new BackOfficeService(db);
    for (const action of ['login', 'register', 'user.role_changed']) await db.admin_audit_log.create({ data: { actor_id: artist, subject_type: P, subject_id: 1n, action, payload: '{}', created_at: new Date() } });
    const actions = async (query: object) => (await office.auditLog({ subject_type: P, ...query })).data.map((row) => row.action).sort();
    expect(await actions({})).toEqual(['login', 'register', 'user.role_changed']);
    expect(await actions({ group: 'changes' })).toEqual(['user.role_changed']);
    expect(await actions({ group: 'sign_ins' })).toEqual(['login', 'register']);
    expect(await actions({ group: 'changes', action: 'login' })).toEqual([]);
  });
});
