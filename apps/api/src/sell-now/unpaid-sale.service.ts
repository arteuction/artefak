import { ConflictException, Injectable, Logger, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { recordAudit } from '../admin/audit';
import { soldOut } from '../art-lot/lot-rules';
import { listAgain } from '../art-lot/mark-lot-sold';
import { logged } from '../common/activity-log';
import { PrismaService } from '../prisma.service';
import { appendDomainEvent } from '../settlement/append-domain-event';
import { StripeService } from '../stripe/stripe.service';

/** Sales that the staff may end: nobody paid, and a winner no longer has time to pay or money reserved. */
export const unpaidSales = (now: Date) => ({
  status: 'sold',
  OR: [
    { sell_now_offers: { some: { status: 'accepted' } } },
    { auction_items: { some: {
      status: 'sold', fulfillment_status: 'awaiting_payment', OR: [{ payment_deadline: null }, { payment_deadline: { lte: now } }],
      bids_auction_items_winning_bid_idTobids: { is: { OR: [
        { payment_status: null }, { payment_status: { not: 'authorized' } }, { authorization_expires_at: null }, { authorization_expires_at: { lte: now } },
      ] } },
    } } },
  ],
}) satisfies Prisma.art_lotsWhereInput;

const refuse = (message: string): never => { throw new UnprocessableEntityException(message); };

/** The staff ends a sale that nobody paid. The work can then be sold again. */
@Injectable()
export class UnpaidSaleService {
  private readonly logger = new Logger(UnpaidSaleService.name);

  constructor(private readonly prisma: PrismaService, private readonly stripe: StripeService) {}

  /**
   * Stripe decides whether it was paid: first the way to pay is closed there, and only then the sale ends here. If
   * Stripe refuses or does not answer, nothing changes. The same order of locks as when a lot is sold.
   */
  async end(lotId: number, staffId: number) {
    return this.prisma.$transaction(async (tx) => {
      const id = BigInt(lotId);
      await tx.$queryRaw`SELECT id FROM auction_items WHERE art_lot_id = ${id} ORDER BY id FOR UPDATE`;
      await tx.$queryRaw`SELECT id FROM art_lots WHERE id = ${id} FOR UPDATE`;
      await tx.$queryRaw`SELECT id FROM sell_now_offers WHERE art_lot_id = ${id} ORDER BY id FOR UPDATE`;
      const lot = await tx.art_lots.findUnique({ where: { id }, select: { id: true, status: true, artwork_id: true } });
      if (!lot) throw new NotFoundException(`Art lot ${lotId} not found`);
      if (lot.status !== 'sold') refuse(`This lot is not sold (status: ${lot.status}).`);
      if (await tx.ownership_transfers.count({ where: { art_lot_id: id } })) refuse('The buyer has this work already.');
      const now = new Date();
      const buyer = await this.endOffer(tx, id, now) ?? await this.endWin(tx, id, now) ?? refuse('No payment is missing for this lot.');

      await logged(tx, 'art_lots', id, () => tx.art_lots.update({ where: { id }, data: { status: 'unsold', updated_at: now } }));
      // An original that was sold again since then stays sold.
      const later = await tx.art_lots.count({ where: { artwork_id: lot.artwork_id, id: { gt: id }, status: 'sold' } });
      if (later === 0 || !(await soldOut(tx, lot.artwork_id))) await listAgain(tx, lot.artwork_id, now);
      await recordAudit(tx, staffId, 'ArtLot', id, 'art_lot.unpaid_sale_ended', { buyer_id: Number(buyer) });
      await appendDomainEvent(tx, {
        aggregateType: 'ArtLot', aggregateId: id, eventType: 'art_lot.unpaid_sale_ended', payload: { buyer_id: Number(buyer), ended_by: staffId }, idempotencyKey: `art_lot.unpaid_sale_ended:${id}`,
      });
      return tx.art_lots.findUniqueOrThrow({ where: { id }, select: { id: true, status: true } });
    }, { isolationLevel: 'ReadCommitted', timeout: 30_000 }); // it waits for Stripe
  }

  /** A direct sale. Returns the buyer, or null when there is none that waits for its payment. */
  private async endOffer(tx: Prisma.TransactionClient, lotId: bigint, now: Date): Promise<bigint | null> {
    const offers = await tx.sell_now_offers.findMany({ where: { art_lot_id: lotId, status: { in: ['accepted', 'paid', 'delivered', 'closed'] } } });
    if (offers.length === 0) return null;
    if (offers.some(({ status }) => status !== 'accepted')) refuse('This sale was paid.');
    for (const { id, stripe_payment_intent_id: payment, stripe_checkout_session_id: session } of offers) {
      if (payment) refuse('This sale was paid.');
      if (session) await this.certain(() => this.stripe.expireCheckoutSession(session));
      await tx.sell_now_offers.update({ where: { id }, data: { status: 'expired', updated_at: now } });
    }
    return offers[0].buyer_id;
  }

  /** A won lot: only after the time to pay, and never while money is reserved. That money can still be taken. */
  private async endWin(tx: Prisma.TransactionClient, lotId: bigint, now: Date): Promise<bigint | null> {
    const item = await tx.auctionItem.findFirst({
      where: { art_lot_id: lotId, status: 'sold' }, orderBy: { id: 'desc' },
      select: { id: true, winner_user_id: true, fulfillment_status: true, payment_deadline: true, bids_auction_items_winning_bid_idTobids: { select: { id: true, user_id: true, payment_status: true, stripe_payment_intent_id: true } } },
    });
    const bid = item?.bids_auction_items_winning_bid_idTobids;
    if (!item || !bid) return null;
    const payment = bid.stripe_payment_intent_id;
    if (item.fulfillment_status !== 'awaiting_payment' || bid.payment_status === 'captured'
      || (payment && await tx.settlements.count({ where: { stripe_payment_intent_id: payment } }))) refuse('This sale was paid.');
    if (item.payment_deadline && item.payment_deadline > now) refuse('The winner still has time to pay.');
    if (payment) {
      const { status } = await this.certain(() => this.stripe.retrievePaymentIntent(payment));
      if (status === 'requires_capture') refuse('The money is reserved on the card of the winner.');
      await this.certain(() => this.stripe.cancelPaymentIntent(payment));
    }
    // The winner may have given a new card at this moment.
    const { count } = await tx.bid.updateMany({
      where: { id: bid.id, payment_status: bid.payment_status, stripe_payment_intent_id: payment }, data: { payment_status: 'canceled', updated_at: now },
    });
    if (count === 0) throw new ConflictException('The winner has just paid with another card.');
    await tx.auctionItem.update({ where: { id: item.id }, data: { fulfillment_status: 'payment_failed', payment_deadline: null, updated_at: now } });
    return item.winner_user_id ?? bid.user_id; // lots that were closed elsewhere have only the bid
  }

  private async certain<T>(ask: () => Promise<T>): Promise<T> {
    try {
      return await ask();
    } catch (error) {
      this.logger.warn(`An unpaid sale was not ended: ${(error as Error).message}`);
      throw new ConflictException('It is not certain that nothing was paid. Please look at the payment in Stripe.');
    }
  }
}
