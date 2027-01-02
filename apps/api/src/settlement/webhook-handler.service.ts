import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma.service';
import { adoptCheckout } from './adopt-checkout';
import { StripeService } from '../stripe/stripe.service';
import { ConnectedPayoutService } from './connected-payout.service';
import { FinalizeBookPurchaseService } from './finalize-book-purchase.service';
import { recordPaymentDispute } from './payment-disputes';
import { RefundService, UnknownPayment } from './refund.service';
import { SettleAuctionService } from './settle-auction.service';
import { SettleSellNowService } from './settle-sell-now.service';

/**
 * Routes Stripe events that the controller verified and stored in webhook_events.
 * Port of Laravel HandleStripeWebhook. Each money path lives in its own service.
 *
 * A failed event goes back to 'received' and the error is rethrown, so it can be retried.
 * A refund of a payment that we still do not know after a day ends as 'failed'. Operators are told about it.
 */
/** The events that `route` does something with. The endpoint at Stripe has to send these. */
export const HANDLED_EVENTS = [
  'checkout.session.completed', 'checkout.session.async_payment_succeeded',
  'payment_intent.succeeded', 'payment_intent.amount_capturable_updated', 'payment_intent.payment_failed',
  'charge.refunded', 'refund.created', 'refund.updated', 'refund.failed',
  'charge.dispute.created', 'charge.dispute.updated', 'charge.dispute.closed', 'charge.dispute.funds_withdrawn', 'charge.dispute.funds_reinstated',
  'payout.paid', 'payout.failed', 'payout.canceled',
] as const;

@Injectable()
export class WebhookHandlerService {
  private readonly logger = new Logger(WebhookHandlerService.name);

  /** After this long a 'processing' event is taken over: its worker died. */
  private static readonly LEASE_MS = 5 * 60 * 1000;

  /** So long can a refund wait for its sale to be booked. */
  private static readonly UNKNOWN_PAYMENT_MS = 24 * 60 * 60 * 1000;

  constructor(
    private readonly prisma:   PrismaService,
    private readonly refunds:  RefundService,
    private readonly sellNow:  SettleSellNowService,
    private readonly auctions: SettleAuctionService,
    private readonly books:    FinalizeBookPurchaseService,
    private readonly payouts:  ConnectedPayoutService,
    private readonly stripe:   StripeService,
  ) {}

  /** Returns true when the event is processed, false when another worker holds it. */
  async processWebhookEvent(webhookEventId: number): Promise<boolean> {
    const id  = BigInt(webhookEventId);
    const now = new Date();

    const claimed = await this.prisma.webhook_events.updateMany({
      where: {
        id,
        OR: [
          { status: { in: ['received', 'failed'] } }, // a failed one can be sent again from the Dashboard of Stripe
          { status: 'processing', updated_at: { lt: new Date(now.getTime() - WebhookHandlerService.LEASE_MS) } },
        ],
      },
      data: { status: 'processing', updated_at: now },
    });
    const row = await this.prisma.webhook_events.findUnique({ where: { id } });
    if (claimed.count === 0) return row?.status === 'processed';

    const event = JSON.parse(row!.payload);
    try {
      await this.route(event);
    } catch (err: any) {
      if (err instanceof UnknownPayment && await this.wasOnlyReserved(event)) {
        await this.prisma.webhook_events.update({ where: { id }, data: { status: 'processed', error: null, updated_at: new Date() } });
        return true;
      }
      if (err instanceof UnknownPayment && event.created * 1000 < now.getTime() - WebhookHandlerService.UNKNOWN_PAYMENT_MS) {
        this.logger.error(`${event.type} ${event.id}: ${err.message} Nothing was booked. Check this payment in Stripe.`);
        await this.prisma.webhook_events.update({ where: { id }, data: { status: 'failed', error: err.message, updated_at: new Date() } });
        return true; // asking Stripe to send it again would change nothing
      }
      await this.prisma.webhook_events.update({
        where: { id },
        data:  { status: 'received', error: err?.message ?? String(err), updated_at: new Date() },
      });
      throw err;
    }
    await this.prisma.webhook_events.update({
      where: { id },
      data:  { status: 'processed', updated_at: new Date() },
    });
    return true;
  }

  /**
   * Stripe reports a card reservation that was released as a refund too. No money was taken, so none was given back.
   * Every bid that somebody else has outbid ends like this.
   */
  private async wasOnlyReserved(event: any): Promise<boolean> {
    const object = event.data?.object ?? {};
    if (object.captured !== undefined) return object.captured === false; // a charge; a refund does not say it
    try {
      return (await this.stripe.retrievePaymentIntent(object.payment_intent?.id ?? object.payment_intent)).status === 'canceled';
    } catch {
      return false; // no answer: the event comes again
    }
  }

  private async route(event: any): Promise<void> {
    // A connected account can have customers of its own. Their payments and refunds are none of our sales.
    if (event.account && !event.type.startsWith('payout.')) return;

    switch (event.type) {
      case 'checkout.session.completed':
      case 'checkout.session.async_payment_succeeded':
        return this.handleCheckoutSession(event);
      case 'payment_intent.succeeded':
        return this.handlePaymentIntentSucceeded(event);
      case 'payment_intent.amount_capturable_updated':
        return this.handleCapturableUpdated(event);
      case 'payment_intent.payment_failed':
        // For ops visibility only; a settlement stays pending until manual review.
        this.logger.warn(`Payment failed for PI ${event.data?.object?.id} (event ${event.id})`);
        return;
      case 'charge.refunded':
        return this.handleChargeRefunded(event);
      case 'refund.created':
      case 'refund.updated':
      case 'refund.failed':
        return this.handleRefund(event.data?.object ?? {}, event.data?.object?.payment_intent, event.id);
      case 'charge.dispute.created':
      case 'charge.dispute.updated':
      case 'charge.dispute.closed':
      case 'charge.dispute.funds_withdrawn':
      case 'charge.dispute.funds_reinstated':
        if (!await recordPaymentDispute(this.prisma, event)) this.logger.error(`${event.id}: a disputed payment without a payment_intent. Look at it in Stripe.`);
        return;
      case 'payout.paid':
        return this.handlePayout(event, 'paid');
      case 'payout.failed':
        return this.handlePayout(event, 'failed');
      case 'payout.canceled':
        return this.handlePayout(event, 'canceled');
      default:
        this.logger.debug(`Unhandled Stripe event type: ${event.type}`);
    }
  }

  private async handleCheckoutSession(event: any): Promise<void> {
    const session = event.data?.object ?? {};
    if (!session.id) return;
    await adoptCheckout(this.prisma, session);

    // Delayed payment methods complete the session first and pay later
    // (checkout.session.async_payment_succeeded).
    if (session.payment_status === 'unpaid') {
      this.logger.log(`Checkout session ${session.id} completed but not paid yet`);
      return;
    }

    const piId: string | null = session.payment_intent ?? null;
    const amountCents = session.amount_total == null ? null : Number(session.amount_total);
    const { sell_now_offer_id: offerId, book_purchase_id: purchaseId, auction_item_id: itemId } = session.metadata ?? {};

    if (offerId) {
      await this.sellNow.execute({
        offerId: Number(offerId), sessionId: session.id, paymentIntentId: piId,
        stripeEventId: event.id, amountCents, currency: session.currency ?? null,
      });
      return;
    }

    if (purchaseId && piId) {
      const purchase = await this.prisma.book_purchases.findFirst({
        where: { id: BigInt(purchaseId), stripe_checkout_session_id: session.id },
      });
      if (!purchase) {
        const other = await this.prisma.book_purchases.findFirst({ where: { id: BigInt(purchaseId), OR: [{ stripe_payment_intent_id: null }, { stripe_payment_intent_id: { not: piId } }] }, select: { id: true } });
        if (other) throw new Error(`Book purchase ${purchaseId} was paid a second time with ${piId}. Give that payment back in Stripe.`);
        return;
      }
      // Finalised here as well as on payment_intent.succeeded: Stripe does not guarantee the order,
      // and that event finds no purchase when it arrives before this one.
      if (session.payment_status === 'paid' && amountCents !== null && session.currency) {
        await this.books.execute({
          purchaseId: purchase.id, paymentIntentId: piId, stripeEventId: event.id,
          amountCents, currency: session.currency,
        });
        return;
      }
      await this.prisma.book_purchases.updateMany({
        where: { id: purchase.id, status: 'pending' },
        data:  { stripe_payment_intent_id: piId, updated_at: new Date() },
      });
      return;
    }

    // Winning bids are paid by capturing their authorization. Fail loudly instead of taking money silently.
    if (itemId) throw new Error(`Checkout payment for auction item ${itemId} is not supported.`);
  }

  private async handlePaymentIntentSucceeded(event: any): Promise<void> {
    const pi = event.data?.object ?? {};
    if (!pi.id) return;

    const purchase = await this.prisma.book_purchases.findFirst({
      where: { stripe_payment_intent_id: pi.id, status: 'pending' },
    });
    if (purchase) {
      await this.books.execute({
        purchaseId: purchase.id, paymentIntentId: pi.id, stripeEventId: event.id,
        amountCents: Number(pi.amount_received ?? pi.amount), currency: pi.currency,
      });
      return;
    }

    // An offer that counts as paid since its checkout, although the money came only now and nothing was booked.
    const booked = await this.prisma.settlements.findUnique({ where: { stripe_payment_intent_id: pi.id }, select: { id: true } });
    const offer = booked ? null : await this.prisma.sell_now_offers.findFirst({
      where: { stripe_payment_intent_id: pi.id, status: { in: ['paid', 'delivered', 'closed'] } }, select: { id: true, stripe_checkout_session_id: true },
    });
    if (offer?.stripe_checkout_session_id) await this.sellNow.execute({
      offerId: Number(offer.id), sessionId: offer.stripe_checkout_session_id, paymentIntentId: pi.id,
      stripeEventId: event.id, amountCents: Number(pi.amount_received ?? pi.amount),
    });

    await this.prisma.settlements.updateMany({
      where: { stripe_payment_intent_id: pi.id, status: 'pending' },
      data:  { status: 'completed', updated_at: new Date() },
    });
  }

  private async handleCapturableUpdated(event: any): Promise<void> {
    const piId = event.data?.object?.id;
    if (!piId) return;

    const bid = await this.prisma.bid.findFirst({
      where:  { stripe_payment_intent_id: piId, status: 'won' },
      select: { auction_item_id: true },
    });
    if (!bid) {
      // Stripe can be faster than our own update of the bid: fail, so that Stripe sends the event again.
      const { bid_id: bidId, re_authorization: renewed } = event.data.object.metadata ?? {};
      if (renewed !== 'true' || !/^\d+$/.test(bidId ?? '')) return;
      const pending = await this.prisma.bid.findFirst({
        where: { id: BigInt(bidId), status: 'won', payment_status: 'authorization_expired' }, select: { id: true },
      });
      if (pending) throw new Error(`Bid ${bidId} is not updated with ${piId} yet`);
      return;
    }

    const item = await this.prisma.auctionItem.findUnique({
      where:  { id: bid.auction_item_id },
      select: { auction: { select: { id: true, status: true } } },
    });
    if (item?.auction.status !== 'closed') return;

    await this.auctions.execute(item.auction.id, event.id);
  }

  // Errors propagate: an out-of-order refund (no settlement yet) must be retried, and a refund
  // that exceeds gross or mismatches currency must not be booked.
  // Since the Stripe API of 2022-11-15 a charge comes without the list of its refunds.
  private async handleChargeRefunded(event: any): Promise<void> {
    const charge = event.data?.object ?? {};
    if (!charge.id || !charge.payment_intent) {
      this.logger.warn(`charge.refunded ${event.id} has no payment_intent — ignored`);
      return;
    }
    // A refund that waited then can be over now, and only Stripe knows that.
    const listed: any[] | undefined = charge.refunds?.data;
    const waits = listed?.some((refund) => refund.status === 'pending' || refund.status === 'requires_action');
    for (const refund of listed && !waits ? listed : await this.stripe.listRefunds(charge.id))
      await this.handleRefund({ ...refund, charge: charge.id }, charge.payment_intent, event.id);
  }

  private async handleRefund(refund: any, paymentIntent: any, eventId: string): Promise<void> {
    const paymentIntentId = paymentIntent?.id ?? paymentIntent;
    if (!refund.id || !paymentIntentId) {
      this.logger.warn(`${eventId}: a refund without a payment_intent — ignored`);
      return;
    }
    await this.refunds.process({
      stripeRefundId:  refund.id,
      paymentIntentId,
      amountCents:     Number(refund.amount),
      currency:        String(refund.currency ?? 'EUR').toUpperCase(),
      refundStatus:    refund.status === 'requires_action' ? 'pending' : refund.status ?? 'succeeded',
      chargeId:        refund.charge?.id ?? refund.charge ?? null,
      reason:          refund.reason ?? null,
    });
  }

  private async handlePayout(event: any, status: 'paid' | 'failed' | 'canceled'): Promise<void> {
    const payout = event.data?.object ?? {};
    if (!payout.id || !event.account) return; // only connected-account events carry `account`

    await this.payouts.record({
      payoutId:       payout.id,
      accountId:      event.account,
      stripeEventId:  event.id,
      amountCents:    Number(payout.amount ?? 0),
      currency:       String(payout.currency ?? 'EUR').toUpperCase(),
      status,
      failureCode:    payout.failure_code ?? null,
      failureMessage: payout.failure_message ?? null,
      arrivalDate:    payout.arrival_date ?? null,
    });
  }
}
