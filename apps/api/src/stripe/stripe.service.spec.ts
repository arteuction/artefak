/**
 * Phase 0.6A — StripeService unit tests
 *
 * ST1  disabled (no STRIPE_SECRET_KEY): createCheckoutSession returns null checkout_url
 * ST2  disabled: retrieveSession returns null
 * ST3  disabled: constructEvent throws
 * ST4  disabled: retrieveTransfer returns null
 * ST5  disabled: findTransferByGroup returns null
 * ST6  disabled: createTransfer returns null
 * ST7  enabled (mock): createCheckoutSession calls stripe.checkout.sessions.create
 * ST8  enabled (mock): createTransfer calls stripe.transfers.create with idempotency_key
 * ST9  enabled (mock): findTransferByGroup returns match when single verified transfer
 * ST10 enabled (mock): findTransferByGroup throws when the answer is unclear or missing
 * ST11 disabled: createTransferReversal returns null
 * ST13 enabled (mock): balanceTotals adds whole cents over all pages, transfers as a positive number
 * ST12 enabled (mock): createTransferReversal passes amount and idempotency_key to stripe.transfers.createReversal
 */

import { jest } from '@jest/globals';
import { StripeService } from './stripe.service';

describe('Phase 0.6A — StripeService', () => {
  describe('disabled (no credentials)', () => {
    let svc: StripeService;

    beforeAll(() => {
      delete process.env.STRIPE_SECRET_KEY;
      svc = new StripeService();
    });

    it('ST1: createCheckoutSession returns null urls', async () => {
      const result = await svc.createCheckoutSession({
        lineItems: [{ name: 'Test', amount_cents: 1000, currency: 'eur' }],
        successUrl: 'https://example.com/success',
        cancelUrl: 'https://example.com/cancel',
      });
      expect(result.checkout_url).toBeNull();
      expect(result.session_id).toBeNull();
    });

    it('ST2: retrieveSession returns null', async () => {
      const result = await svc.retrieveSession('cs_test');
      expect(result).toBeNull();
    });

    it('ST3: constructEvent throws when stripe not configured', () => {
      expect(() => svc.constructEvent('{}', 'sig', 'secret')).toThrow('Stripe not configured');
    });

    it('ST4: retrieveTransfer returns null', async () => {
      const result = await svc.retrieveTransfer('tr_test');
      expect(result).toBeNull();
    });

    it('ST5: findTransferByGroup returns null', async () => {
      const result = await svc.findTransferByGroup({
        transferGroup: 'grp', externalRef: 'ref', amountCents: 100, currency: 'eur', destination: 'acct_1',
      });
      expect(result).toBeNull();
    });

    it('ST6: createTransfer returns null', async () => {
      const result = await svc.createTransfer({ amount_cents: 100, currency: 'eur', destination: 'acct_1' });
      expect(result).toBeNull();
    });

    it('ST11: createTransferReversal returns null', async () => {
      const result = await svc.createTransferReversal({ transfer_id: 'tr_1', amount_cents: 100, idempotency_key: 'k', order_id: '1' });
      expect(result).toBeNull();
    });
  });

  describe('enabled (mocked stripe client)', () => {
    let svc: StripeService;

    const mockSession = { id: 'cs_mock', url: 'https://checkout.stripe.com/mock' };
    const mockTransfer = { id: 'tr_mock', amount: 5000 };

    const mockStripeClient = {
      checkout: { sessions: { create: jest.fn(async () => mockSession) as any, expire: jest.fn() as any, retrieve: jest.fn() as any } },
      balanceTransactions: { list: jest.fn() as any },
      paymentIntents: { create: jest.fn() as any, retrieve: jest.fn() as any, cancel: jest.fn() as any, search: jest.fn() as any },
      transfers: {
        create: jest.fn(async () => mockTransfer) as any,
        retrieve: jest.fn(async () => ({ ...mockTransfer, destination: 'acct_1', currency: 'eur', metadata: {} })) as any,
        list: jest.fn(async () => ({ data: [] })) as any,
        createReversal: jest.fn(async () => ({ id: 'trr_mock' })) as any,
      },
    };

    beforeAll(() => {
      process.env.STRIPE_SECRET_KEY = 'sk_test_mock';
      svc = new StripeService();
      // Inject mock client directly
      (svc as any).stripe = mockStripeClient;
    });

    afterAll(() => {
      delete process.env.STRIPE_SECRET_KEY;
    });

    it('ST14: a payment for a bid is reserved, not taken, and says what the browser needs to confirm it', async () => {
      const intent = { id: 'pi_1', status: 'requires_action', amount: 5000, currency: 'eur', metadata: { bidder_id: '7' }, client_secret: 'pi_1_secret', created: 1_800_000_000 };
      const seen = { id: 'pi_1', status: 'requires_action', amountCents: 5000, currency: 'EUR', metadata: { bidder_id: '7' }, clientSecret: 'pi_1_secret', createdAt: new Date(1_800_000_000_000) };
      mockStripeClient.paymentIntents.create.mockResolvedValue(intent);
      mockStripeClient.paymentIntents.retrieve.mockResolvedValue(intent);
      expect(await svc.authorizePayment({ amountCents: 5000, currency: 'EUR', paymentMethodId: 'pm_1', metadata: { bidder_id: '7' } })).toEqual(seen);
      expect(mockStripeClient.paymentIntents.create).toHaveBeenCalledWith(expect.objectContaining({ amount: 5000, currency: 'eur', capture_method: 'manual', confirm: true }));
      expect(await svc.retrievePaymentIntent('pi_1')).toEqual(seen);
    });

    it('ST16: finds the reservations of this site, and trusts their status only when it is read again', async () => {
      mockStripeClient.paymentIntents.search.mockReturnValue([{ id: 'pi_a', status: 'requires_capture' }, { id: 'pi_b', status: 'succeeded' }]);
      expect(await svc.reservedPayments('https://a.test/"x"', new Date(1_800_000_000_500))).toEqual(['pi_a']);
      expect(mockStripeClient.paymentIntents.search).toHaveBeenCalledWith({
        query: 'status:"requires_capture" AND metadata["site"]:"https://a.test/\\"x\\"" AND created<1800000000', limit: 100,
      });
    });

    it('ST15: a payment counts as released only when Stripe says so', async () => {
      const { cancel, retrieve } = mockStripeClient.paymentIntents;
      cancel.mockResolvedValueOnce({});
      await svc.cancelPaymentIntent('pi_1');
      expect(retrieve).not.toHaveBeenCalled();

      cancel.mockRejectedValue(new Error('refused'));
      retrieve.mockResolvedValueOnce({ status: 'canceled' });
      await svc.cancelPaymentIntent('pi_1'); // Stripe has canceled it after 7 days
      retrieve.mockResolvedValueOnce({ status: 'succeeded' });
      await expect(svc.cancelPaymentIntent('pi_1')).rejects.toThrow('refused');
      retrieve.mockRejectedValueOnce(new Error('no answer'));
      await expect(svc.cancelPaymentIntent('pi_1')).rejects.toThrow('no answer');
    });

    beforeEach(() => { jest.resetAllMocks(); });

    it('ST7: createCheckoutSession calls stripe and returns url + session_id', async () => {
      mockStripeClient.checkout.sessions.create.mockResolvedValueOnce(mockSession);
      const result = await svc.createCheckoutSession({
        lineItems: [{ name: 'Artwork', amount_cents: 10000, currency: 'eur', description: 'Test' }],
        successUrl: 'https://example.com/success',
        cancelUrl: 'https://example.com/cancel',
        clientReferenceId: 'auction_item:1',
        metadata: { auction_item_id: '1' },
      });
      expect(result.checkout_url).toBe('https://checkout.stripe.com/mock');
      expect(result.session_id).toBe('cs_mock');
      expect(mockStripeClient.checkout.sessions.create).toHaveBeenCalledWith(
        expect.objectContaining({
          mode: 'payment',
          client_reference_id: 'auction_item:1',
          metadata: { auction_item_id: '1' },
        })
      );
    });

    it('ST14: capturePaymentIntent takes only the given amount, although more can be reserved', async () => {
      const capture = jest.fn(async (_id: string, params: any) => ({ amount_received: params.amount_to_capture }));
      const own = new StripeService();
      (own as any).stripe = { paymentIntents: { capture } };
      expect(await own.capturePaymentIntent('pi_1', 3100)).toEqual({ amount_received: 3100 });
      expect(capture).toHaveBeenCalledWith('pi_1', { amount_to_capture: 3100 });
    });

    it('ST8: createTransfer passes idempotency_key as request option', async () => {
      mockStripeClient.transfers.create.mockResolvedValueOnce(mockTransfer);
      const result = await svc.createTransfer({
        amount_cents: 5000,
        currency: 'EUR',
        destination: 'acct_1',
        transfer_group: 'grp_1',
        idempotency_key: 'idem_key_1',
        metadata: { external_ref: 'ext_1' },
      });
      expect(result?.transfer_id).toBe('tr_mock');
      expect(mockStripeClient.transfers.create).toHaveBeenCalledWith(
        expect.objectContaining({ amount: 5000, currency: 'eur', destination: 'acct_1' }),
        expect.objectContaining({ idempotencyKey: 'idem_key_1' }),
      );
    });

    it('ST9: findTransferByGroup returns match when exactly one verified transfer', async () => {
      mockStripeClient.transfers.list.mockResolvedValueOnce({
        data: [{
          id: 'tr_verified', amount: 1000, currency: 'eur',
          destination: 'acct_dest', metadata: { external_ref: 'ref_1' },
        }],
      });
      const result = await svc.findTransferByGroup({
        transferGroup: 'grp_1', externalRef: 'ref_1', amountCents: 1000, currency: 'EUR', destination: 'acct_dest',
      });
      expect(result?.transfer_id).toBe('tr_verified');
    });

    it('ST12: createTransferReversal passes amount and idempotency_key to Stripe', async () => {
      mockStripeClient.transfers.createReversal.mockResolvedValueOnce({ id: 'trr_1' });
      const result = await svc.createTransferReversal({
        transfer_id: 'tr_artist', amount_cents: 4500, idempotency_key: 'rev_re_1_line_101', order_id: '30',
      });
      expect(result?.reversal_id).toBe('trr_1');
      expect(mockStripeClient.transfers.createReversal).toHaveBeenCalledWith(
        'tr_artist', { amount: 4500, metadata: { order_id: '30' } }, { idempotencyKey: 'rev_re_1_line_101' },
      );
    });

    it('ST14: expireCheckoutSession throws unless nobody can pay there any more', async () => {
      mockStripeClient.checkout.sessions.expire.mockRejectedValue(new Error('not open'));
      const ends = (session: object, payment = 'processing') => {
        mockStripeClient.checkout.sessions.retrieve.mockResolvedValueOnce(session);
        mockStripeClient.paymentIntents.retrieve.mockReset().mockResolvedValueOnce({ status: payment });
        return svc.expireCheckoutSession('cs_1');
      };
      const debit = { status: 'complete', payment_status: 'unpaid', payment_intent: 'pi_1' };
      await ends({ status: 'expired' });
      await ends(debit, 'requires_payment_method');
      await expect(ends(debit)).rejects.toThrow('not open');
      await expect(ends(debit, 'succeeded')).rejects.toThrow('not open');
      await expect(ends({ ...debit, payment_status: 'paid' }, 'requires_payment_method')).rejects.toThrow('not open');
    });

    it('ST10: findTransferByGroup throws when it cannot say that there is no transfer', async () => {
      const t = { id: 'tr_1', amount: 1000, currency: 'eur', destination: 'acct_dest', metadata: { external_ref: 'ref_dup' } };
      const find = () => svc.findTransferByGroup({
        transferGroup: 'grp_dup', externalRef: 'ref_dup', amountCents: 1000, currency: 'EUR', destination: 'acct_dest',
      });
      mockStripeClient.transfers.list.mockResolvedValueOnce({ data: [t, { ...t, id: 'tr_2' }] });
      await expect(find()).rejects.toThrow('tr_1, tr_2');
      mockStripeClient.transfers.list.mockResolvedValueOnce({ data: [{ ...t, amount: 999 }] });
      await expect(find()).rejects.toThrow('Check Stripe by hand');
      mockStripeClient.transfers.list.mockRejectedValueOnce(new Error('timeout'));
      await expect(find()).rejects.toThrow('timeout');
      mockStripeClient.transfers.list.mockResolvedValueOnce({ data: [] });
      expect(await find()).toBeNull();
    });

    it('ST13: balanceTotals adds card and other payments, and turns transfers positive', async () => {
      const amounts: Record<string, number[]> = { charge: [1005, 10], payment: [1], transfer: [-700, -33] };
      mockStripeClient.balanceTransactions.list.mockImplementation(async function* ({ type }: { type: string }) {
        for (const amount of amounts[type]) yield { amount };
      });
      const from = new Date('2031-03-01T00:00:00Z');
      expect(await svc.balanceTotals(from, new Date('2031-03-02T00:00:00Z'))).toEqual({ received: 1016n, transferred: 733n });
      expect(mockStripeClient.balanceTransactions.list).toHaveBeenCalledWith(
        { type: 'charge', created: { gte: from.getTime() / 1000, lt: from.getTime() / 1000 + 86_400 }, limit: 100 });
    });
  });
});
