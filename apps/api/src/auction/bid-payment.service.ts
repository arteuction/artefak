import {
  HttpException, Injectable, Logger, NotFoundException, ServiceUnavailableException, UnprocessableEntityException,
} from '@nestjs/common';
import { appUrl } from '../common/public-urls';
import { inTurn } from '../common/one-at-a-time';
import { PrismaService } from '../prisma.service';
import { type PaymentAuthorization, StripeService } from '../stripe/stripe.service';
import { BidConcurrencyService } from './bid-concurrency.service';
import type { CardPayment } from './payment-method';

const DAY = 864e5;
const AUTHORIZATION_DAYS = 7; // Stripe cancels an uncaptured card payment after this time
/** A confirmation later than this is refused. SchedulerService releases what is left behind after twice this time. */
export const CONFIRMATION_MINUTES = 15;

/**
 * The money side of bidding: a bid counts only with an authorized (not captured) card payment,
 * which is captured when the auction is settled.
 *
 * Laravel calls Stripe while it holds the lock of the lot, so all bids on it wait for Stripe.
 * Here the payment is authorized before the lock, and released if the bid is then rejected.
 *
 * The bank may ask the bidder to confirm. Then nothing is reserved yet, and the same request comes
 * again with the confirmed payment.
 */
interface PaidBid {
  auction: string; auctionItemId: number; bidderId: number; amountCents: number; payment: CardPayment; automatic?: boolean; ipAddress?: string;
}

@Injectable()
export class BidPaymentService {
  private readonly logger = new Logger(BidPaymentService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly stripe: StripeService,
    private readonly bids: BidConcurrencyService,
  ) {}

  /** With `automatic` the amount is a maximum. The card reserves all of it, and only the price of the lot is taken later. */
  placeBid(params: PaidBid) {
    return this.alone(params.payment, () => this.place(params));
  }

  private async place(params: PaidBid) {
    const { auctionItemId, bidderId, automatic = false } = params;
    const auction = /^\d+$/.test(params.auction) ? { id: BigInt(params.auction) } : { slug: params.auction };
    const item = await this.prisma.auctionItem.findFirst({
      where: { id: BigInt(auctionItemId), auction }, select: { auction_id: true, auction: { select: { currency: true } } },
    });
    if (!item) throw new NotFoundException(`Auction item ${auctionItemId} not found`);

    // Refuse a hopeless bid before touching the card. The same rules are checked again under the lock.
    // A confirmed payment has reserved the money already, so its refusal must come later and release it.
    const amountCents = BigInt(params.amountCents);
    if ('paymentMethodId' in params.payment) await this.bids.assertAcceptable({ auctionItemId, bidderId, amountCents, automatic });

    const { id: paymentIntentId, expiresAt } = await this.authorize(params.amountCents, item.auction.currency, params.payment, {
      auction_item_id: String(auctionItemId), auction_id: String(item.auction_id), bidder_id: String(bidderId), ...(automatic && { maximum: 'true' }),
    });
    try {
      const { replacedPayment, ...placed } = await this.bids.placeBid({
        auctionItemId, bidderId, amountCents, automatic, ipAddress: params.ipAddress,
        authorization: { paymentIntentId, expiresAt },
      });
      if (replacedPayment) await this.release(replacedPayment);
      return placed;
    } catch (err) {
      const placed = await this.releaseUnlessUsed(paymentIntentId);
      if (placed) return { bidId: placed.id, amountCents: placed.amount_cents, status: placed.status };
      throw err;
    }
  }

  /** The winner authorizes the payment again after the first authorization has expired. */
  reAuthorize(auctionItemId: number, userId: number, payment: CardPayment) {
    return this.alone(payment, () => this.renew(auctionItemId, userId, payment));
  }

  private async renew(auctionItemId: number, userId: number, payment: CardPayment) {
    const bid = await this.prisma.bid.findFirst({
      where: { auction_item_id: BigInt(auctionItemId), user_id: BigInt(userId), status: 'won' },
      select: { id: true, amount_cents: true, payment_status: true, auction_item: { select: { auction_id: true, auction: { select: { currency: true } } } } },
    });
    if (!bid) throw new NotFoundException('No winning bid found for this item.');
    // A confirmed payment has reserved the money already, so its refusal comes below and releases it.
    if ('paymentMethodId' in payment && bid.payment_status !== 'authorization_expired')
      throw new UnprocessableEntityException(`Only an expired authorization can be renewed (payment status: ${bid.payment_status}).`);

    const { id: paymentIntentId, expiresAt } = await this.authorize(Number(bid.amount_cents), bid.auction_item.auction.currency, payment, {
      bid_id: String(bid.id), auction_item_id: String(auctionItemId), auction_id: String(bid.auction_item.auction_id), re_authorization: 'true',
    });
    try {
      // The condition lets only one of two simultaneous requests through.
      const { count } = await this.prisma.bid.updateMany({
        where: { id: bid.id, status: 'won', payment_status: 'authorization_expired' },
        data:  { stripe_payment_intent_id: paymentIntentId, payment_status: 'authorized', authorization_expires_at: expiresAt, updated_at: new Date() },
      });
      if (count === 0) throw new UnprocessableEntityException('The payment has already been authorized again.');
    } catch (err) {
      if (!(await this.releaseUnlessUsed(paymentIntentId))) throw err;
    }
    return { bid: { id: bid.id, payment_status: 'authorized', authorization_expires_at: expiresAt } };
  }

  /**
   * The same confirmed payment can come in two requests at the same moment. If one is refused, it releases the money,
   * and a bid of the other would stand on nothing. So the second waits for the first.
   */
  private alone<T>(payment: CardPayment, work: () => Promise<T>): Promise<T> {
    return 'paymentIntentId' in payment ? inTurn(this.prisma, `payment:${payment.paymentIntentId}`.slice(0, 200), 60, work) : work();
  }

  /** `purpose` says what the payment is for. A confirmed payment must have been made for the same thing. */
  private async authorize(amountCents: number, currency: string, payment: CardPayment, purpose: Record<string, string>): Promise<{ id: string; expiresAt: Date }> {
    if (!this.stripe.enabled) throw new ServiceUnavailableException('Payments are not configured.');
    const metadata = { ...purpose, site: appUrl() }; // other sites can use the same Stripe account
    let intent: PaymentAuthorization;
    try {
      intent = 'paymentIntentId' in payment
        ? await this.stripe.retrievePaymentIntent(payment.paymentIntentId)
        : await this.stripe.authorizePayment({ amountCents, currency, paymentMethodId: payment.paymentMethodId, metadata });
    } catch (err: any) {
      if (err?.type === 'StripeCardError') throw new HttpException(`Card declined: ${err.message}`, 402);
      if (err?.type === 'StripeInvalidRequestError') throw new UnprocessableEntityException('The payment method cannot be used.');
      throw err;
    }
    if ('paymentIntentId' in payment && !(intent.amountCents === amountCents && intent.currency === currency.toUpperCase()
      && Object.entries(metadata).every(([key, value]) => intent.metadata[key] === value) && intent.metadata['maximum'] === purpose['maximum']))
      throw new UnprocessableEntityException('This payment was made for something else.');

    const late = Date.now() - intent.createdAt.getTime() > CONFIRMATION_MINUTES * 60_000;
    if (late && ['requires_action', 'requires_capture'].includes(intent.status) && !(await this.releaseUnlessUsed(intent.id)))
      throw new HttpException('The confirmation took too long, so the payment was released. Please try again.', 402);

    if (intent.status === 'requires_action')
      throw new HttpException({
        statusCode: 402, message: 'Your bank asks you to confirm the payment.', code: 'confirmation_required',
        payment_intent_id: intent.id, client_secret: intent.clientSecret,
      }, 402);
    if (intent.status !== 'requires_capture') {
      if (!['succeeded', 'canceled'].includes(intent.status)) await this.release(intent.id);
      throw new HttpException('The bank did not authorize the payment.', 402);
    }
    return { id: intent.id, expiresAt: new Date(intent.createdAt.getTime() + AUTHORIZATION_DAYS * DAY) };
  }

  /**
   * After a failure. The same payment can have been sent twice, or the answer of the database can
   * have been lost, so a bid may stand on it. Such a bid is returned, and its money stays reserved.
   */
  private async releaseUnlessUsed(paymentIntentId: string) {
    const bid = await this.prisma.bid.findFirst({
      where: { stripe_payment_intent_id: paymentIntentId }, select: { id: true, amount_cents: true, status: true },
    });
    if (!bid) await this.release(paymentIntentId);
    return bid;
  }

  /** Best effort: SchedulerService tries again to release what stays behind. */
  private async release(paymentIntentId: string): Promise<void> {
    try {
      await this.stripe.cancelPaymentIntent(paymentIntentId);
    } catch (err: any) {
      this.logger.error(`Could not release ${paymentIntentId}: ${err?.message}`);
    }
  }
}
