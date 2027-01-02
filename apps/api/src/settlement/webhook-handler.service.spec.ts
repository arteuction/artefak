/**
 * WebhookHandlerService — routing and event lifecycle, with the money services mocked.
 * What those services write is verified on a real database in payments-db.spec.ts.
 */
import { jest } from '@jest/globals';
import { UnknownPayment } from './refund.service';
import { WebhookHandlerService } from './webhook-handler.service';

const fn = () => jest.fn() as any;

const prisma = {
  webhook_events: { findUnique: fn(), update: fn(), updateMany: fn() },
  book_purchases: { findFirst: fn(), updateMany: fn() },
  settlements:    { updateMany: fn(), findUnique: fn() },
  sell_now_offers: { findFirst: fn() },
  bid:            { findFirst: fn() },
  auctionItem:    { findUnique: fn() },
  user:           { findUnique: fn() },
};
const refunds  = { process: fn() };
const sellNow  = { execute: fn() };
const auctions = { execute: fn() };
const books    = { execute: fn() };
const payouts  = { record: fn() };
const stripe   = { listRefunds: fn(), retrievePaymentIntent: fn() };

const svc = new WebhookHandlerService(
  prisma as any, refunds as any, sellNow as any, auctions as any, books as any, payouts as any, stripe as any,
);

function deliver(type: string, object: object, extra: object = {}) {
  prisma.webhook_events.updateMany.mockResolvedValueOnce({ count: 1 });
  prisma.webhook_events.findUnique.mockResolvedValueOnce({
    id: 1n, status: 'processing', payload: JSON.stringify({ id: 'evt_1', type, data: { object }, ...extra }),
  });
  return svc.processWebhookEvent(1);
}
const lastStatus = () => prisma.webhook_events.update.mock.calls.at(-1)[0].data.status;

describe('WebhookHandlerService', () => {
  beforeEach(() => { jest.resetAllMocks(); });

  it('WH1: an event that is already processed is not routed again', async () => {
    prisma.webhook_events.updateMany.mockResolvedValueOnce({ count: 0 });
    prisma.webhook_events.findUnique.mockResolvedValueOnce({ status: 'processed' });
    expect(await svc.processWebhookEvent(1)).toBe(true);
    expect(prisma.webhook_events.update).not.toHaveBeenCalled();
  });

  it('WH2: an event held by another worker reports false', async () => {
    prisma.webhook_events.updateMany.mockResolvedValueOnce({ count: 0 });
    prisma.webhook_events.findUnique.mockResolvedValueOnce({ status: 'processing' });
    expect(await svc.processWebhookEvent(1)).toBe(false);
  });

  it('WH3: sell-now checkout goes to SettleSellNowService', async () => {
    expect(await deliver('checkout.session.completed', {
      id: 'cs_1', payment_intent: 'pi_1', payment_status: 'paid', amount_total: 10000, metadata: { sell_now_offer_id: '5' },
    })).toBe(true);

    expect(sellNow.execute).toHaveBeenCalledWith({
      offerId: 5, sessionId: 'cs_1', paymentIntentId: 'pi_1', stripeEventId: 'evt_1', amountCents: 10000, currency: null,
    });
    expect(lastStatus()).toBe('processed');
  });

  it('WH5: a completed but unpaid session settles nothing; async_payment_succeeded does', async () => {
    const session = { id: 'cs_1', payment_intent: 'pi_1', metadata: { sell_now_offer_id: '5' } };
    await deliver('checkout.session.completed', { ...session, payment_status: 'unpaid' });
    expect(sellNow.execute).not.toHaveBeenCalled();

    await deliver('checkout.session.async_payment_succeeded', { ...session, payment_status: 'paid' });
    expect(sellNow.execute).toHaveBeenCalledTimes(1);
  });

  it('WH6: a paid book session is finalised without waiting for payment_intent.succeeded', async () => {
    prisma.book_purchases.findFirst.mockResolvedValueOnce({ id: 3n });
    await deliver('checkout.session.completed', {
      id: 'cs_2', payment_intent: 'pi_2', payment_status: 'paid', amount_total: 999, currency: 'eur',
      metadata: { book_purchase_id: '3' },
    });
    expect(books.execute).toHaveBeenCalledWith({
      purchaseId: 3n, paymentIntentId: 'pi_2', stripeEventId: 'evt_1', amountCents: 999, currency: 'eur',
    });
  });

  it('WH7: payment_intent.succeeded finalises a pending book purchase', async () => {
    prisma.book_purchases.findFirst.mockResolvedValueOnce({ id: 3n });
    await deliver('payment_intent.succeeded', { id: 'pi_2', amount: 1000, amount_received: 999, currency: 'eur' });
    expect(books.execute).toHaveBeenCalledWith(expect.objectContaining({ purchaseId: 3n, amountCents: 999 }));
    expect(prisma.settlements.updateMany).not.toHaveBeenCalled();
  });

  it('WH8: payment_intent.succeeded otherwise completes the pending settlement', async () => {
    prisma.book_purchases.findFirst.mockResolvedValueOnce(null);
    await deliver('payment_intent.succeeded', { id: 'pi_3' });
    expect(prisma.settlements.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { stripe_payment_intent_id: 'pi_3', status: 'pending' },
    }));
  });

  it.each([[null, 1], [{ id: 1n }, 0]])('WH8b: an offer that counts as paid is settled when its money comes, unless it has a settlement (%#)', async (settlement, times) => {
    prisma.book_purchases.findFirst.mockResolvedValueOnce(null);
    prisma.settlements.findUnique.mockResolvedValueOnce(settlement);
    prisma.sell_now_offers.findFirst.mockResolvedValue({ id: 5n, stripe_checkout_session_id: 'cs_5' });
    await deliver('payment_intent.succeeded', { id: 'pi_5', amount_received: 700 });
    expect(sellNow.execute).toHaveBeenCalledTimes(times as number);
    if (times) expect(sellNow.execute).toHaveBeenCalledWith({ offerId: 5, sessionId: 'cs_5', paymentIntentId: 'pi_5', stripeEventId: 'evt_1', amountCents: 700 });
  });

  it.each([['closed', 1], ['live', 0]])('WH9: capturable bid of a %s auction settles it %i time(s)', async (status, times) => {
    prisma.bid.findFirst.mockResolvedValueOnce({ auction_item_id: 2n });
    prisma.auctionItem.findUnique.mockResolvedValueOnce({ auction: { id: 4n, status } });
    await deliver('payment_intent.amount_capturable_updated', { id: 'pi_4' });
    expect(auctions.execute).toHaveBeenCalledTimes(times as number);
  });

  it('WH10: a checkout payment for an auction item fails loudly', async () => {
    await expect(deliver('checkout.session.completed', { id: 'cs_3', metadata: { auction_item_id: '7' } }))
      .rejects.toThrow('not supported');
    expect(lastStatus()).toBe('received');
  });

  it('WH11b: a charge without its refunds, as new Stripe versions send it: they are read from Stripe', async () => {
    stripe.listRefunds.mockResolvedValueOnce([{ id: 're_a', amount: 100, currency: 'eur', status: 'succeeded' }]);
    await deliver('charge.refunded', { id: 'ch_1', payment_intent: 'pi_1' });
    expect(stripe.listRefunds).toHaveBeenCalledWith('ch_1');
    expect(refunds.process).toHaveBeenCalledWith(expect.objectContaining({ stripeRefundId: 're_a', paymentIntentId: 'pi_1', chargeId: 'ch_1', amountCents: 100 }));
  });

  it.each([['refund.created', 'pending', 'pending'], ['refund.updated', 'succeeded', 'succeeded'], ['refund.failed', 'failed', 'failed'], ['refund.created', 'requires_action', 'pending']])('WH11c: %s with status %s', async (type, status, stored) => {
    await deliver(type, { id: 're_1', payment_intent: 'pi_1', charge: 'ch_1', amount: 500, currency: 'eur', status });
    expect(refunds.process.mock.calls).toEqual([[{ stripeRefundId: 're_1', paymentIntentId: 'pi_1', amountCents: 500, currency: 'EUR', refundStatus: stored, chargeId: 'ch_1', reason: null }]]);
  });

  it('WH11: every refund on a charge is passed on, in order', async () => {
    await deliver('charge.refunded', {
      id: 'ch_1', payment_intent: 'pi_1', refunds: { data: [
        { id: 're_a', amount: 3333, currency: 'eur', status: 'succeeded', reason: 'duplicate' },
        { id: 're_b', amount: 6666, currency: 'eur' },
      ] },
    });
    expect(refunds.process.mock.calls.map((c: any) => c[0])).toEqual([
      { stripeRefundId: 're_a', paymentIntentId: 'pi_1', amountCents: 3333, currency: 'EUR', refundStatus: 'succeeded', chargeId: 'ch_1', reason: 'duplicate' },
      { stripeRefundId: 're_b', paymentIntentId: 'pi_1', amountCents: 6666, currency: 'EUR', refundStatus: 'succeeded', chargeId: 'ch_1', reason: null },
    ]);
  });

  it('WH12: a charge without payment_intent is ignored', async () => {
    await deliver('charge.refunded', { id: 'ch_9', refunds: { data: [{ id: 're_x', amount: 1 }] } });
    expect(refunds.process).not.toHaveBeenCalled();
  });

  it('WH13: an error is rethrown, stored, and returns the event to received', async () => {
    refunds.process.mockRejectedValueOnce(new Error('No settlement found'));
    await expect(deliver('charge.refunded', {
      id: 'ch_2', payment_intent: 'pi_x', refunds: { data: [{ id: 're_2', amount: 500 }] },
    })).rejects.toThrow('No settlement found');
    expect(prisma.webhook_events.update.mock.calls.at(-1)[0].data).toMatchObject({ status: 'received', error: 'No settlement found' });
  });

  it('WH13b: a refund of a payment that is still unknown after a day ends, and an operator is told', async () => {
    const error = jest.spyOn((svc as any).logger, 'error').mockImplementation(() => undefined);
    const refund = (created: number) => deliver('refund.created', { id: 're_1', payment_intent: 'pi_x', amount: 500, status: 'succeeded' }, { created });
    refunds.process.mockRejectedValue(new UnknownPayment('pi_x'));
    await expect(refund(Date.now() / 1000 - 3600)).rejects.toThrow('No settlement found');
    expect(lastStatus()).toBe('received');
    expect(await refund(Date.now() / 1000 - 90_000)).toBe(true);
    expect(lastStatus()).toBe('failed');
    expect(error).toHaveBeenCalledWith(expect.stringContaining('pi_x'));
    refunds.process.mockRejectedValue(new Error('exceeds gross')); // other errors stay errors
    await expect(refund(Date.now() / 1000 - 90_000)).rejects.toThrow('exceeds gross');
  });

  it.each(['charge.refunded', 'refund.created', 'refund.failed'])('WH13c: %s of a connected account is not about our sales', async (type) => {
    await deliver(type, { id: 're_1', payment_intent: 'pi_x', amount: 500 }, { account: 'acct_1' });
    expect(refunds.process).not.toHaveBeenCalled();
    expect(stripe.listRefunds).not.toHaveBeenCalled();
    expect(lastStatus()).toBe('processed');
  });

  it('WH13c: a card reservation that was released is no refund', async () => {
    refunds.process.mockRejectedValue(new UnknownPayment('pi_1'));
    const refund = { id: 're_1', amount: 100, currency: 'eur', status: 'succeeded' };
    expect(await deliver('charge.refunded', { id: 'ch_1', payment_intent: 'pi_1', captured: false, refunds: { data: [refund] } })).toBe(true);
    expect(lastStatus()).toBe('processed');
    stripe.retrievePaymentIntent.mockResolvedValueOnce({ status: 'canceled' });
    expect(await deliver('refund.created', { ...refund, payment_intent: 'pi_1' })).toBe(true);
    expect(stripe.retrievePaymentIntent).toHaveBeenCalledWith('pi_1');

    await expect(deliver('charge.refunded', { id: 'ch_1', payment_intent: 'pi_1', captured: true, refunds: { data: [refund] } })).rejects.toThrow('pi_1');
    stripe.retrievePaymentIntent.mockResolvedValueOnce({ status: 'succeeded' });
    await expect(deliver('refund.created', { ...refund, payment_intent: 'pi_1' })).rejects.toThrow('pi_1');
    stripe.retrievePaymentIntent.mockRejectedValueOnce(new Error('no answer'));
    await expect(deliver('refund.created', { ...refund, payment_intent: 'pi_1' })).rejects.toThrow('pi_1');
    expect(lastStatus()).toBe('received');
  });

  it('WH14: a payout is recorded only for a connected account', async () => {
    const payout = { id: 'po_1', amount: 5000, currency: 'eur', failure_code: 'account_closed', arrival_date: 1790000000 };
    await deliver('payout.failed', payout);
    expect(payouts.record).not.toHaveBeenCalled();

    await deliver('payout.failed', payout, { account: 'acct_1' });
    expect(payouts.record).toHaveBeenCalledWith({
      payoutId: 'po_1', accountId: 'acct_1', stripeEventId: 'evt_1', amountCents: 5000, currency: 'EUR',
      status: 'failed', failureCode: 'account_closed', failureMessage: null, arrivalDate: 1790000000,
    });
  });

  it.each(['customer.created', 'payment_intent.payment_failed'])('WH15: %s changes nothing', async (type) => {
    await deliver(type, { id: 'x' });
    expect(lastStatus()).toBe('processed');
  });
});
