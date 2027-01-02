import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma.service';
import { appendDomainEvent } from './append-domain-event';
import { CreateSettlement } from './create-settlement';
import { Money } from './money';
import { saleRecipients } from './sale-recipients';
import { SettlementCalculator } from './settlement-calculator';
import { SplitProfile } from './split-profile';

export interface SellNowPayment {
  offerId:         number;
  sessionId:       string;
  paymentIntentId: string | null;
  stripeEventId:   string;
  /** checkout session amount_total, when Stripe sent it */
  amountCents:     number | null;
  currency?: string | null;
}

interface OfferRow {
  id: bigint; status: string; buyer_id: bigint; art_lot_id: bigint;
  offered_price_cents: bigint; agreed_price_cents: bigint | null;
  currency: string; stripe_payment_intent_id: string | null;
}

/**
 * Port of Laravel ConfirmSellNowPayment + CreateSellNowSettlement in one transaction:
 * an offer is never 'paid' without a settlement. A 'paid' offer that has no settlement
 * is settled when its event is processed again.
 */
@Injectable()
export class SettleSellNowService {
  private readonly logger = new Logger(SettleSellNowService.name);
  private readonly calc   = new SettlementCalculator();

  constructor(
    private readonly prisma: PrismaService,
    private readonly writer: CreateSettlement,
  ) {}

  /** Returns the sale when this call marked the offer paid, otherwise null. */
  async execute(p: SellNowPayment): Promise<{ buyerId: bigint; grossCents: number; currency: string } | null> {
    return this.prisma.$transaction(async (tx) => {
      const [offer] = await tx.$queryRaw<OfferRow[]>`
        SELECT id, status, buyer_id, art_lot_id, offered_price_cents, agreed_price_cents,
               currency, stripe_payment_intent_id
        FROM sell_now_offers
        WHERE id = ${BigInt(p.offerId)} AND stripe_checkout_session_id = ${p.sessionId}
        FOR UPDATE
      `;
      // Delivered and closed: such an offer was paid, and its settlement can still be missing.
      if (!offer || !['accepted', 'paid', 'delivered', 'closed'].includes(offer.status)) {
        this.logger.warn(`Sell-now offer ${p.offerId}: no payable offer for session ${p.sessionId}`);
        return null;
      }

      const paymentIntentId = offer.stripe_payment_intent_id ?? p.paymentIntentId;
      if (!paymentIntentId) throw new Error(`Sell-now offer ${p.offerId}: paid session without payment_intent.`);
      if (p.paymentIntentId && p.paymentIntentId !== paymentIntentId)
        throw new Error(`Sell-now offer ${p.offerId}: payment_intent differs from the recorded one.`);

      const grossCents = Number(offer.agreed_price_cents ?? offer.offered_price_cents);
      if (p.amountCents !== null && p.amountCents !== grossCents)
        throw new Error(`Sell-now offer ${p.offerId}: expected ${grossCents} cents, Stripe sent ${p.amountCents}.`);
      if (p.currency && p.currency.toUpperCase() !== offer.currency.toUpperCase())
        throw new Error(`Sell-now offer ${p.offerId}: expected ${offer.currency}, Stripe sent ${p.currency}.`);

      const lot = await tx.art_lots.findUnique({
        where:  { id: offer.art_lot_id },
        select: { artworks: { select: { users: { select: { id: true, name: true } } } } },
      });
      const result = this.calc.calculate(
        Money.fromCents(grossCents, offer.currency),
        SplitProfile.fromKey('social_pilot_45_45_10'),
      );
      await this.writer.execute(
        result, paymentIntentId, p.stripeEventId, saleRecipients(result, lot?.artworks?.users),
        undefined, undefined, { status: 'completed', tx },
      );

      if (offer.status !== 'accepted') {
        // Confirmed by hand before the event came. Without the number nobody finds the refund of this sale.
        if (!offer.stripe_payment_intent_id) await tx.sell_now_offers.update({ where: { id: offer.id }, data: { stripe_payment_intent_id: paymentIntentId, updated_at: new Date() } });
        return null;
      }

      await tx.sell_now_offers.update({
        where: { id: offer.id },
        data:  { status: 'paid', stripe_payment_intent_id: paymentIntentId, updated_at: new Date() },
      });
      await appendDomainEvent(tx, {
        aggregateType:  'ArtLot',
        aggregateId:    offer.art_lot_id,
        eventType:      'payment.confirmed',
        payload: {
          channel:            'sell_now',
          offer_id:           Number(offer.id),
          agreed_price_cents: grossCents,
          currency:           offer.currency,
          buyer_id:           Number(offer.buyer_id),
        },
        idempotencyKey: `payment.confirmed:sell_now:${offer.id}`,
      });

      return { buyerId: offer.buyer_id, grossCents, currency: offer.currency };
    });
  }
}
