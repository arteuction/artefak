import {
  HttpException, Injectable, Logger, NotFoundException, ServiceUnavailableException, UnprocessableEntityException,
} from '@nestjs/common';
import { PrismaService } from '../prisma.service';
import { StripeService } from '../stripe/stripe.service';
import { BidConcurrencyService } from './bid-concurrency.service';

const AUTHORIZATION_DAYS = 7; // Stripe cancels an uncaptured card payment after this time

/**
 * The money side of bidding: a bid counts only with an authorized (not captured) card payment,
 * which is captured when the auction is settled.
 *
 * Laravel calls Stripe while it holds the lock of the lot, so all bids on it wait for Stripe.
 * Here the payment is authorized before the lock, and released if the bid is then rejected.
 */
@Injectable()
export class BidPaymentService {
  private readonly logger = new Logger(BidPaymentService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly stripe: StripeService,
    private readonly bids: BidConcurrencyService,
  ) {}

  async placeBid(params: {
    auction: string; auctionItemId: number; bidderId: number; amountCents: number; paymentMethodId: string; ipAddress?: string;
  }) {
    const { auctionItemId, bidderId } = params;
    const auction = /^\d+$/.test(params.auction) ? { id: BigInt(params.auction) } : { slug: params.auction };
    const item = await this.prisma.auctionItem.findFirst({
      where: { id: BigInt(auctionItemId), auction }, select: { auction_id: true, auction: { select: { currency: true } } },
    });
    if (!item) throw new NotFoundException(`Auction item ${auctionItemId} not found`);

    // Refuse a hopeless bid before touching the card. The same rules are checked again under the lock.
    const amountCents = BigInt(params.amountCents);
    await this.bids.assertAcceptable(auctionItemId, amountCents);

    const paymentIntentId = await this.authorize(params.amountCents, item.auction.currency, params.paymentMethodId, {
      auction_item_id: String(auctionItemId), auction_id: String(item.auction_id), bidder_id: String(bidderId),
    });
    try {
      return await this.bids.placeBid({
        auctionItemId, bidderId, amountCents, ipAddress: params.ipAddress,
        authorization: { paymentIntentId, expiresAt: authorizationExpiry() },
      });
    } catch (err) {
      await this.release(paymentIntentId);
      throw err;
    }
  }

  /** The winner authorizes the payment again after the first authorization has expired. */
  async reAuthorize(auctionItemId: number, userId: number, paymentMethodId: string) {
    const bid = await this.prisma.bid.findFirst({
      where: { auction_item_id: BigInt(auctionItemId), user_id: BigInt(userId), status: 'won' },
      select: { id: true, amount_cents: true, payment_status: true, auction_item: { select: { auction_id: true, auction: { select: { currency: true } } } } },
    });
    if (!bid) throw new NotFoundException('No winning bid found for this item.');
    if (bid.payment_status !== 'authorization_expired')
      throw new UnprocessableEntityException(`Only an expired authorization can be renewed (payment status: ${bid.payment_status}).`);

    const paymentIntentId = await this.authorize(Number(bid.amount_cents), bid.auction_item.auction.currency, paymentMethodId, {
      bid_id: String(bid.id), auction_item_id: String(auctionItemId), auction_id: String(bid.auction_item.auction_id), re_authorization: 'true',
    });
    const expiresAt = authorizationExpiry();
    try {
      // The condition lets only one of two simultaneous requests through.
      const { count } = await this.prisma.bid.updateMany({
        where: { id: bid.id, status: 'won', payment_status: 'authorization_expired' },
        data:  { stripe_payment_intent_id: paymentIntentId, payment_status: 'authorized', authorization_expires_at: expiresAt, updated_at: new Date() },
      });
      if (count === 0) throw new UnprocessableEntityException('The payment has already been authorized again.');
    } catch (err) {
      await this.release(paymentIntentId);
      throw err;
    }
    return { bid: { id: bid.id, payment_status: 'authorized', authorization_expires_at: expiresAt } };
  }

  private async authorize(amountCents: number, currency: string, paymentMethodId: string, metadata: Record<string, string>): Promise<string> {
    if (!this.stripe.enabled) throw new ServiceUnavailableException('Payments are not configured.');
    let intent: { id: string; status: string };
    try {
      intent = await this.stripe.authorizePayment({ amountCents, currency, paymentMethodId, metadata });
    } catch (err: any) {
      if (err?.type === 'StripeCardError') throw new HttpException(`Card declined: ${err.message}`, 402);
      if (err?.type === 'StripeInvalidRequestError') throw new UnprocessableEntityException('The payment method cannot be used.');
      throw err;
    }
    if (intent.status !== 'requires_capture') {
      await this.release(intent.id);
      throw new HttpException('The bank did not authorize the payment, or it asks for a confirmation.', 402);
    }
    return intent.id;
  }

  /** Best effort: an authorization that stays behind takes no money and expires by itself. */
  private async release(paymentIntentId: string): Promise<void> {
    try {
      await this.stripe.cancelPaymentIntent(paymentIntentId);
    } catch (err: any) {
      this.logger.error(`Could not release ${paymentIntentId}: ${err?.message}`);
    }
  }
}

const authorizationExpiry = () => new Date(Date.now() + AUTHORIZATION_DAYS * 864e5);
