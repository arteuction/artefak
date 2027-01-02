/**
 * After a database was restored from a backup, before people use the website and before the background jobs run again.
 * What happened after the backup is not in the database, but it is at Stripe.
 *
 *   node dist/commands/after-restore.js [--auctions-until=2027-01-05T18:00:00Z]
 *
 * 1. Leaves out the numbers that rows may have had after the backup. Stripe knows some of them: of an offer, for example.
 * 2. Asks Stripe for the events of the last 30 days and processes those that are not here: sales, then refunds and payouts.
 * 3. Finds the transfers that were sent after the backup, so that nobody is paid twice.
 * 4. Takes works off sale that somebody has paid for in a sale that is lost.
 * 5. Says which auctions have lost bids. With --auctions-until they get a new end, so that people can bid again.
 *
 * It never takes money. When it stops in the middle, use it again: what is done is not done twice.
 */
import 'reflect-metadata';
import { parseArgs } from 'node:util';
import { releaseOutbid } from '../auction/undecided-bids';
import { logged } from '../common/activity-log';
import { moneyText } from '../common/money-text';
import { appUrl } from '../common/public-urls';
import { EmailService } from '../email/email.service';
import { PrismaService } from '../prisma.service';
import { adoptCheckout } from '../settlement/adopt-checkout';
import { CreateSettlement } from '../settlement/create-settlement';
import { SettleAuctionService } from '../settlement/settle-auction.service';
import { HANDLED_EVENTS, type WebhookHandlerService } from '../settlement/webhook-handler.service';
import { StripeService, type SentTransfer } from '../stripe/stripe.service';
import { eventHandler } from './process-event';

/** What docker-compose.nestjs.yml uses when there is no key. */
const NO_KEY = 'sk_test_not_set';
/** Stripe does not give older events. */
export const DAYS = 30;
const DAY = 864e5;
/** Stripe releases reserved money after this time. */
const RESERVED_DAYS = 7;
/** Money was reserved for a bid. Processing it would take the money of the winning bids, and here it says that somebody has bid. */
const A_BID = 'payment_intent.amount_capturable_updated';

type Event = { id: string; type: string; created: number; data: { object: any } };
type Asked = Pick<StripeService, 'enabled' | 'events' | 'transfers' | 'retrievePaymentIntent' | 'cancelPaymentIntent'>;
type Auctions = Pick<SettleAuctionService, 'execute'>;
type Paid = { payment: string; cents: number; currency: string; event: string; metadata: Record<string, string> };

/** Money that belongs to no sale in this database. */
export interface Unknown { payment: string; cents: number; currency: string; about: string; lot: bigint | null; outcome: 'off sale' | 'leads' | 'sold' | 'not for sale' | null }
export interface Missed { processed: number; open: bigint[]; unknown: Unknown[]; lostBids: number; found: number; stopped: number; ended: Set<bigint> }

const numberOf = (text: unknown): bigint | null => (/^\d{1,18}$/.test(String(text ?? '')) ? BigInt(text as string) : null);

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
    // The next number can be far above the last row: after an earlier restore, or when the newest rows were deleted.
    const last = [BigInt(top ?? 0), BigInt(next ?? 1) - 1n].reduce((a, b) => (a > b ? a : b));
    await prisma.$executeRawUnsafe(`ALTER TABLE \`${name}\` AUTO_INCREMENT = ${last + GAP + 1n}`);
  }
  return chosen.length;
}

/**
 * What was sent after the backup still waits here. A row whose number Stripe knows gets the mark of that transfer: the
 * job then finds it, and sends nothing. A sale that is lost, and that was written again, has another row. When a
 * transfer could be its own, a person decides.
 */
export async function findTransfers(prisma: PrismaService, sent: SentTransfer[], now = new Date()): Promise<{ found: number; stopped: number }> {
  const numbers = sent.flatMap(({ outboxId }) => numberOf(outboxId) ?? []);
  const here = new Set((await prisma.transfer_outbox.findMany({ where: { id: { in: numbers } }, select: { id: true } })).map(({ id }) => String(id)));
  const lost = sent.filter(({ outboxId }) => !here.has(outboxId ?? ''));
  const waiting = { status: 'pending' as const, attempt: 0, external_ref: null, stripe_transfer_id: null };
  let [found, stopped] = [0, 0];
  for (const { id, amount_cents: cents, currency, stripe_account_id: account } of await prisma.transfer_outbox.findMany({ where: waiting })) {
    const own = sent.find(({ outboxId }) => outboxId === String(id));
    const like = lost.find((other) => other.destination === account && other.amountCents === Number(cents) && other.currency === currency.toUpperCase());
    if (!own && !like) continue;
    const marked = own?.externalRef?.startsWith(`to-${id}-`);
    const { count } = await prisma.transfer_outbox.updateMany({
      where: { id, ...waiting },
      data: {
        attempt: 1, updated_at: now,
        ...(marked ? { external_ref: own!.externalRef, next_attempt_at: now }
          : { status: 'failed', next_attempt_at: null, last_error: `Perhaps sent before the restore: ${(own ?? like)!.id}. Look in Stripe before it is sent again.` }),
      },
    });
    if (marked) found += count; else stopped += count;
  }
  return { found, stopped };
}

/** A winner who reserved the money again after the backup must not be asked once more. */
async function rememberRenewals(prisma: PrismaService, stripe: Asked, events: Event[]): Promise<void> {
  for (const { data: { object: { id, metadata } } } of events) {
    const bidId = metadata?.re_authorization === 'true' ? numberOf(metadata.bid_id) : null;
    if (bidId === null) continue;
    const expired = { id: bidId, status: 'won' as const, payment_status: 'authorization_expired' as const };
    const bid = await prisma.bid.findFirst({ where: expired, select: { amount_cents: true } });
    if (!bid) continue;
    const { status, amountCents, createdAt } = await stripe.retrievePaymentIntent(id);
    if (BigInt(amountCents) !== bid.amount_cents || !['requires_capture', 'succeeded'].includes(status)) continue;
    await prisma.bid.updateMany({
      where: expired,
      data: { stripe_payment_intent_id: id, payment_status: 'authorized', authorization_expires_at: new Date(createdAt.getTime() + RESERVED_DAYS * DAY), updated_at: new Date() },
    });
  }
}

/** Somebody has paid for this lot, and their sale is lost. Nobody else may get it before a person has decided. */
async function takeOffSale(prisma: PrismaService, stripe: Asked, lotId: bigint, now: Date): Promise<Unknown['outcome']> {
  // The same order of locks as when a lot is sold: its auction items, then the lot.
  const { outcome, freed } = await prisma.$transaction(async (tx) => {
    const items = await tx.$queryRaw<{ id: bigint; status: string }[]>`SELECT id, status FROM auction_items WHERE art_lot_id = ${lotId} ORDER BY id FOR UPDATE`;
    const [lot] = await tx.$queryRaw<{ status: string }[]>`SELECT status FROM art_lots WHERE id = ${lotId} FOR UPDATE`;
    const ids = items.filter(({ status }) => status === 'pending' || status === 'open').map(({ id }) => id);
    if (lot?.status === 'sold') return { outcome: 'sold' as const, freed: [] };
    if (!lot || (!ids.length && !['active', 'catalogued', 'scheduled'].includes(lot.status))) return { outcome: 'not for sale' as const, freed: [] };
    await tx.auctionItem.updateMany({ where: { id: { in: ids } }, data: { status: 'canceled', updated_at: now } });
    await tx.bid.updateMany({ where: { auction_item_id: { in: ids }, status: 'accepted' }, data: { status: 'outbid', updated_at: now } });
    await logged(tx, 'art_lots', lotId, () => tx.art_lots.update({ where: { id: lotId }, data: { status: 'approved', updated_at: now } })); // from there the staff can put it on sale again
    return { outcome: 'off sale' as const, freed: ids };
  }, { isolationLevel: 'ReadCommitted' });
  await releaseOutbid(prisma, stripe as StripeService, freed);
  return outcome;
}

/** Processes what is at Stripe and not here. Fails as a whole when Stripe does not answer. */
export async function missedEvents(prisma: PrismaService, stripe: Asked, handler: WebhookHandlerService, auctions: Auctions, now = new Date()): Promise<Missed> {
  const since = new Date(now.getTime() - DAYS * DAY);
  const sent: SentTransfer[] = [];
  for await (const transfer of stripe.transfers(since)) sent.push(transfer);

  const all: Event[] = [];
  for await (const event of stripe.events(HANDLED_EVENTS, since)) all.push(event as Event);
  all.reverse().sort((a, b) => a.created - b.created); // Stripe gives the newest first
  const rows = new Map<string, { id: bigint; status: string }>();
  for (let from = 0; from < all.length; from += 1000)
    for (const row of await prisma.webhook_events.findMany({ where: { stripe_event_id: { in: all.slice(from, from + 1000).map(({ id }) => id) } }, select: { id: true, stripe_event_id: true, status: true } })) rows.set(row.stripe_event_id, row);

  // Other websites can use the same account of Stripe.
  const bids = all.filter(({ type, data: { object } }) => type === A_BID && (object.metadata?.site ?? appUrl()) === appUrl());
  const missed = all.filter(({ id, type }) => type !== A_BID && rows.get(id)?.status !== 'processed');

  for (const { type, data: { object } } of missed) if (type.startsWith('checkout.session.')) await adoptCheckout(prisma, object);

  /** Stores the events, processes them, and gives back those that are not finished. */
  const process = async (events: Event[]): Promise<Event[]> => {
    for (const { id, type, ...event } of events) {
      const data = { status: 'received' as const, updated_at: now };
      const row = await prisma.webhook_events.upsert({
        where: { stripe_event_id: id }, create: { stripe_event_id: id, type, payload: JSON.stringify({ id, type, ...event }), created_at: now, ...data },
        update: {}, select: { id: true, status: true },
      });
      // One that failed for good, or that was interrupted, gets another chance.
      if (row.status === 'failed' || row.status === 'processing') await prisma.webhook_events.updateMany({ where: { id: row.id, status: row.status }, data });
      await handler.processWebhookEvent(Number(row.id)).catch(() => undefined); // its row says why
      rows.set(id, (await prisma.webhook_events.findUniqueOrThrow({ where: { id: row.id }, select: { id: true, status: true } })));
    }
    return events.filter(({ id }) => rows.get(id)!.status !== 'processed');
  };

  // Every payment of the last days, also of events that were processed before: a run can have stopped in the middle.
  const paid = new Map<string, Paid>();
  const back = new Set<string>();
  for (const { id, type, data: { object } } of all) {
    if (type === 'charge.refunded' && object.refunded === true) back.add(object.payment_intent);
    const ofBid = type === 'payment_intent.succeeded' && object.metadata?.auction_item_id && (object.metadata.site ?? appUrl()) === appUrl();
    const ofPage = type.startsWith('checkout.session.') && object.payment_status === 'paid' && object.payment_intent && String(object.success_url ?? appUrl()).startsWith(appUrl());
    const before = paid.get(object.payment_intent);
    if (ofBid) paid.set(object.id, { payment: object.id, cents: object.amount_received ?? object.amount, currency: object.currency, event: id, metadata: object.metadata });
    else if (ofPage) paid.set(object.payment_intent, { payment: object.payment_intent, cents: object.amount_total, currency: object.currency, event: id, metadata: { ...before?.metadata, ...object.metadata } });
  }
  // The payment knows more than its page: the lot, for example.
  for (const { type, data: { object } } of all) if (type === 'payment_intent.succeeded' && paid.has(object.id)) Object.assign(paid.get(object.id)!.metadata, object.metadata);

  const isRefund = ({ type }: Event) => type === 'charge.refunded' || type.startsWith('refund.');
  let left = await process(missed.filter((event) => !isRefund(event)));

  await rememberRenewals(prisma, stripe, bids);
  const won = await prisma.bid.findMany({
    where: { stripe_payment_intent_id: { in: [...paid.keys()] }, status: 'won', payment_status: 'authorized', auction_item: { auction: { status: 'closed' } } },
    select: { stripe_payment_intent_id: true, auction_item: { select: { auction_id: true } } },
  });
  // Fails for the other lots of the auction whose money was not taken. Those stay as they are.
  for (const bid of won) await auctions.execute(bid.auction_item.auction_id, paid.get(bid.stripe_payment_intent_id!)!.event).catch(() => undefined);

  // Before a refund, because it changes the amount that waits. After it too, because a smaller amount can have been sent.
  const first = await findTransfers(prisma, sent, now);
  left = await process([...left, ...missed.filter(isRefund)]);
  if (left.length) left = await process(left); // one event can wait for another
  const second = await findTransfers(prisma, sent, now);

  const settled = new Set((await prisma.settlements.findMany({ where: { stripe_payment_intent_id: { in: [...paid.keys()] } }, select: { stripe_payment_intent_id: true } })).map((row) => row.stripe_payment_intent_id));
  const unknown: Unknown[] = [];
  const ended = new Set<bigint>();
  for (const { payment, cents, currency, metadata } of paid.values()) {
    const itemId = numberOf(metadata.auction_item_id);
    const item = itemId === null ? null : await prisma.auctionItem.findUnique({ where: { id: itemId }, select: { art_lot_id: true, auction_id: true, status: true } });
    if (item) ended.add(item.auction_id); // money of a bid is taken only when its auction is over
    if (settled.has(payment) || back.has(payment)) continue;
    const offerId = numberOf(metadata.sell_now_offer_id);
    const offer = offerId === null ? null : await prisma.sell_now_offers.findUnique({ where: { id: offerId }, select: { art_lot_id: true } });
    const lot = item?.art_lot_id ?? numberOf(metadata.art_lot_id) ?? offer?.art_lot_id ?? null;
    const leader = item?.status === 'open' ? await prisma.bid.findFirst({ where: { auction_item_id: itemId!, status: 'accepted' }, orderBy: [{ amount_cents: 'desc' }, { id: 'asc' }], select: { stripe_payment_intent_id: true } }) : null;
    unknown.push({
      payment, cents, currency: currency.toUpperCase(), lot,
      about: itemId !== null ? `a bid for lot ${itemId} of auction ${metadata.auction_id}` : offerId !== null ? `offer ${offerId}` : metadata.book_purchase_id ? `purchase ${metadata.book_purchase_id} of book ${metadata.book_id}` : 'something that is not known here',
      outcome: lot === null ? null : leader?.stripe_payment_intent_id === payment ? 'leads' : await takeOffSale(prisma, stripe, lot, now),
    });
  }

  const reserved = [...new Set(bids.map(({ data }) => data.object.id as string))].filter((id) => !paid.has(id));
  const known = await prisma.bid.findMany({ where: { stripe_payment_intent_id: { in: reserved } }, distinct: ['stripe_payment_intent_id'], select: { id: true } });
  const open = left.map(({ id }) => rows.get(id)!.id);
  return { processed: missed.length - open.length, open, unknown, lostBids: reserved.length - known.length, found: first.found + second.found, stopped: first.stopped + second.stopped, ended };
}

/** Writes down a payment that was taken before. Never takes one. */
export const takesNothing = (stripe: Pick<StripeService, 'retrievePaymentIntent' | 'capturePaymentIntent'>) => ({
  async capturePaymentIntent(id: string, cents: number) {
    if ((await stripe.retrievePaymentIntent(id)).status !== 'succeeded') throw new Error('This money was not taken yet.');
    return stripe.capturePaymentIntent(id, cents); // Stripe answers with what was taken
  },
});

export interface Running { id: bigint; over: boolean; lots: number }
/** Auctions with lots that are open for bids. The lots of one that is over close as soon as the background jobs run. */
export async function runningAuctions(prisma: PrismaService, until?: Date, ended = new Set<bigint>(), now = new Date()): Promise<Running[]> {
  const where = { items: { some: { status: 'open' as const } } };
  const short = until ? await prisma.auction.findMany({ where: { ...where, id: { notIn: [...ended] }, ends_at: { lt: until } }, select: { id: true } }) : [];
  for (const { id } of short) await logged(prisma, 'auction', id, (tx) => tx.auction.update({ where: { id }, data: { ends_at: until, updated_at: now } }));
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

const OUTCOME: Record<NonNullable<Unknown['outcome']>, (lot: bigint) => string> = {
  'off sale': (lot) => `Work number ${lot} in "Lots" was for sale again, and is not any more. Put it on sale only after the money was given back.`,
  leads: () => 'This bid leads here too, so the lot goes to the same person when it closes.',
  sold: (lot) => `Work number ${lot} in "Lots" is sold here to somebody else, who may not have paid. Look at it before the website opens.`,
  'not for sale': (lot) => `Work number ${lot} in "Lots" is not for sale.`,
};

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { 'auctions-until': { type: 'string' } } });
  const until = untilOf(values['auctions-until']);
  const prisma = new PrismaService();
  const say = (text: string) => console.log(`- ${text}`);
  try {
    say(`New rows in ${await skipNumbers(prisma)} tables get numbers that nobody had before the restore.`);
    const stripe = new StripeService();
    let ended: Set<bigint> | undefined;
    if (stripe.enabled && process.env.STRIPE_SECRET_KEY !== NO_KEY) {
      const newest = await prisma.webhook_events.findFirst({ orderBy: { id: 'desc' }, select: { created_at: true } });
      if (!newest?.created_at || newest.created_at.getTime() < Date.now() - DAYS * DAY)
        say(`The newest event from Stripe in this backup is older than ${DAYS} days, or there is none. Stripe does not give older ones: compare the payments and the transfers by hand.`);
      const auctions = new SettleAuctionService(prisma, takesNothing(stripe) as StripeService, new CreateSettlement(prisma));
      const missed = await missedEvents(prisma, stripe, eventHandler(prisma, stripe, new EmailService()), auctions).catch((error: Error) => {
        throw new Error(`NOT FINISHED: ${error.message} Use this command again. Until it ends well, keep the website closed and the background jobs off.`);
      });
      ({ ended } = missed);
      say(`${missed.processed} event(s) from Stripe that were not here are processed.`);
      if (missed.open.length) say(`${missed.open.length} could not be processed: ${missed.open.slice(0, 20).join(', ')} in webhook_events. The column "error" says why.`);
      for (const { payment, cents, currency, about, lot, outcome } of missed.unknown)
        say(`PAID, AND NOT HERE: ${payment}, ${moneyText(cents, currency)}, for ${about}. Write to the buyer or give the money back in Stripe.${lot !== null && outcome ? ` ${OUTCOME[outcome](lot)}` : ''}`);
      if (missed.lostBids) say(`${missed.lostBids} bid(s) were given after the backup and are lost. Their money is only reserved, and it is released. These people have to bid again.`);
      if (missed.found) say(`${missed.found} transfer(s) that wait here were sent already. The background jobs find them, and do not send them again.`);
      if (missed.stopped) say(`${missed.stopped} transfer(s) may have been sent already. They are "failed" now. Look in Stripe before you send one again.`);
    } else {
      say('There is no key of Stripe, so nobody was asked about payments and transfers after the backup.');
    }
    for (const { id, over, lots } of await runningAuctions(prisma, until, ended))
      say(`Auction ${id} has ${lots} lot(s) open for bids. ${ended?.has(id) ? 'It has ended, and somebody has paid for a lot of it, so it gets no new end.' : over ? 'It is over: they close with the bids of the backup as soon as the background jobs run. --auctions-until gives it a new end.' : 'It goes on with the bids of the backup.'}`);
  } finally {
    await prisma.$disconnect();
  }
}

if (/after-restore(\.js)?$/.test(process.argv[1] ?? '')) main().catch((error: Error) => { console.error(error.message); process.exitCode = 1; });
