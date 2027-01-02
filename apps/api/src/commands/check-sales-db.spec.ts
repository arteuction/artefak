import type { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma.service';
import { CreateSettlement } from '../settlement/create-settlement';
import { Money } from '../settlement/money';
import { RefundService } from '../settlement/refund.service';
import { saleRecipients } from '../settlement/sale-recipients';
import { SettlementCalculator } from '../settlement/settlement-calculator';
import { SplitProfile } from '../settlement/split-profile';
import { type Result, checkSales, compareSale, dayOf, verdict } from './check-sales';

const describeDb = process.env.DATABASE_URL ? describe : describe.skip;
const P = 'checksales';

describe('check-sales', () => {
  it('a cent that two lines have equal right to can be at either of them', () => {
    // A book of 10.00 with two authors. Of a refund of 3.35 they get 1.675 and 1.005, and the others 0.335 each.
    const line = (id: number, recipient_type: string, legal_entity_id: number | null, amount_cents: number) => ({ id: BigInt(id), recipient_type, legal_entity_id: legal_entity_id === null ? null : BigInt(legal_entity_id), amount_cents });
    const lines = [line(1, 'author', 7, 500), line(2, 'co_author', 3, 300), line(3, 'fund', null, 100), line(4, 'ops', null, 100)];
    const sale = (parts: number[]) => ({
      id: 1n, gross_cents: 1000, currency: 'EUR', profile_key: 'library_80_10_10', profile_version: 1, artist_bps: 8000, fund_bps: 1000, ops_bps: 1000, artist_cents: 800, fund_cents: 100, ops_cents: 100, status: 'partially_refunded',
      settlement_lines: lines,
      ledger_entries: [...lines.map(({ id, amount_cents }) => ({ type: 'credit', settlement_line_id: id, amount_cents })), ...parts.map((amount_cents, i) => ({ type: 'debit', refund_line_id: BigInt(i + 1), amount_cents }))],
      refunds: [{ id: 9n, amount_cents: 335, refund_lines: parts.map((amount_cents, i) => ({ id: BigInt(i + 1), settlement_line_id: BigInt(i + 1), amount_cents })) }],
    }) as unknown as Parameters<typeof compareSale>[0];
    const look = (parts: number[]) => compareSale(sale(parts), { cents: 1000, profile: 'library_80_10_10' }).map(({ what, stored, calculated }) => `${what}: ${stored} / ${calculated}`);
    expect(look([168, 101, 33, 33])).toEqual([]);
    expect(look([167, 100, 34, 34])).toEqual([]);
    expect(look([166, 101, 34, 34])).toEqual(['refund 9: 166/101/34/34 / 168/101/33/33']);
  });

  it('without a sale nothing is proved', () => {
    expect(verdict({ sales: 0, refunds: 0, differences: [] })).toEqual({ text: 'There are no sales, so nothing was compared.', fine: false });
    expect(verdict({ sales: 2, refunds: 1, differences: [] }).fine).toBe(true);
    const difference = { settlement: 5n, what: 'price', stored: 1, calculated: 2 };
    expect(verdict({ sales: 2, refunds: 1, differences: [difference, difference] })).toEqual({ text: '2 sale(s) and 1 refund(s) were calculated again. 1 sale(s) differ.', fine: false });
  });

  it('takes only days that exist', () => {
    expect(dayOf(undefined)).toBeUndefined();
    expect(dayOf('2026-02-28')).toEqual(new Date('2026-02-28T00:00:00Z'));
    for (const wrong of ['2026-02-31', '2026-1-1', 'yesterday', '']) expect(() => dayOf(wrong)).toThrow('--from has to be a day');
  });
});

describeDb('check-sales on MariaDB', () => {
  let db: PrismaService;
  beforeAll(async () => {
    db = new PrismaService();
    const [{ name }] = await db.$queryRaw<{ name: string }[]>`SELECT DATABASE() AS name`;
    if (name !== 'arteuction_test') throw new Error(`Refusing to write to database "${name}"`);
  });
  afterAll(() => db.$disconnect());

  const undo = new Error('undo');
  const day = new Date('2031-05-05T00:00:00Z'); // no other test writes sales on this day
  interface Sale { settlement_id: bigint }
  type Tx = Prisma.TransactionClient;

  /** What the command says about one sale of 333.33 that the services have written. Everything is taken back. */
  async function look(change: (tx: Tx, sale: Sale) => Promise<unknown>, { price = 33333, refunds = [] as number[], kind = 'offer' } = {}): Promise<Result> {
    let result: Result | undefined;
    await expect(db.$transaction(async (tx) => {
      await tx.$executeRaw`SET FOREIGN_KEY_CHECKS = 0`;
      try {
        const pi = `pi_${P}`;
        if (kind === 'offer') await tx.sell_now_offers.create({ data: { art_lot_id: 1n, buyer_id: 1n, offered_price_cents: 40000n, agreed_price_cents: BigInt(price), currency: 'EUR', status: 'paid', stripe_payment_intent_id: pi } as any });
        if (kind === 'bid') await tx.bid.create({ data: { auction_item_id: 1n, user_id: 1n, amount_cents: BigInt(price), stripe_payment_intent_id: pi, payment_status: 'captured' } as any });
        if (kind === 'book') await tx.book_purchases.create({ data: {
          buyer_id: 1n, book_id: 1n, status: 'paid', price_cents: price + 20, gross_cents: price + 20, tax_cents: 20, split_base_cents: price, profile_key: 'library_80_10_10', profile_version: 1,
          author_bps: 8000, fund_bps: 1000, ops_bps: 1000, idempotency_key: P, stripe_payment_intent_id: pi,
        } as any });
        const shares = new SettlementCalculator().calculate(Money.fromCents(price), SplitProfile.fromKey(kind === 'book' ? 'library_80_10_10' : 'social_pilot_45_45_10'));
        const settlement_id = BigInt(await new CreateSettlement(db).execute(shares, pi, `evt_${P}`, saleRecipients(shares, { id: 1, name: 'x' }), undefined, undefined, { tx, status: 'completed' }));
        await tx.settlements.update({ where: { id: settlement_id }, data: { created_at: day } });
        const service = new RefundService({ $transaction: (run: (inner: Tx) => unknown) => run(tx) } as any);
        for (const [i, amountCents] of refunds.entries()) await service.process({ stripeRefundId: `re_${P}_${i}`, paymentIntentId: pi, amountCents });
        await change(tx, { settlement_id });
      } finally { await tx.$executeRaw`SET FOREIGN_KEY_CHECKS = 1`; }
      result = await checkSales(tx, day);
      throw undo;
    }, { timeout: 30_000 })).rejects.toBe(undo);
    return result!;
  }
  const nothing = async () => undefined;
  const words = ({ differences }: Result) => differences.map(({ what, stored, calculated }) => `${what.replace(/\d+/, 'N')}: ${stored} / ${calculated}`);

  it.each(['offer', 'bid', 'book'])('a sale that was written by this application is the same: %s', async (kind) => {
    expect(await look(nothing, { kind, refunds: [1, 5, 1, 1000, 32326] })).toEqual({ sales: 1, refunds: 5, differences: [] });
    expect(await look(nothing, { kind })).toEqual({ sales: 1, refunds: 0, differences: [] });
    expect(await look(nothing, { kind, refunds: [100] })).toEqual({ sales: 1, refunds: 1, differences: [] });
  });

  it('finds amounts that are not the price or not the shares of it', async () => {
    expect(words(await look((tx) => tx.sell_now_offers.updateMany({ where: { stripe_payment_intent_id: `pi_${P}` }, data: { agreed_price_cents: 33334n } })))).toEqual(['price: 33333 / 33334']);
    expect(words(await look((tx) => tx.sell_now_offers.deleteMany({ where: { stripe_payment_intent_id: `pi_${P}` } })))).toEqual(['price: 33333 / no offer, bid or book has this payment']);
    expect(words(await look((tx, { settlement_id: id }) => tx.settlements.update({ where: { id }, data: { artist_cents: 15000 } })))).toEqual(['share of the artist: 15000 / 14999']);
    expect(words(await look((tx, { settlement_id: id }) => tx.settlements.update({ where: { id }, data: { profile_key: 'other' } })))).toEqual(['profile: other / social_pilot_45_45_10', expect.stringMatching(/^calculation: other, EUR \/ Unknown split profile/)]);
    expect(words(await look((tx, { settlement_id: id }) => tx.settlements.update({ where: { id }, data: { currency: 'BGN' } })))).toEqual([expect.stringMatching(/^calculation: .*BGN \/ Only EUR/)]);
  });

  it('finds a sale that was divided with the profile of another kind of sale', async () => {
    expect(words(await look((tx) => tx.book_purchases.updateMany({ where: { idempotency_key: P }, data: { profile_key: 'social_pilot_45_45_10' } }), { kind: 'book' }))).toEqual(['profile: library_80_10_10 / social_pilot_45_45_10']);
    expect(words(await look((tx, { settlement_id: id }) => tx.settlements.update({ where: { id }, data: { profile_version: 2 } })))).toEqual(['version of the profile: 2 / 1']);
  });

  it('finds lines and entries of the ledger that do not belong together', async () => {
    const line = (tx: Tx, { settlement_id }: Sale, recipient_type: 'artist' | 'fund') => tx.settlement_lines.findFirstOrThrow({ where: { settlement_id, recipient_type } });
    expect(words(await look(async (tx, sale) => { const { id } = await line(tx, sale, 'fund'); await tx.settlement_lines.update({ where: { id }, data: { amount_cents: 1 } }); }))).toEqual(['lines of the fund: 1 / 14999', 'credit of line N: 14999 / 1']);
    expect(words(await look(async (tx, sale) => { const { id } = await line(tx, sale, 'artist'); await tx.ledger_entries.deleteMany({ where: { settlement_line_id: id } }); }))).toEqual(['credit of line N: none / 14999', 'credits in the ledger: 18334 / 33333']);
    expect(words(await look((tx, { settlement_id }) => tx.ledger_entries.create({ data: { settlement_id, type: 'debit', amount_cents: 5, idempotency_key: `${P}-x` } as any })))).toEqual(['debits in the ledger: 5 / 0']);
  });

  it('finds refunds that were divided in another way, and a status that is not right', async () => {
    expect(words(await look(async (tx, { settlement_id }) => {
      const part = await tx.refund_lines.findFirstOrThrow({ where: { refunds: { settlement_id } }, orderBy: { id: 'asc' } });
      await tx.refund_lines.update({ where: { id: part.id }, data: { amount_cents: 46 } });
    }, { refunds: [100] }))).toEqual(['refund N: 46/45/10 / 45/45/10', 'debit of refund line N: 45 / 46']);
    expect(words(await look((tx, { settlement_id: id }) => tx.settlements.update({ where: { id }, data: { status: 'completed' } }), { refunds: [100] }))).toEqual(['status: completed / partially_refunded']);
    expect(words(await look((tx, { settlement_id: id }) => tx.settlements.update({ where: { id }, data: { status: 'partially_refunded' } }), { refunds: [33333] }))).toEqual(['status: partially_refunded / refunded']);
  });

  it('reads more sales than fit in one question', async () => {
    const before = await checkSales(db);
    let after: Result | undefined;
    await expect(db.$transaction(async (tx) => {
      await tx.settlements.createMany({ data: Array.from({ length: 1001 }, (_, i) => ({
        stripe_payment_intent_id: `pi_${P}_${i}`, stripe_event_id: 'x', gross_cents: 0, profile_key: 'social_pilot_45_45_10', profile_version: 1, artist_bps: 4500, fund_bps: 4500, ops_bps: 1000, artist_cents: 0, fund_cents: 0, ops_cents: 0, status: 'completed',
      }) as any) });
      after = await checkSales(tx);
      throw undo;
    }, { timeout: 30_000 })).rejects.toBe(undo);
    expect(after!.sales - before.sales).toBe(1001);
    expect(after!.differences.length - before.differences.length).toBe(1001); // no offer, bid or book has the payment
  });
});
