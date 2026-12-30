/**
 * The lists of money for administrators, on a real MariaDB.
 *
 * Requires DATABASE_URL pointing to a migrated database named exactly arteuction_test.
 */
import { PrismaService } from '../prisma.service';
import { AdminService } from './admin.service';

const describeWithDb = process.env.DATABASE_URL ? describe : describe.skip;
const P = 'moneylist'; // prefix of every row this suite creates

describeWithDb('Lists of money on MariaDB', () => {
  let db: PrismaService; let admin: AdminService;
  let first: bigint; let second: bigint; let artist: bigint;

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
    await db.settlement_lines.create({ data: { settlement_id: first, recipient_type: 'artist', user_id: artist, amount_cents: 4500, status: 'transferred', stripe_transfer_id: `tr_${P}` } });
    await db.settlement_lines.create({ data: { settlement_id: first, recipient_type: 'fund', entity_name: `${P} Fund`, amount_cents: 4500 } });
    await db.refunds.create({ data: { stripe_refund_id: `re_${P}`, settlement_id: first, amount_cents: 2000, is_partial: true, refund_status: 'succeeded', reconciliation_status: 'manual_intervention' } });
    const entry = (settlement_id: bigint, type: 'credit' | 'debit', amount_cents: number, currency: string) =>
      db.ledger_entries.create({ data: { settlement_id, type, amount_cents, currency, idempotency_key: `${P}:${settlement_id}:${type}:${amount_cents}`, created_at: new Date() } });
    await entry(first, 'credit', 4_000_000_000, 'EUR'); await entry(first, 'credit', 4_000_000_000 - 1, 'EUR'); await entry(first, 'debit', 2000, 'EUR'); await entry(second, 'credit', 700, 'USD');
  }, 60_000);
  afterAll(async () => { await cleanup(); await db.$disconnect(); }, 60_000);

  async function cleanup() {
    const settlements = `(SELECT id FROM settlements WHERE stripe_payment_intent_id LIKE 'pi_${P}_%')`;
    for (const sql of [
      `DELETE FROM ledger_entries WHERE settlement_id IN ${settlements}`, `DELETE FROM refunds WHERE settlement_id IN ${settlements}`,
      `DELETE FROM settlement_lines WHERE settlement_id IN ${settlements}`, `DELETE FROM settlements WHERE stripe_payment_intent_id LIKE 'pi_${P}_%'`,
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
    await expect(admin.listSettlements({ status: 'gone' })).rejects.toThrow('status must be one of');
    await expect(admin.listSettlements({ auction_id: 'x' })).rejects.toThrow('auction_id must be a whole number');
    expect((await admin.listSettlements({ per_page: '100000' })).meta.per_page).toBe(100);
  });

  it('shows who gets what from a settlement, and its refunds', async () => {
    expect(await admin.getSettlement(Number(first))).toMatchObject({
      id: first, gross_cents: 10_000,
      settlement_lines: [
        { recipient_type: 'artist', name: `${P} Ana`, amount_cents: 4500, status: 'transferred', stripe_transfer_id: `tr_${P}` },
        { recipient_type: 'fund', name: `${P} Fund`, amount_cents: 4500, status: 'pending' },
      ],
      refunds: [{ amount_cents: 2000, refund_status: 'succeeded' }],
    });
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

  it('finds refunds whose money needs a person', async () => {
    expect(ids(await admin.listRefunds({ settlement_id: String(first), refund_status: 'succeeded', reconciliation_status: 'manual_intervention' }))).toHaveLength(1);
    expect(ids(await admin.listRefunds({ settlement_id: String(first), reconciliation_status: 'completed' }))).toEqual([]);
  });
});
