/**
 * Phase 0.3V — SellNowService unit tests
 *
 * SN2  createOffer — zero price: throws BadRequestException
 * SN4  listUserOffers — returns paged result
 * SN6  counterOffer — not found: throws NotFoundException
 * SN9  getOffer — found: returns offer
 * SN10 getOffer — not found: throws NotFoundException
 * SN11 checkoutSession — accepted offer: returns the url of the payment page
 * SN12 checkoutSession — offer not found: throws NotFoundException
 * SN13 counterOffer — zero counter price: throws BadRequestException
 * SN14 acceptOffer — not found: throws NotFoundException
 * SN15 rejectOffer — not found: throws NotFoundException
 *
 * Offers, counter-offers and purchases are tested on MariaDB in sell-now-db.spec.ts.
 */

import { jest } from '@jest/globals';
import { Test, TestingModule } from '@nestjs/testing';
import { NotFoundException, BadRequestException } from '@nestjs/common';
import { SellNowService } from './sell-now.service';
import { PrismaService } from '../prisma.service';
import type { AuthenticatedUser } from '../auth/auth.types';
import { StripeService } from '../stripe/stripe.service';

const USER = { id: 1, email: 'u@test.invalid', role: 'buyer', emailVerifiedAt: null } as AuthenticatedUser;

const STUB_OFFER = {
  id: BigInt(1), art_lot_id: BigInt(1), buyer_id: BigInt(10),
  offered_price_cents: BigInt(5000), counter_price_cents: null,
  agreed_price_cents: null, currency: 'EUR', status: 'pending',
  notes: null, created_at: new Date(), updated_at: new Date(),
};

const fn = () => jest.fn() as any;
const mockPrisma = {
  sell_now_offers: { findMany: fn(), findFirst: fn(), create: fn(), updateMany: fn(), count: fn() },
  $transaction: fn(),
};

const mockStripe = { enabled: false, createCheckoutSession: jest.fn() as any, retrieveSession: jest.fn() as any, paymentFailed: jest.fn() as any };

describe('Phase 0.3V — SellNowService', () => {
  let svc: SellNowService;

  beforeAll(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        SellNowService,
        { provide: PrismaService, useValue: mockPrisma },
        { provide: StripeService, useValue: mockStripe },
      ],
    }).compile();
    svc = module.get(SellNowService);
  });

  beforeEach(() => { jest.resetAllMocks(); });

  it('SN2: createOffer — zero price: throws BadRequestException', async () => {
    await expect(svc.createOffer(1, 10, { offered_price_cents: 0 })).rejects.toThrow(BadRequestException);
  });

  it('SN4: listUserOffers — returns paged result', async () => {
    mockPrisma.$transaction.mockResolvedValueOnce([[STUB_OFFER], 1]);
    const result = await svc.listUserOffers(10);
    expect(result.data).toHaveLength(1);
    expect(result.meta.total).toBe(1);
  });

  it('SN6: counterOffer — not found: throws NotFoundException', async () => {
    mockPrisma.sell_now_offers.findFirst.mockResolvedValueOnce(null);
    await expect(svc.counterOffer(999, USER, 4500)).rejects.toThrow(NotFoundException);
  });

  it('SN9: getOffer — found: returns offer', async () => {
    mockPrisma.sell_now_offers.findFirst.mockResolvedValueOnce(STUB_OFFER);
    const result = await svc.getOffer(1, 10);
    expect(result.id).toEqual(BigInt(1));
  });

  it('SN10: getOffer — not found: throws NotFoundException', async () => {
    mockPrisma.sell_now_offers.findFirst.mockResolvedValueOnce(null);
    await expect(svc.getOffer(999, 10)).rejects.toThrow(NotFoundException);
  });

  it('SN11: checkoutSession — accepted offer: returns the url of the payment page', async () => {
    const acceptedOffer = {
      ...STUB_OFFER, status: 'accepted', agreed_price_cents: BigInt(5000),
      art_lots: { artworks: { title: 'Test Artwork' }, currency: 'EUR' },
    };
    mockPrisma.sell_now_offers.findFirst.mockResolvedValueOnce(acceptedOffer);
    mockPrisma.sell_now_offers.updateMany.mockResolvedValueOnce({ count: 1 });
    mockStripe.createCheckoutSession.mockResolvedValueOnce({
      checkout_url: 'https://stripe.com/checkout/test123',
      session_id: 'cs_test123',
    });
    const result = await svc.checkoutSession(1, 10);
    expect(result).toEqual({ url: 'https://stripe.com/checkout/test123' });
    expect(mockStripe.createCheckoutSession).toHaveBeenCalledWith(
      expect.objectContaining({
        clientReferenceId: 'sell_now_offer_1', metadata: { sell_now_offer_id: '1' },
        idempotencyKey: 'sell_now_offer_1_after_none', // two clicks at once open one session
        successUrl: expect.stringMatching(/\/offers\?payment=success$/), cancelUrl: expect.stringMatching(/\/offers\?payment=cancelled$/),
      })
    );
    // Without the stored session id the webhook cannot find the offer.
    expect(mockPrisma.sell_now_offers.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ stripe_checkout_session_id: 'cs_test123' }) })
    );
  });

  it('SN16: checkoutSession — reuses an open session instead of creating a second one', async () => {
    mockPrisma.sell_now_offers.findFirst.mockResolvedValueOnce({
      ...STUB_OFFER, status: 'accepted', stripe_checkout_session_id: 'cs_open', art_lots: { artworks: null },
    });
    mockStripe.retrieveSession.mockResolvedValueOnce({ id: 'cs_open', status: 'open', url: 'https://stripe.com/open' });

    expect(await svc.checkoutSession(1, 10)).toEqual({ url: 'https://stripe.com/open' });
    expect(mockStripe.createCheckoutSession).not.toHaveBeenCalled();
  });

  it('SN18: checkoutSession — a completed checkout is not paid again, unless its payment failed afterwards', async () => {
    const pay = () => {
      mockPrisma.sell_now_offers.findFirst.mockResolvedValueOnce({ ...STUB_OFFER, status: 'accepted', stripe_checkout_session_id: 'cs_done', art_lots: { artworks: null } });
      mockStripe.retrieveSession.mockResolvedValueOnce({ id: 'cs_done', status: 'complete' });
      return svc.checkoutSession(1, 10);
    };
    mockStripe.paymentFailed.mockResolvedValueOnce(false);
    await expect(pay()).rejects.toThrow('already being paid');
    mockStripe.paymentFailed.mockResolvedValueOnce(true);
    mockStripe.createCheckoutSession.mockResolvedValueOnce({ checkout_url: 'https://stripe.com/new', session_id: 'cs_new' });
    mockPrisma.sell_now_offers.updateMany.mockResolvedValueOnce({ count: 1 });
    expect(await pay()).toEqual({ url: 'https://stripe.com/new' });
  });

  it('SN17: checkoutSession — without Stripe the answer is 503, not an empty address', async () => {
    mockPrisma.sell_now_offers.findFirst.mockResolvedValueOnce({ ...STUB_OFFER, status: 'accepted', art_lots: { artworks: null } });
    mockStripe.createCheckoutSession.mockResolvedValueOnce({ checkout_url: null, session_id: null });
    await expect(svc.checkoutSession(1, 10)).rejects.toMatchObject({ status: 503 });
  });

  it('SN12: checkoutSession — offer not found: throws NotFoundException', async () => {
    mockPrisma.sell_now_offers.findFirst.mockResolvedValueOnce(null);
    await expect(svc.checkoutSession(999, 10)).rejects.toThrow(NotFoundException);
  });

  it('SN13: counterOffer — zero counter price: throws BadRequestException', async () => {
    await expect(svc.counterOffer(1, USER, 0)).rejects.toThrow(BadRequestException);
  });

  it('SN14: acceptOffer — not found: throws NotFoundException', async () => {
    mockPrisma.sell_now_offers.findFirst.mockResolvedValueOnce(null);
    await expect(svc.acceptOffer(999, USER)).rejects.toThrow(NotFoundException);
  });

  it('SN15: rejectOffer — not found: throws NotFoundException', async () => {
    mockPrisma.sell_now_offers.findFirst.mockResolvedValueOnce(null);
    await expect(svc.rejectOffer(999, USER)).rejects.toThrow(NotFoundException);
  });
});
