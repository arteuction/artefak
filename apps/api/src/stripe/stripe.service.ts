import { Injectable, Logger } from '@nestjs/common';
import Stripe from 'stripe';

export interface CheckoutLineItem {
  name: string;
  description?: string;
  amount_cents: number;
  currency: string;
  quantity?: number;
}

export interface CreateCheckoutParams {
  lineItems: CheckoutLineItem[];
  successUrl: string;
  cancelUrl: string;
  clientReferenceId?: string;
  customerEmail?: string;
  metadata?: Record<string, string>;
  /** Copied to the PaymentIntent, which does not inherit the session's metadata. */
  paymentIntentMetadata?: Record<string, string>;
  /** Two requests with the same key get the same session. */
  idempotencyKey?: string;
}

export interface PaymentAuthorization {
  id: string; status: string; amountCents: number; currency: string; metadata: Record<string, string>;
  /** Lets the browser of the bidder finish this one payment. Never log or store it. */
  clientSecret: string | null;
  createdAt: Date;
}

export interface SentTransfer { id: string; amountCents: number; currency: string; destination: string | null; outboxId: string | null; externalRef: string | null }

const authorization = (intent: Stripe.PaymentIntent): PaymentAuthorization => ({
  id: intent.id, status: intent.status, amountCents: intent.amount, currency: intent.currency.toUpperCase(),
  metadata: intent.metadata, clientSecret: intent.client_secret, createdAt: new Date(intent.created * 1000),
});

@Injectable()
export class StripeService {
  private readonly logger = new Logger(StripeService.name);
  private readonly stripe: Stripe | null;
  readonly enabled: boolean;

  constructor() {
    const secretKey = process.env.STRIPE_SECRET_KEY ?? '';
    this.enabled = secretKey.startsWith('sk_');
    this.stripe = this.enabled ? new Stripe(secretKey, { apiVersion: '2026-10-28.endive' }) : null;
  }

  async createCheckoutSession(params: CreateCheckoutParams): Promise<{ checkout_url: string | null; session_id: string | null }> {
    if (!this.stripe || !this.enabled) {
      this.logger.warn('STRIPE_SECRET_KEY not set — returning stub checkout session');
      return { checkout_url: null, session_id: null };
    }

    const session = await this.stripe.checkout.sessions.create({
      line_items: params.lineItems.map(item => ({
        price_data: {
          currency: item.currency.toLowerCase(),
          unit_amount: item.amount_cents,
          product_data: { name: item.name, description: item.description },
        },
        quantity: item.quantity ?? 1,
      })),
      mode: 'payment',
      success_url: params.successUrl,
      cancel_url: params.cancelUrl,
      client_reference_id: params.clientReferenceId,
      customer_email: params.customerEmail,
      metadata: params.metadata,
      payment_intent_data: params.paymentIntentMetadata ? { metadata: params.paymentIntentMetadata } : undefined,
    }, ...(params.idempotencyKey ? [{ idempotencyKey: params.idempotencyKey }] : []));

    return { checkout_url: session.url, session_id: session.id };
  }

  async retrieveSession(sessionId: string): Promise<Stripe.Checkout.Session | null> {
    if (!this.stripe) return null;
    return this.stripe.checkout.sessions.retrieve(sessionId);
  }

  /** Closes a page on which somebody could still pay. Throws when it is not certain that nobody did. */
  async expireCheckoutSession(sessionId: string): Promise<void> {
    if (!this.stripe) throw new Error('Stripe is not configured: cannot close a checkout');
    try {
      await this.stripe.checkout.sessions.expire(sessionId);
    } catch (err) {
      const session = await this.stripe.checkout.sessions.retrieve(sessionId);
      if (session.status !== 'expired' && !(await this.paymentFailed(session))) throw err;
    }
  }

  /** A slow payment, like a bank debit, can fail days after its checkout was completed. Nobody can pay there again. */
  async paymentFailed(session: Stripe.Checkout.Session): Promise<boolean> {
    if (!this.stripe || session.status !== 'complete' || session.payment_status !== 'unpaid' || !session.payment_intent) return false;
    const id = typeof session.payment_intent === 'string' ? session.payment_intent : session.payment_intent.id;
    return ['requires_payment_method', 'canceled'].includes((await this.stripe.paymentIntents.retrieve(id)).status);
  }

  constructEvent(payload: string | Buffer, signature: string, secret: string): Stripe.Event {
    if (!this.stripe) throw new Error('Stripe not configured');
    return this.stripe.webhooks.constructEvent(payload, signature, secret);
  }

  async retrieveTransfer(transferId: string): Promise<{ transfer_id: string; amount: number } | null> {
    if (!this.stripe) return null;
    const transfer = await this.stripe.transfers.retrieve(transferId);
    return { transfer_id: transfer.id, amount: transfer.amount };
  }

  /**
   * Find and verify a transfer by transfer_group for crash-recovery reconciliation.
   *
   * transfer_group is a grouping hint, not a unique constraint at Stripe. We verify
   * that the match has the correct external_ref in metadata, plus matching destination,
   * currency and amount. Returns null only when Stripe has no transfer in the group, so
   * that a new one is safe. Throws when it is not clear: several match, those in the group
   * do not match, or Stripe does not answer.
   */
  async findTransferByGroup(params: {
    transferGroup: string;
    externalRef: string;
    amountCents: number;
    currency: string;
    destination: string;
  }): Promise<{ transfer_id: string; amount: number } | null> {
    if (!this.stripe) return null;
    // More than one, so that unexpected duplicates are seen.
    const { data } = await this.stripe.transfers.list({ transfer_group: params.transferGroup, limit: 10 });
    if (data.length === 0) return null;

    const verified = data.filter(t =>
      t.metadata?.['external_ref'] === params.externalRef &&
      t.destination === params.destination &&
      t.currency === params.currency.toLowerCase() &&
      t.amount === params.amountCents,
    );
    if (verified.length === 1) return { transfer_id: verified[0].id, amount: verified[0].amount };

    throw new Error(
      `Check Stripe by hand: ${verified.length} of the ${data.length} transfer(s) in ${params.transferGroup} match (${data.map(t => t.id).join(', ')})`,
    );
  }

  /**
   * Takes `amountCents` of a reserved payment. Stripe releases the rest, which exists after automatic bids: they
   * reserve the maximum of the bidder. One that Stripe reports as already captured counts as
   * success. Throws when it was not captured, and when Stripe is not configured.
   */
  async capturePaymentIntent(paymentIntentId: string, amountCents: number): Promise<{ amount_received: number }> {
    if (!this.stripe) throw new Error('Stripe is not configured: cannot capture a payment');
    try {
      const pi = await this.stripe.paymentIntents.capture(paymentIntentId, { amount_to_capture: amountCents });
      return { amount_received: pi.amount_received };
    } catch (err: any) {
      if (err?.code !== 'payment_intent_unexpected_state') throw err;
      const pi = await this.stripe.paymentIntents.retrieve(paymentIntentId);
      if (pi.status !== 'succeeded') throw err;
      return { amount_received: pi.amount_received };
    }
  }

  /** Reserves the amount on the card. The money is taken later by capturePaymentIntent. */
  async authorizePayment(params: {
    amountCents: number; currency: string; paymentMethodId: string; metadata: Record<string, string>;
  }): Promise<PaymentAuthorization> {
    if (!this.stripe) throw new Error('Stripe is not configured: cannot authorize a payment');
    const intent = await this.stripe.paymentIntents.create({
      amount: params.amountCents,
      currency: params.currency.toLowerCase(),
      payment_method: params.paymentMethodId,
      allowed_payment_method_types: ['card'],
      capture_method: 'manual',
      confirm: true,
      metadata: params.metadata,
    });
    return authorization(intent);
  }

  /** A payment that the bidder has just confirmed with the bank. */
  async retrievePaymentIntent(paymentIntentId: string): Promise<PaymentAuthorization> {
    if (!this.stripe) throw new Error('Stripe is not configured: cannot read a payment');
    return authorization(await this.stripe.paymentIntents.retrieve(paymentIntentId));
  }

  /**
   * Payments that `site` reserved before a moment and that nobody has taken or released.
   * New payments can be missing for some minutes, because Stripe's search runs behind.
   */
  async reservedPayments(site: string, before: Date): Promise<string[]> {
    if (!this.stripe) throw new Error('Stripe is not configured: cannot search payments');
    const value = site.replace(/["\\]/g, '\\$&');
    const query = `status:"requires_capture" AND metadata["site"]:"${value}" AND created<${Math.floor(before.getTime() / 1000)}`;
    const ids: string[] = [];
    // The search compares an older copy of the status. The payment it returns has the status of now.
    for await (const intent of this.stripe.paymentIntents.search({ query, limit: 100 }))
      if (intent.status === 'requires_capture') ids.push(intent.id);
    return ids;
  }

  /**
   * What Stripe received and sent to connected accounts in a period, in cents. The end is exclusive.
   * Card payments are of type `charge`, other methods of type `payment`. Transfers are negative there.
   */
  async balanceTotals(from: Date, until: Date): Promise<{ received: bigint; transferred: bigint }> {
    if (!this.stripe) throw new Error('Stripe is not configured: cannot read the balance');
    const created = { gte: Math.floor(from.getTime() / 1000), lt: Math.floor(until.getTime() / 1000) };
    const sum = async (type: string): Promise<bigint> => {
      let total = 0n;
      for await (const entry of this.stripe!.balanceTransactions.list({ type, created, limit: 100 })) total += BigInt(entry.amount);
      return total;
    };
    return { received: (await sum('charge')) + (await sum('payment')), transferred: -(await sum('transfer')) };
  }

  /** Events of this account since a moment, the newest first. Stripe keeps them for 30 days. At most 20 types. */
  async *events(types: readonly string[], since: Date): AsyncGenerator<Stripe.Event> {
    if (!this.stripe) throw new Error('Stripe is not configured: cannot read events');
    yield* this.stripe.events.list({ types: [...types], created: { gte: Math.floor(since.getTime() / 1000) }, limit: 100 });
  }

  /** Transfers since a moment, the newest first. Ours name the row of transfer_outbox and the mark of the attempt. */
  async *transfers(since: Date): AsyncGenerator<SentTransfer> {
    if (!this.stripe) throw new Error('Stripe is not configured: cannot read transfers');
    for await (const { id, amount, currency, destination, metadata } of this.stripe.transfers.list({ created: { gte: Math.floor(since.getTime() / 1000) }, limit: 100 }))
      yield {
        id, amountCents: amount, currency: currency.toUpperCase(), destination: typeof destination === 'string' ? destination : destination?.id ?? null,
        outboxId: metadata?.['outbox_id'] ?? null, externalRef: metadata?.['external_ref'] ?? null,
      };
  }

  async listRefunds(chargeId: string): Promise<Stripe.Refund[]> {
    if (!this.stripe) throw new Error('Stripe is not configured: cannot read refunds');
    const refunds: Stripe.Refund[] = [];
    for await (const refund of this.stripe.refunds.list({ charge: chargeId, limit: 100 })) refunds.push(refund);
    return refunds;
  }

  /** Releases an authorized, not captured PaymentIntent. Throws when it is not certain that no money was taken. */
  async cancelPaymentIntent(paymentIntentId: string): Promise<void> {
    if (!this.stripe) throw new Error('Stripe is not configured: cannot cancel a payment');
    try {
      await this.stripe.paymentIntents.cancel(paymentIntentId);
    } catch (err) {
      // Stripe refuses it also when it has canceled the payment itself, after 7 days.
      if ((await this.stripe.paymentIntents.retrieve(paymentIntentId)).status !== 'canceled') throw err;
    }
  }

  /** What was taken back from a transfer. `order_id` is null when it was not this application that did it. */
  async listReversals(transferId: string): Promise<{ reversal_id: string; amount_cents: number; order_id: string | null }[]> {
    if (!this.stripe) throw new Error('Stripe is not configured: cannot read reversals');
    const reversals: { reversal_id: string; amount_cents: number; order_id: string | null }[] = [];
    for await (const { id, amount, metadata } of this.stripe.transfers.listReversals(transferId, { limit: 100 }))
      reversals.push({ reversal_id: id, amount_cents: amount, order_id: metadata?.['order_id'] ?? null });
    return reversals;
  }

  /** Reverses (part of) a prior transfer to a connected account. Idempotent on the supplied key. */
  async createTransferReversal(params: {
    transfer_id: string;
    amount_cents: number;
    idempotency_key: string;
    order_id: string;
  }): Promise<{ reversal_id: string } | null> {
    if (!this.stripe) {
      this.logger.warn('Stripe not configured — skipping transfer reversal');
      return null;
    }
    const reversal = await this.stripe.transfers.createReversal(
      params.transfer_id,
      { amount: params.amount_cents, metadata: { order_id: params.order_id } },
      { idempotencyKey: params.idempotency_key },
    );
    return { reversal_id: reversal.id };
  }

  async createTransfer(params: {
    amount_cents: number;
    currency: string;
    destination: string;
    transfer_group?: string;
    /** Stable key for at-most-once delivery — required in production */
    idempotency_key?: string;
    metadata?: Record<string, string>;
  }): Promise<{ transfer_id: string } | null> {
    if (!this.stripe) {
      this.logger.warn('Stripe not configured — skipping transfer');
      return null;
    }
    const requestOptions = params.idempotency_key
      ? { idempotencyKey: params.idempotency_key }
      : undefined;
    const transfer = await this.stripe.transfers.create(
      {
        amount: params.amount_cents,
        currency: params.currency.toLowerCase(),
        destination: params.destination,
        transfer_group: params.transfer_group,
        metadata: params.metadata,
      },
      requestOptions,
    );
    return { transfer_id: transfer.id };
  }
}
