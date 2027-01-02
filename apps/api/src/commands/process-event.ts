/**
 * Processes an event from Stripe that is stored in `webhook_events` once more, as if Stripe had sent it again.
 * Stripe itself sends an old event again only for 15 days (30 with its command line tool).
 *
 *   node dist/commands/process-event.js 123            the number of a row that is not finished
 *   node dist/commands/process-event.js 123 --again    also a row that counts as processed
 *   node dist/commands/process-event.js --offer 45     the payment of an offer that has no settlement
 *
 * It writes down what has happened at Stripe: a sale with its later refund, or a payout. It never takes money.
 */
import 'reflect-metadata';
import { parseArgs } from 'node:util';
import { EmailService } from '../email/email.service';
import { PrismaService } from '../prisma.service';
import { ConnectedPayoutService } from '../settlement/connected-payout.service';
import { CreateSettlement } from '../settlement/create-settlement';
import { FinalizeBookPurchaseService } from '../settlement/finalize-book-purchase.service';
import { RefundService } from '../settlement/refund.service';
import { SettleAuctionService } from '../settlement/settle-auction.service';
import { SettleSellNowService } from '../settlement/settle-sell-now.service';
import { WebhookHandlerService } from '../settlement/webhook-handler.service';
import { StripeService } from '../stripe/stripe.service';

const settled = (prisma: PrismaService, payment: string) =>
  prisma.settlements.findUnique({ where: { stripe_payment_intent_id: payment }, select: { id: true } });

async function processOnce(prisma: PrismaService, handler: WebhookHandlerService, id: bigint, again: boolean): Promise<{ type: string; object: any }> {
  const event = await prisma.webhook_events.findUnique({ where: { id }, select: { type: true, status: true, payload: true } });
  if (!event) throw new Error(`There is no event ${id} in webhook_events.`);
  if (event.type === 'payment_intent.amount_capturable_updated')
    throw new Error(`Event ${id} would take the money of the winning bids of an auction. This command does not do that.`);
  const before = event.status === 'processed';
  if (before) {
    if (!again) throw new Error(`Event ${id} counts as processed. Add --again to process it anyway.`);
    await prisma.webhook_events.updateMany({ where: { id, status: 'processed' }, data: { status: 'failed', error: 'Started again by a person.', updated_at: new Date() } });
  }
  try {
    if (!await handler.processWebhookEvent(Number(id))) throw new Error(`Another process is working on event ${id}.`);
    const after = await prisma.webhook_events.findUniqueOrThrow({ where: { id }, select: { status: true, error: true } });
    if (after.status !== 'processed') throw new Error(after.error ?? `Event ${id} is ${after.status}.`);
  } catch (error) {
    // It was over before, and a try that failed does not make it open work again.
    if (before) await prisma.webhook_events.updateMany({ where: { id, status: { in: ['received', 'failed'] } }, data: { status: 'processed' } });
    throw error;
  }
  await prisma.webhook_events.updateMany({ where: { id, status: 'processed' }, data: { error: null } });
  return { type: event.type, object: JSON.parse(event.payload).data?.object ?? {} };
}

/** Gives back what was processed. Fails when money came and still belongs to no sale. */
export async function processEvent(prisma: PrismaService, handler: WebhookHandlerService, id: bigint, again = false): Promise<string[]> {
  const { type, object } = await processOnce(prisma, handler, id, again);
  const checkout = type.startsWith('checkout.session.');
  if (checkout && object.payment_status === 'unpaid') return [`${type} (${id}), which says that the money has not come`];
  const done = [`${type} (${id})`];
  const payment: string | null | undefined = type === 'payment_intent.succeeded' ? object.id : checkout ? object.payment_intent : null;
  if (!payment) return done;
  if (!await settled(prisma, payment))
    throw new Error(`Event ${id} is processed, but nothing was written: no sale that can be settled belongs to this payment. ${type === 'payment_intent.succeeded' ? 'For an offer or a book use the event of its checkout.' : 'Look at the status of the offer or the purchase.'}`);

  // What came after the payment found no sale at that time: that it is complete, and that it was given back.
  const later = await prisma.$queryRaw<{ id: bigint }[]>`
    SELECT id FROM webhook_events
    WHERE id <> ${id} AND status <> 'processing' AND ((type = 'payment_intent.succeeded' AND JSON_VALUE(payload, '$.data.object.id') = ${payment})
      OR (type = 'charge.refunded' AND JSON_VALUE(payload, '$.data.object.payment_intent') = ${payment})) ORDER BY id`;
  for (const one of later) done.push(`${(await processOnce(prisma, handler, one.id, true)).type} (${one.id})`);
  return done;
}

/** The payment of an offer, also when its event counts as processed. */
export async function processOffer(prisma: PrismaService, handler: WebhookHandlerService, offerId: bigint): Promise<string[]> {
  const offer = await prisma.sell_now_offers.findUnique({ where: { id: offerId }, select: { stripe_checkout_session_id: true, stripe_payment_intent_id: true } });
  if (!offer) throw new Error(`There is no offer ${offerId}.`);
  const [event] = await prisma.$queryRaw<{ id: bigint }[]>`
    SELECT id FROM webhook_events
    WHERE (type LIKE 'checkout.session.%' AND JSON_VALUE(payload, '$.data.object.payment_status') = 'paid' AND JSON_VALUE(payload, '$.data.object.id') = ${offer.stripe_checkout_session_id})
      OR (type = 'payment_intent.succeeded' AND JSON_VALUE(payload, '$.data.object.id') = ${offer.stripe_payment_intent_id})
    ORDER BY type LIKE 'checkout.session.%' DESC, id DESC LIMIT 1`;
  if (!event) throw new Error(`No stored event says that offer ${offerId} was paid. Look for the payment in Stripe.`);
  return processEvent(prisma, handler, event.id, true);
}

/** As in SettlementModule, without the rest of the application: no timed work starts. */
export function eventHandler(prisma: PrismaService, stripe = new StripeService(), email = new EmailService()): WebhookHandlerService {
  const writer = new CreateSettlement(prisma);
  return new WebhookHandlerService(
    prisma, email, new RefundService(prisma), new SettleSellNowService(prisma, writer), new SettleAuctionService(prisma, stripe, writer),
    new FinalizeBookPurchaseService(prisma, writer), new ConnectedPayoutService(prisma), stripe,
  );
}

async function main(): Promise<void> {
  const { values, positionals: [id] } = parseArgs({ allowPositionals: true, options: { again: { type: 'boolean', default: false }, offer: { type: 'string' } } });
  if (!/^\d+$/.test(values.offer ?? id ?? '') || (values.offer && id)) throw new Error('Usage: node dist/commands/process-event.js <number in webhook_events> [--again], or --offer <number of the offer>');
  const prisma = new PrismaService();
  try {
    const handler = eventHandler(prisma);
    const done = await (values.offer ? processOffer(prisma, handler, BigInt(values.offer)) : processEvent(prisma, handler, BigInt(id!), values.again));
    console.log(`Processed: ${done.join(', ')}.`);
  } finally {
    await prisma.$disconnect();
  }
}

if (/process-event(\.js)?$/.test(process.argv[1] ?? '')) main().catch((error: Error) => { console.error(error.message); process.exitCode = 1; });
