/**
 * After a database was restored from a backup, and before the background jobs run again.
 * What happened after the backup is not in the database, but it is at Stripe.
 *
 *   node dist/commands/after-restore.js [--auctions-until=2027-01-05T18:00:00Z]
 *
 * 1. Leaves out the numbers that new rows may have had after the backup. Stripe knows some of them: of an offer, for example.
 * 2. Asks Stripe for the events of the last 30 days that are not here, and processes them: sales, refunds and payouts.
 * 3. Stops transfers that may have been sent after the backup, so that nobody is paid twice. A person looks in Stripe first.
 * 4. Says which auctions have lost bids. With --auctions-until they get a new end, so that people can bid again.
 *
 * It never takes money. Run it again at any time: what is done is not done twice.
 */
import 'reflect-metadata';
import { parseArgs } from 'node:util';
import { EmailService } from '../email/email.service';
import { PrismaService } from '../prisma.service';
import { HANDLED_EVENTS, type WebhookHandlerService } from '../settlement/webhook-handler.service';
import { StripeService } from '../stripe/stripe.service';
import { eventHandler } from './process-event';

/** What docker-compose.nestjs.yml uses when there is no key. */
const NO_KEY = 'sk_test_not_set';
/** Stripe does not give older ones. */
export const DAYS = 30;
/** It would take the money of the winning bids of an auction, and here it says that somebody has bid. */
const A_BID = 'payment_intent.amount_capturable_updated';
type Event = { id: string; type: string; created: number; data: { object: any } };
type Events = Pick<StripeService, 'events'>;
export interface Missed { processed: number; open: bigint[]; withoutSale: number; lostBids: number }

/** New rows get numbers that are higher by this. More rows than this after a backup are not likely. */
const GAP = 10_000n;
export async function skipNumbers(prisma: PrismaService, only?: string[]): Promise<number> {
  const tables = await prisma.$queryRaw<{ name: string; id: string; next: bigint | null }[]>`
    SELECT t.table_name AS name, c.column_name AS id, t.auto_increment AS next FROM information_schema.tables t
    JOIN information_schema.columns c ON c.table_schema = t.table_schema AND c.table_name = t.table_name AND c.extra LIKE '%auto_increment%' AND c.data_type = 'bigint'
    WHERE t.table_schema = DATABASE() ORDER BY t.table_name`;
  const chosen = tables.filter(({ name }) => !only || only.includes(name));
  for (const { name, id, next } of chosen) {
    const [{ top }] = await prisma.$queryRawUnsafe<{ top: bigint | null }[]>(`SELECT MAX(\`${id}\`) AS top FROM \`${name}\``) as [{ top: bigint | null }];
    const first = BigInt(top ?? 0) + GAP;
    if (BigInt(next ?? 0) < first) await prisma.$executeRawUnsafe(`ALTER TABLE \`${name}\` AUTO_INCREMENT = ${first}`);
  }
  return chosen.length;
}

/**
 * The page on which the buyer paid can be newer than the backup. Without its number the sale stays unpaid, and the buyer
 * could pay again. It is the same offer: `skipNumbers` lets no other one have this number.
 */
async function rememberCheckouts(prisma: PrismaService, events: Event[]): Promise<void> {
  for (const { type, data: { object: page } } of events) {
    if (!type.startsWith('checkout.session.') || page.payment_status !== 'paid' || !Number.isSafeInteger(page.amount_total)) continue;
    const { sell_now_offer_id: offer, book_purchase_id: purchase } = page.metadata ?? {};
    if (/^\d+$/.test(offer ?? '')) await prisma.$executeRaw`
      UPDATE sell_now_offers SET stripe_checkout_session_id = ${page.id}
      WHERE id = ${BigInt(offer)} AND status = 'accepted' AND stripe_payment_intent_id IS NULL AND COALESCE(agreed_price_cents, offered_price_cents) = ${page.amount_total}`;
    if (/^\d+$/.test(purchase ?? '')) await prisma.$executeRaw`
      UPDATE book_purchases SET stripe_checkout_session_id = ${page.id}
      WHERE id = ${BigInt(purchase)} AND status = 'pending' AND stripe_payment_intent_id IS NULL AND gross_cents = ${page.amount_total}`;
  }
}

/** Stores the events that are not here and processes them, the oldest first. */
export async function missedEvents(prisma: PrismaService, stripe: Events, handler: WebhookHandlerService, now = new Date()): Promise<Missed> {
  const missed: Event[] = [];
  const look = async (some: Event[]) => {
    const known = new Set((await prisma.webhook_events.findMany({ where: { stripe_event_id: { in: some.map(({ id }) => id) } }, select: { stripe_event_id: true } })).map((row) => row.stripe_event_id));
    missed.push(...some.filter(({ id }) => !known.has(id)));
  };
  let some: Event[] = [];
  for await (const event of stripe.events(HANDLED_EVENTS, new Date(now.getTime() - DAYS * 864e5))) {
    some.push(event as Event);
    if (some.length === 100) { await look(some); some = []; }
  }
  await look(some);
  missed.reverse().sort((a, b) => a.created - b.created); // Stripe gives the newest first

  const bids = [...new Set(missed.filter(({ type }) => type === A_BID).map(({ data }) => data.object.id as string))];
  const here = await prisma.bid.findMany({ where: { stripe_payment_intent_id: { in: bids } }, distinct: ['stripe_payment_intent_id'], select: { id: true } });

  let open: bigint[] = [];
  const events = missed.filter(({ type }) => type !== A_BID);
  await rememberCheckouts(prisma, events);
  for (const event of events) {
    const { id } = await prisma.webhook_events.create({
      data: { stripe_event_id: event.id, type: event.type, payload: JSON.stringify(event), status: 'received', created_at: now, updated_at: now }, select: { id: true },
    });
    open.push(id);
  }
  // Two rounds, because one event can wait for another: a refund for its sale.
  for (let round = 0; round < 2 && open.length; round++) {
    for (const id of open) await handler.processWebhookEvent(Number(id)).catch(() => undefined); // its row says why
    open = (await prisma.webhook_events.findMany({ where: { id: { in: open }, status: { not: 'processed' } }, orderBy: { id: 'asc' }, select: { id: true } })).map(({ id }) => id);
  }
  const paid = [...new Set(events.flatMap(({ type, data: { object } }) => (type === 'payment_intent.succeeded' ? [object.id] : type.startsWith('checkout.session.') && object.payment_status === 'paid' ? [object.payment_intent] : [])).filter(Boolean))] as string[];
  const settled = await prisma.settlements.count({ where: { stripe_payment_intent_id: { in: paid } } });
  return { processed: events.length - open.length, open, withoutSale: paid.length - settled, lostBids: bids.length - here.length };
}

/**
 * A transfer that was not tried before the backup can have been sent after it, and this database does not know its mark.
 * As tried without a mark, the next run of the job gives it to a person instead of sending it.
 */
export const stopTransfers = (prisma: PrismaService): Promise<number> =>
  prisma.$executeRaw`UPDATE transfer_outbox SET attempt = 1, updated_at = ${new Date()} WHERE status = 'pending' AND attempt = 0 AND external_ref IS NULL AND stripe_transfer_id IS NULL`;

export interface Running { id: bigint; over: boolean; lots: number }
/** Auctions with lots that are open for bids. The lots of one that is over close as soon as the background jobs run. */
export async function runningAuctions(prisma: PrismaService, until?: Date, now = new Date()): Promise<Running[]> {
  const where = { items: { some: { status: 'open' as const } } };
  if (until) await prisma.auction.updateMany({ where: { ...where, ends_at: { lt: until } }, data: { ends_at: until, updated_at: now } });
  const auctions = await prisma.auction.findMany({ where, orderBy: { id: 'asc' }, select: { id: true, ends_at: true, _count: { select: { items: { where: { status: 'open' } } } } } });
  return auctions.map(({ id, ends_at, _count }) => ({ id, over: ends_at <= now, lots: _count.items }));
}

export function untilOf(text: string | undefined, now = new Date()): Date | undefined {
  if (text === undefined) return undefined;
  const until = new Date(text);
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d)?(Z|[+-]\d\d:\d\d)$/.test(text) || Number.isNaN(until.getTime())) throw new Error('--auctions-until has to be a moment with its time zone, such as 2027-01-05T18:00:00Z.');
  if (until <= now) throw new Error('--auctions-until has passed already.');
  return until;
}

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { 'auctions-until': { type: 'string' } } });
  const until = untilOf(values['auctions-until']);
  const prisma = new PrismaService();
  const say = (text: string) => console.log(`- ${text}`);
  try {
    say(`New rows in ${await skipNumbers(prisma)} tables get numbers that nobody had before the restore.`);
    const stripe = new StripeService();
    if (stripe.enabled && process.env.STRIPE_SECRET_KEY !== NO_KEY) {
      const newest = await prisma.webhook_events.findFirst({ orderBy: { id: 'desc' }, select: { created_at: true } });
      if (!newest?.created_at || newest.created_at.getTime() < Date.now() - DAYS * 864e5)
        say(`The newest event from Stripe in this backup is older than ${DAYS} days, or there is none. Stripe does not give older ones: compare the payments by hand.`);
      try {
        const { processed, open, withoutSale, lostBids } = await missedEvents(prisma, stripe, eventHandler(prisma, stripe, new EmailService()));
        say(`${processed} event(s) from Stripe that were not here are processed.`);
        if (open.length) say(`${open.length} could not be processed: ${open.slice(0, 20).join(', ')} in webhook_events. The column "error" says why.`);
        if (withoutSale) say(`${withoutSale} payment(s) belong to no sale here, because the offer or the purchase was made after the backup. "node dist/commands/check-data.js" names their events.`);
        if (lostBids) say(`${lostBids} bid(s) were given after the backup and are lost. Their money is only reserved, and the background jobs release it. These people have to bid again.`);
      } catch (error) {
        // The other steps are right without it, and this one is asked for again.
        process.exitCode = 1;
        say(`NOT DONE: Stripe was not asked what happened after the backup. ${(error as Error).message} Use this command again before the background jobs run.`);
      }
    } else {
      say('There is no key of Stripe, so nobody was asked about payments after the backup.');
    }
    const stopped = await stopTransfers(prisma);
    if (stopped) say(`${stopped} transfer(s) may have been sent after the backup. They become "failed" when the background jobs run. Look in Stripe before you send one again.`);
    for (const { id, over, lots } of await runningAuctions(prisma, until))
      say(`Auction ${id} has ${lots} lot(s) open for bids. ${over ? 'It is over: they close with the bids of the backup as soon as the background jobs run. --auctions-until gives it a new end.' : 'It goes on with the bids of the backup.'}`);
    say('When all this is right, start the API with its background jobs (SCHEDULER_ENABLED).');
  } finally {
    await prisma.$disconnect();
  }
}

if (/after-restore(\.js)?$/.test(process.argv[1] ?? '')) main().catch((error: Error) => { console.error(error.message); process.exitCode = 1; });
