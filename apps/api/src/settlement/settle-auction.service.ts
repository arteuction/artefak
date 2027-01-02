import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma.service';
import { StripeService } from '../stripe/stripe.service';
import { CreateSettlement } from './create-settlement';
import { Money } from './money';
import { saleRecipients } from './sale-recipients';
import { SettlementCalculator } from './settlement-calculator';
import { SplitProfile } from './split-profile';

/**
 * Port of Laravel SettleAuction: capture each winning PaymentIntent of a closed auction,
 * then write its settlement.
 *
 * Differs from Laravel on purpose in one case: Laravel skips a PaymentIntent that Stripe
 * reports as already captured, so a crash between capture and settlement would leave a
 * charged buyer without a settlement. Here such a lot is settled.
 */
@Injectable()
export class SettleAuctionService {
  private readonly logger = new Logger(SettleAuctionService.name);
  private readonly calc   = new SettlementCalculator();

  constructor(
    private readonly prisma: PrismaService,
    private readonly stripe: StripeService,
    private readonly writer: CreateSettlement,
  ) {}

  async execute(auctionId: bigint, stripeEventId: string): Promise<number[]> {
    const auction = await this.prisma.auction.findUniqueOrThrow({ where: { id: auctionId }, select: { currency: true } });
    const items = await this.prisma.auctionItem.findMany({
      where: { auction_id: auctionId, status: 'sold', winning_bid_id: { not: null }, fulfillment_status: { not: 'payment_failed' } }, // the staff has ended those
      select: {
        id: true,
        bids_auction_items_winning_bid_idTobids: {
          select: { id: true, amount_cents: true, stripe_payment_intent_id: true, payment_status: true },
        },
        art_lots: {
          select: {
            split_profile_key: true,
            artworks: { select: { users: { select: { id: true, name: true } } } },
          },
        },
      },
      orderBy: { id: 'asc' },
    });

    const settlementIds: number[] = [];
    const failures: string[] = [];

    for (const item of items) {
      const bid  = item.bids_auction_items_winning_bid_idTobids;
      const piId = bid?.stripe_payment_intent_id;
      if (!bid || !piId) continue;
      if (bid.payment_status === 'authorization_expired') {
        this.logger.warn(`Auction item ${item.id}: authorization of bid ${bid.id} expired, not captured`);
        continue;
      }

      const existing = await this.prisma.settlements.findUnique({
        where: { stripe_payment_intent_id: piId }, select: { id: true },
      });
      if (existing) { settlementIds.push(Number(existing.id)); continue; }

      try {
        const grossCents = Number(bid.amount_cents);
        const result = this.calc.calculate(
          Money.fromCents(grossCents, auction.currency),
          SplitProfile.fromKey(item.art_lots.split_profile_key),
        );

        // Stripe I/O stays outside the transaction.
        const captured = await this.stripe.capturePaymentIntent(piId, grossCents);
        if (captured.amount_received !== grossCents)
          throw new Error(`captured ${captured.amount_received} cents, bid is ${grossCents}`);

        settlementIds.push(await this.prisma.$transaction(async (tx) => {
          const id = await this.writer.execute(
            result, piId, stripeEventId, saleRecipients(result, item.art_lots.artworks?.users),
            Number(auctionId), undefined, { status: 'completed', tx }, // the money is here
          );
          const now = new Date();
          await tx.bid.update({ where: { id: bid.id }, data: { payment_status: 'captured', updated_at: now } });
          await tx.auctionItem.update({
            where: { id: item.id },
            data:  { fulfillment_status: 'paid', payment_deadline: null, updated_at: now },
          });
          return id;
        }));
      } catch (err: any) {
        // One lot must not block the others; the event is retried because of the throw below.
        failures.push(`item ${item.id}: ${err?.message ?? err}`);
      }
    }

    if (failures.length > 0) throw new Error(`Auction ${auctionId} not fully settled: ${failures.join('; ')}`);
    return settlementIds;
  }
}
