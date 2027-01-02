import { ForbiddenException, Logger } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import type { PrismaService } from '../prisma.service';
import { appendDomainEvent } from '../settlement/append-domain-event';
import type { StripeService } from '../stripe/stripe.service';

const logger = new Logger('UndecidedBids');

/** A highest bid below the reserve waits for the seller. Until then the lot may still be sold to that bidder. */
export const UNDECIDED = { status: 'reserve_not_met', reserves: { is: { status: { in: ['not_reached', 'counter_offered'] } } } } satisfies Prisma.AuctionItemWhereInput;

/**
 * Ends the bids of a lot that wait for the seller, because the lot goes to somebody else. Otherwise the
 * seller could still accept one, and the lot would be sold twice. The caller holds the locks: the auction
 * items of the lot, then the lot. After the commit it gives the returned items to `releaseOutbid`.
 */
export async function declineUndecided(tx: Prisma.TransactionClient, lotId: bigint, actorId: number | null, now: Date): Promise<bigint[]> {
  const items = await tx.auctionItem.findMany({ where: { art_lot_id: lotId, ...UNDECIDED }, select: { id: true, reserves: { select: { id: true } } } });
  for (const { id, reserves } of items) await declineReserve(tx, id, reserves!.id, actorId, now);
  return items.map(({ id }) => id);
}

/** The highest bid of one auction item does not win. The caller holds the lock of the item. */
export async function declineReserve(tx: Prisma.TransactionClient, itemId: bigint, reserveId: bigint, actorId: number | null, now: Date) {
  if (actorId !== null && await tx.bid.count({ where: { auction_item_id: itemId, status: 'accepted', user_id: BigInt(actorId) } }))
    throw new ForbiddenException('Nobody decides about their own bid.');
  const reserve = await tx.reserves.update({ where: { id: reserveId }, data: { status: 'declined', decided_by: actorId, decided_at: now, updated_at: now } });
  await tx.bid.updateMany({ where: { auction_item_id: itemId, status: 'accepted' }, data: { status: 'outbid', updated_at: now } });
  await appendDomainEvent(tx, {
    aggregateType: 'Reserve', aggregateId: reserveId, eventType: 'reserve.declined',
    payload: { auction_item_id: Number(itemId), decided_by: actorId }, idempotencyKey: `reserve.declined:${reserveId}`,
  });
  return reserve;
}

/** Frees the money that is reserved on the cards of everybody who did not win. Never inside a transaction. */
export async function releaseOutbid(prisma: PrismaService, stripe: StripeService, itemIds: bigint[]): Promise<void> {
  if (!stripe.enabled || itemIds.length === 0) return;
  const bids = await prisma.bid.findMany({
    where:  { auction_item_id: { in: itemIds }, status: 'outbid', stripe_payment_intent_id: { not: null } },
    select: { stripe_payment_intent_id: true },
  });
  for (const bid of bids) {
    try {
      await stripe.cancelPaymentIntent(bid.stripe_payment_intent_id!);
    } catch (err: any) {
      // Usually canceled or expired already. Otherwise Stripe releases it after 7 days.
      logger.warn(`Could not cancel ${bid.stripe_payment_intent_id}: ${err?.message}`);
    }
  }
}
