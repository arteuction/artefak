/**
 * Says whether this API can take over an existing database, and which rows need a person first.
 *
 *   node dist/commands/check-data.js          in the directory of the API
 *
 * It only reads: the connection refuses to write. It prints numbers of rows, never names or addresses.
 * Exit code 1: something has to be done before the move.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { PrismaMariaDb } from '@prisma/adapter-mariadb';
import { PrismaClient } from '@prisma/client';
import { FINISHED_LOTS, STANDARD_PROFILE } from '../art-lot/lot-rules';
import { SPLIT_PROFILE_KEYS } from '../settlement/split-profile';

type Reader = Pick<PrismaClient, '$queryRawUnsafe'>;
export interface Finding { check: string; blocks: boolean; count: number; examples: string[]; todo: string }

const list = (values: readonly string[]) => values.map((one) => `'${one}'`).join(', ');
const FOR_SALE = `status NOT IN (${list(FINISHED_LOTS)})`;
/** The API compares every letter, and the columns do not: for them 'eur' is 'EUR'. */
const NOT_EUR = (column = 'currency') => `BINARY ${column} <> 'EUR'`;
const UNKNOWN_PROFILE = `BINARY split_profile_key NOT IN (${list(SPLIT_PROFILE_KEYS)})`;
/** A payment without a settlement: nobody has written down whose money it is. */
const NOT_BOOKED = (payment: string) => `NOT EXISTS (SELECT 1 FROM settlements s WHERE s.stripe_payment_intent_id = ${payment})`;
const BOOK_IT = 'The money came, and nobody has written down whose it is. See Section O of docs/ai/REMAINING_LARAVEL_DEPENDENCIES.md.';
const OFFERS_NOT_BOOKED = `SELECT o.id FROM sell_now_offers o WHERE o.status IN ('paid', 'delivered', 'closed') AND o.stripe_payment_intent_id IS NOT NULL AND ${NOT_BOOKED('o.stripe_payment_intent_id')}`;
/** A value of an event. Without a length the database reads every event again for each row that it is compared with. */
const OF_EVENT = (path: string) => `CAST(JSON_VALUE(payload, '${path}') AS CHAR(255))`;
/** Only sales in EUR can be settled, and a checkout can be complete before the money comes. */
const CAN_BE_BOOKED = `BINARY o.currency = 'EUR' AND COALESCE(
      o.stripe_payment_intent_id IN (SELECT ${OF_EVENT('$.data.object.id')} FROM webhook_events WHERE type = 'payment_intent.succeeded' AND JSON_VALUE(payload, '$.data.object.id') IS NOT NULL)
      OR o.stripe_checkout_session_id IN (SELECT ${OF_EVENT('$.data.object.id')} FROM webhook_events WHERE type LIKE 'checkout.session.%' AND JSON_VALUE(payload, '$.data.object.payment_status') = 'paid' AND JSON_VALUE(payload, '$.data.object.id') IS NOT NULL), FALSE)`;
/** What Stripe has told about our own payments, not about those of a connected account. */
const STRIPE_SAYS = (type: string, payment: string) => `
      (SELECT id, ${OF_EVENT(payment)} AS payment, CAST(COALESCE(JSON_VALUE(payload, '$.data.object.amount_refunded'), '0') AS UNSIGNED) AS refunded
       FROM webhook_events WHERE type = '${type}' AND JSON_VALUE(payload, '$.account') IS NULL AND JSON_VALUE(payload, '${payment}') IS NOT NULL)`;
/** Payments of a table that count as paid. Read once for all events. */
const PAID = (table: string, when: string) => `(SELECT stripe_payment_intent_id FROM ${table} WHERE stripe_payment_intent_id IS NOT NULL AND ${when})`;

/** Laravel tries an event a few times within minutes. The money of a bid is reserved for 7 days, so an older event about it changes nothing. */
const UNFINISHED_NOW = `status <> 'processed' AND COALESCE(created_at > NOW() - INTERVAL 1 DAY OR (type = 'payment_intent.amount_capturable_updated' AND created_at > NOW() - INTERVAL 7 DAY), FALSE)`;

/** `sql` gives the `id` of every row that needs somebody. `marks`: the table has the column by which this API finds its transfers. */
const checks = (marks: boolean): { check: string; blocks: boolean; sql: string; todo: string }[] => [
  // Work that one application has started and only the same one can finish.
  { check: 'jobs in the queue of Laravel', blocks: true, sql: 'SELECT id FROM jobs', todo: 'Let the worker of Laravel finish them. Nothing here reads this queue.' },
  { check: 'transfers that were started', blocks: true, sql: `SELECT id FROM transfer_outbox WHERE status = 'processing'`, todo: 'Look in Stripe whether the money was sent. Nothing takes them back by itself.' },
  { check: 'transfers that Laravel has tried', blocks: true, sql: `SELECT id FROM transfer_outbox WHERE status IN ('pending', 'failed') AND attempt > 0${marks ? ' AND external_ref IS NULL' : ''}`, todo: 'Let Laravel finish its attempts. Look for the others in Stripe: this API cannot find such a transfer, so it does not send it.' },
  { check: 'transfer reversals that were started', blocks: true, sql: `SELECT id FROM transfer_reversal_orders WHERE status = 'processing'`, todo: 'Look in Stripe whether the money came back.' },
  { check: 'events from Stripe that came a short time ago and are not finished', blocks: true, sql: `SELECT id FROM webhook_events WHERE ${UNFINISHED_NOW}`, todo: 'Let Laravel finish them. One of the type payment_intent.amount_capturable_updated takes the money of winning bids, and only Laravel can finish it.' },

  // Money. Only what somebody can put right stops the move. The rest needs a decision, and waiting does not change it.
  { check: 'lots that are open for bids and could not be settled', blocks: true, sql: `
      SELECT i.id FROM auction_items i JOIN auctions a ON a.id = i.auction_id JOIN art_lots l ON l.id = i.art_lot_id WHERE i.status = 'open' AND (${NOT_EUR('a.currency')} OR ${UNKNOWN_PROFILE})`,
    todo: 'The auction is not in EUR, or the split profile does not exist. The winner would pay, and nobody could divide the money. Stop this auction before it closes.' },
  { check: 'paid offers without a settlement', blocks: true, sql: `${OFFERS_NOT_BOOKED} AND ${CAN_BE_BOOKED}`, todo: `${BOOK_IT} "node dist/commands/process-event.js --offer <number>" does it.` },
  { check: 'paid offers without a settlement that no command can write', blocks: false, sql: `${OFFERS_NOT_BOOKED} AND NOT (${CAN_BE_BOOKED})`, todo: 'They are not in EUR, or no stored event says that the money came. Look in Stripe. When it came, somebody has to divide it by hand.' },
  { check: 'paid bids without a settlement', blocks: false, sql: `SELECT b.id FROM bids b WHERE b.payment_status = 'captured' AND ${NOT_BOOKED('b.stripe_payment_intent_id')}`, todo: BOOK_IT },
  // A purchase gets the number of its payment when the checkout is done, so 'pending' with a number counts too.
  { check: 'paid books without a settlement', blocks: false, sql: `SELECT p.id FROM book_purchases p WHERE p.status <> 'failed' AND (p.status <> 'pending' OR p.stripe_payment_intent_id IS NOT NULL) AND ${NOT_BOOKED('p.stripe_payment_intent_id')}`, todo: `${BOOK_IT} "node dist/commands/process-event.js <number> --again" with the event of its checkout does it, when the split profile of the purchase exists. The reader has no access before that.` },
  { check: 'events about a payment that belongs to no paid sale', blocks: false, sql: `
      SELECT e.id FROM ${STRIPE_SAYS('payment_intent.succeeded', '$.data.object.id')} e
      WHERE ${NOT_BOOKED('e.payment')}
        AND e.payment NOT IN ${PAID('sell_now_offers', `status IN ('paid', 'delivered', 'closed')`)}
        AND e.payment NOT IN ${PAID('bids', `payment_status = 'captured'`)}
        AND e.payment NOT IN ${PAID('book_purchases', `status <> 'failed'`)}`,
    todo: 'Look in Stripe what was paid. It can be an offer that was confirmed by hand ("node dist/commands/process-event.js --offer <number>"), or a bid whose money was taken by hand.' },
  { check: 'events about a refund that is not written down', blocks: true, sql: `
      SELECT e.id FROM ${STRIPE_SAYS('charge.refunded', '$.data.object.payment_intent')} e JOIN settlements s ON s.stripe_payment_intent_id = e.payment
      WHERE e.refunded > (SELECT COALESCE(SUM(r.amount_cents), 0) FROM refunds r WHERE r.settlement_id = s.id)`,
    todo: 'The parts of this sale still count as money of the artist and the fund. Use "node dist/commands/process-event.js <number> --again".' },
  { check: 'refunds that have been waiting for days', blocks: false, sql: `SELECT id FROM refunds WHERE refund_status = 'pending' AND created_at < NOW() - INTERVAL 10 DAY`, todo: 'They are not taken from the shares. Look in Stripe. When the money went back, use "node dist/commands/process-event.js <number> --again" with the event charge.refunded of this payment.' },
  { check: 'older events from Stripe that are not finished', blocks: false, sql: `SELECT id FROM webhook_events WHERE status <> 'processed' AND NOT (${UNFINISHED_NOW})`, todo: 'Laravel does not try them again. "node dist/commands/process-event.js <number>" does, also after the move, or says why it is not possible.' },
  { check: 'shares that were stopped although a part of them is still owed', blocks: false, sql: `
      SELECT l.id FROM settlement_lines l WHERE l.status = 'canceled' AND l.stripe_account_id IS NOT NULL
        AND l.amount_cents > (SELECT COALESCE(SUM(p.amount_cents), 0) FROM refund_lines p JOIN refunds r ON r.id = p.refund_id AND r.refund_status = 'succeeded' WHERE p.settlement_line_id = l.id)`,
    todo: 'A part of the sale was given back, and nothing sends the rest of these shares. Look in Stripe, then somebody has to send it by hand.' },
  { check: 'refunds that were not taken back from a share that was already sent', blocks: false, sql: `
      SELECT p.id FROM refund_lines p JOIN refunds r ON r.id = p.refund_id AND r.refund_status = 'succeeded' JOIN settlement_lines l ON l.id = p.settlement_line_id
      WHERE p.status = 'pending' AND p.amount_cents > 0 AND l.stripe_transfer_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM transfer_reversal_orders o WHERE o.refund_line_id = p.id)`,
    todo: 'The recipient still has money that the buyer got back, and nothing asks for it. Look in Stripe, then somebody has to take it back by hand.' },
  { check: 'sales whose parts are not the whole', blocks: true, sql: 'SELECT s.id FROM settlements s LEFT JOIN settlement_lines l ON l.settlement_id = s.id GROUP BY s.id, s.gross_cents HAVING COALESCE(SUM(l.amount_cents), 0) <> s.gross_cents', todo: 'Compare the sale with Stripe.' },
  { check: 'sales with more given back than paid', blocks: true, sql: `SELECT s.id FROM settlements s JOIN refunds r ON r.settlement_id = s.id AND r.refund_status = 'succeeded' GROUP BY s.id, s.gross_cents HAVING SUM(r.amount_cents) > s.gross_cents`, todo: 'Compare the refunds with Stripe.' },

  // This API refuses these rows. No money is lost, and most of them can be put right only here, after the move.
  { check: 'lots for sale that are not in EUR', blocks: false, sql: `SELECT id FROM art_lots WHERE ${NOT_EUR()} AND ${FOR_SALE}`, todo: 'Nobody can buy them here. Take the lot back and put the work up again in EUR, at a price the seller agrees to.' },
  { check: 'lots for sale with an unknown split profile', blocks: false, sql: `SELECT id FROM art_lots WHERE ${UNKNOWN_PROFILE} AND ${FOR_SALE}`, todo: 'Nobody can buy them here. Take the lot back and put the work up again.' },
  { check: 'lots with a fixed price or offers, and a split profile for auctions only', blocks: false, sql: `SELECT id FROM art_lots WHERE NOT ${UNKNOWN_PROFILE} AND split_profile_key <> '${STANDARD_PROFILE}' AND sale_mode <> 'auction' AND ${FOR_SALE}`, todo: `Outside an auction only '${STANDARD_PROFILE}' is possible. Ask the seller, then put the work up again.` },
  { check: 'auctions to come that are not in EUR', blocks: false, sql: `SELECT id FROM auctions WHERE ${NOT_EUR()} AND status IN ('draft', 'published')`, todo: 'They cannot open here. Take the lots out, set the auction to EUR, and add lots in EUR.' },
  { check: 'offers that wait for an answer and are not in EUR', blocks: false, sql: `SELECT id FROM sell_now_offers WHERE ${NOT_EUR()} AND status IN ('submitted', 'countered')`, todo: 'They cannot be accepted here. Reject them.' },
  { check: 'accepted offers that are not in EUR', blocks: false, sql: `SELECT id FROM sell_now_offers WHERE ${NOT_EUR()} AND status = 'accepted'`, todo: 'The buyer cannot pay them here. The staff ends the unpaid sale in this API, and the work is put up again in EUR.' },
  // The lot counts as sold already, so the checks of lots do not see it.
  { check: 'won lots that are not paid and cannot be settled', blocks: false, sql: `
      SELECT i.id FROM auction_items i JOIN auctions a ON a.id = i.auction_id JOIN art_lots l ON l.id = i.art_lot_id LEFT JOIN reserves r ON r.auction_item_id = i.id
      WHERE (${NOT_EUR('a.currency')} OR ${UNKNOWN_PROFILE})
        AND ((i.status = 'sold' AND i.fulfillment_status IN ('none', 'awaiting_payment')) OR (i.status = 'reserve_not_met' AND COALESCE(r.status, 'not_reached') IN ('not_reached', 'counter_offered')))`,
    todo: 'The auction is not in EUR, or the split profile does not exist. Do not take the money. In this API the staff ends the unpaid sale, or the seller declines the last bid. Then the work is put up again.' },
  { check: 'books for sale that are not in EUR', blocks: false, sql: `SELECT id FROM books WHERE ${NOT_EUR()} AND price_cents > 0 AND is_free = 0 AND deleted_at IS NULL AND status = 'published'`, todo: 'Nobody can buy them here until the staff sets them to EUR. Check the price.' },
  { check: 'offers that count as paid without a payment', blocks: false, sql: `SELECT id FROM sell_now_offers WHERE status IN ('paid', 'delivered', 'closed') AND stripe_payment_intent_id IS NULL`, todo: 'Somebody confirmed them by hand, and they have no settlement. When Stripe has the payment, use "node dist/commands/process-event.js --offer <number>". Otherwise somebody has to divide the money by hand.' },

  // Nothing breaks, but somebody will ask.
  { check: 'lots that are open for bids now', blocks: false, sql: `SELECT id FROM auction_items WHERE status = 'open'`, todo: 'Better move when no auction runs.' },
  { check: 'accounts whose password cannot be read', blocks: false, sql: `SELECT id FROM users WHERE password NOT REGEXP '^[$]2[aby][$]' AND email NOT LIKE '%@erased.invalid'`, todo: 'These people have to use "Forgot your password?".' },
  { check: 'works with an image and no small copies', blocks: false, sql: `SELECT id FROM artworks WHERE primary_image_status = 'confirmed' AND COALESCE(JSON_LENGTH(image_derivatives), 0) = 0`, todo: 'The website shows only the copies. Upload the image again, or let Laravel make them.' },
  { check: 'no admin with a confirmed e-mail address', blocks: false, sql: `SELECT 1 AS id FROM DUAL WHERE NOT EXISTS (SELECT 1 FROM users WHERE role = 'admin' AND email_verified_at IS NOT NULL)`, todo: 'Nobody would get the e-mails about problems.' },
];

/** The names in the first migration are the Laravel migrations that this API knows. */
const knownToApi = () => [...readFileSync('prisma/migrations/0_laravel_baseline/migration.sql', 'utf8').matchAll(/^ {2}\(\d+, '(\w+)', 1\)/gm)].map(([, name]) => name!);

export async function checkData(db: Reader): Promise<Finding[]> {
  const names = async (sql: string) => (await db.$queryRawUnsafe<{ name: string }[]>(sql)).map(({ name }) => name);
  const tables = await names('SELECT table_name AS name FROM information_schema.tables WHERE table_schema = DATABASE()');
  if (!tables.includes('migrations') || !tables.includes('users')) throw new Error('This is not a database of the platform. A new one is made by "npx prisma migrate deploy".');
  const findings: Finding[] = [];
  const add = (check: string, blocks: boolean, rows: string[], todo: string) => { if (rows.length) findings.push({ check, blocks, count: rows.length, examples: rows.slice(0, 5), todo }); };

  const known = knownToApi();
  const done = await names('SELECT migration AS name FROM migrations');
  const missing = known.filter((name) => !done.includes(name));
  add('migrations of Laravel that did not run', true, missing, 'Run "php artisan migrate" first.');
  add('migrations of Laravel that this API does not know', true, done.filter((name) => !known.includes(name)), 'Use the version of the API that belongs to them.');
  // Without its tables the other questions cannot be asked.
  if (missing.length) return findings;

  const applied = tables.includes('_prisma_migrations') ? await names('SELECT migration_name AS name FROM _prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL') : [];
  const own = readdirSync('prisma/migrations', { withFileTypes: true }).filter((entry) => entry.isDirectory()).map(({ name }) => name).sort();
  add('migrations of this API that did not run', true, own.filter((name) => !applied.includes(name)),
    applied.includes(own[0]!) ? 'Run "npx prisma migrate deploy".' : `Run "npx prisma migrate resolve --applied ${own[0]}" once, then "npx prisma migrate deploy".`);

  const marks = (await names(`SELECT column_name AS name FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'transfer_outbox'`)).includes('external_ref');
  for (const { check, blocks, sql, todo } of checks(marks)) {
    const [row] = await db.$queryRawUnsafe<{ count: bigint; examples: string | null }[]>(
      `SELECT COUNT(*) AS count, SUBSTRING_INDEX(GROUP_CONCAT(id ORDER BY id), ',', 5) AS examples FROM (${sql}) AS found`);
    if (row!.count > 0n) findings.push({ check, blocks, count: Number(row!.count), examples: row!.examples!.split(','), todo });
  }
  return findings;
}

/** Every connection of this client can only read. The other options of the address, such as `ssl`, stay. */
export function readOnlyClient(address: string): PrismaClient {
  const url = new URL(address);
  url.searchParams.set('initSql', 'SET@@session.tx_read_only=1'); // the driver would keep a "+" for a space
  url.searchParams.set('connectionLimit', '1');
  return new PrismaClient({ adapter: new PrismaMariaDb(url.toString()) });
}

async function main(): Promise<void> {
  if (!process.env.DATABASE_URL) throw new Error('Set DATABASE_URL.');
  const db = readOnlyClient(process.env.DATABASE_URL);
  try {
    const findings = await checkData(db);
    for (const { check, blocks, count, examples, todo } of findings)
      console.log(`${blocks ? 'FIRST' : 'look '}  ${count} ${check}: ${examples.join(', ')}${count > examples.length ? ', …' : ''}\n       ${todo}`);
    const blocking = findings.filter(({ blocks }) => blocks).length;
    const rest = findings.length - blocking;
    console.log((blocking ? `${blocking} thing(s) have to be done before the move.` : 'Nothing stands in the way of the move.') + (rest ? ` Somebody has to look at ${rest} more.` : ''));
    if (blocking) process.exitCode = 1;
  } finally {
    await db.$disconnect();
  }
}

if (/check-data(\.js)?$/.test(process.argv[1] ?? '')) main().catch((error: Error) => { console.error(error.message); process.exitCode = 1; });
