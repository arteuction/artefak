/**
 * Calculates every sale and every refund of a database again, and compares them with what was written down.
 * It only reads: the connection refuses to write. It prints numbers of rows and amounts, and no names.
 *
 *   DATABASE_URL=mysql://… node dist/commands/check-sales.js [--from=2026-01-01]
 *
 * It ends with 1 when something differs.
 */
import { parseArgs } from 'node:util';
import type { PrismaClient } from '@prisma/client';
import { Money } from '../settlement/money';
import { refundParts } from '../settlement/refund-split';
import { SettlementCalculator } from '../settlement/settlement-calculator';
import { SplitProfile } from '../settlement/split-profile';
import { readOnlyClient } from './check-data';

type Reader = Pick<PrismaClient, 'settlements' | 'sell_now_offers' | 'bid' | 'book_purchases'>;
export interface Difference { settlement: bigint; what: string; stored: string | number; calculated: string | number }
export interface Result { sales: number; refunds: number; differences: Difference[] }

const AT_ONCE = 500;
const sum = (rows: { amount_cents: number }[]) => rows.reduce((total, { amount_cents }) => total + amount_cents, 0);

const page = (db: Reader, after: bigint, from: Date | undefined) => db.settlements.findMany({
  where: { id: { gt: after }, ...(from && { created_at: { gte: from } }) }, orderBy: { id: 'asc' }, take: AT_ONCE,
  include: {
    settlement_lines: { orderBy: { id: 'asc' } },
    ledger_entries: true,
    refunds: { where: { refund_status: 'succeeded' }, include: { refund_lines: true } },
  },
});
type Sale = Awaited<ReturnType<typeof page>>[number];

/** The price that the buyer agreed to, by payment. For a book it is the part that is divided: without tax and fees. */
async function prices(db: Reader, sales: Sale[]): Promise<Map<string, number>> {
  const where = { stripe_payment_intent_id: { in: sales.map((sale) => sale.stripe_payment_intent_id) } };
  const [offers, bids, books] = [
    await db.sell_now_offers.findMany({ where, select: { stripe_payment_intent_id: true, agreed_price_cents: true, offered_price_cents: true } }),
    await db.bid.findMany({ where, select: { stripe_payment_intent_id: true, amount_cents: true } }),
    await db.book_purchases.findMany({ where, select: { stripe_payment_intent_id: true, split_base_cents: true } }),
  ];
  return new Map([
    ...offers.map((one) => [one.stripe_payment_intent_id!, Number(one.agreed_price_cents ?? one.offered_price_cents)] as const),
    ...bids.map((one) => [one.stripe_payment_intent_id!, Number(one.amount_cents)] as const),
    ...books.map((one) => [one.stripe_payment_intent_id!, one.split_base_cents] as const),
  ]);
}

/** Refunds in the order in which they were divided. One that waited at first is older than its lines. */
const inOrder = (refunds: Sale['refunds']) => {
  const first = ({ id, refund_lines }: Sale['refunds'][number]) => refund_lines.reduce((least, line) => (line.id < least ? line.id : least), refund_lines[0]?.id ?? id);
  return [...refunds].sort((a, b) => (first(a) < first(b) ? -1 : 1));
};

export function compareSale(sale: Sale, price: number | undefined): Difference[] {
  const found: Difference[] = [];
  const compare = (what: string, stored: string | number, calculated: string | number) => { if (stored !== calculated) found.push({ settlement: sale.id, what, stored, calculated }); };
  const lines = sale.settlement_lines;
  const credits = sale.ledger_entries.filter(({ type }) => type === 'credit');
  const debits = sale.ledger_entries.filter(({ type }) => type === 'debit');

  compare('price', sale.gross_cents, price ?? 'no offer, bid or book has this payment');
  try {
    const result = new SettlementCalculator().calculate(Money.fromCents(sale.gross_cents, sale.currency), SplitProfile.fromKey(sale.profile_key));
    const of = (...types: string[]) => sum(lines.filter((line) => types.includes(line.recipient_type)));
    compare('share of the artist', sale.artist_cents, result.artist.cents);
    compare('share of the fund', sale.fund_cents, result.fund.cents);
    compare('share of the operations', sale.ops_cents, result.ops.cents);
    compare('percentages', [sale.artist_bps, sale.fund_bps, sale.ops_bps].join('/'), [result.artistBps, result.fundBps, result.opsBps].join('/'));
    compare('lines of the artist or the authors', of('artist', 'author', 'co_author'), result.artist.cents);
    compare('lines of the fund', of('fund'), result.fund.cents);
    compare('lines of the operations', of('ops'), result.ops.cents);
  } catch (error) {
    compare('calculation', `${sale.profile_key}, ${sale.currency}`, (error as Error).message);
  }
  for (const line of lines) {
    const own = credits.filter((entry) => entry.settlement_line_id === line.id);
    compare(`credit of line ${line.id}`, own.map((entry) => entry.amount_cents).join(' and ') || 'none', String(line.amount_cents));
  }
  compare('credits in the ledger', sum(credits), sale.gross_cents);

  let refunded = 0;
  let before = lines.map(() => 0);
  for (const refund of inOrder(sale.refunds)) {
    const stored = lines.map((line) => sum(refund.refund_lines.filter((part) => part.settlement_line_id === line.id)));
    compare(`refund ${refund.id}`, stored.join('/'), refundParts(lines.map((line) => line.amount_cents), before, refunded, refund.amount_cents).join('/'));
    for (const part of refund.refund_lines) {
      const own = debits.filter((entry) => entry.refund_line_id === part.id);
      compare(`debit of refund line ${part.id}`, own.map((entry) => entry.amount_cents).join(' and ') || 'none', String(part.amount_cents));
    }
    refunded += refund.amount_cents;
    before = before.map((cents, i) => cents + stored[i]!);
  }
  compare('debits in the ledger', sum(debits), refunded);
  const open = sale.status === 'pending' ? 'pending' : 'completed'; // both are right before a refund
  compare('status', sale.status, refunded === 0 ? open : refunded < sale.gross_cents ? 'partially_refunded' : 'refunded');
  return found;
}

export async function checkSales(db: Reader, from?: Date): Promise<Result> {
  const result: Result = { sales: 0, refunds: 0, differences: [] };
  for (let after = 0n, sales: Sale[]; (sales = await page(db, after, from)).length > 0; after = sales.at(-1)!.id) {
    const price = await prices(db, sales);
    for (const sale of sales) {
      result.sales++;
      result.refunds += sale.refunds.length;
      result.differences.push(...compareSale(sale, price.get(sale.stripe_payment_intent_id)));
    }
  }
  return result;
}

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { from: { type: 'string' } } });
  const from = values.from === undefined ? undefined : new Date(`${values.from}T00:00:00Z`);
  if (from && Number.isNaN(from.getTime())) throw new Error('--from has to be a day, such as 2026-01-31.');
  if (!process.env.DATABASE_URL) throw new Error('Set DATABASE_URL.');
  const db = readOnlyClient(process.env.DATABASE_URL);
  try {
    const { sales, refunds, differences } = await checkSales(db, from);
    for (const { settlement, what, stored, calculated } of differences) console.log(`sale ${settlement}, ${what}: written ${stored}, calculated ${calculated}`);
    const different = new Set(differences.map(({ settlement }) => settlement)).size;
    console.log(`${sales} sale(s) and ${refunds} refund(s) were calculated again. ${different ? `${different} sale(s) differ.` : 'All of them are the same, to the cent.'}`);
    if (different) process.exitCode = 1;
  } finally {
    await db.$disconnect();
  }
}

if (/check-sales(\.js)?$/.test(process.argv[1] ?? '')) main().catch((error: Error) => { console.error(error.message); process.exitCode = 1; });
