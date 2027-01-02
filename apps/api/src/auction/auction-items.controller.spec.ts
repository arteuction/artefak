/**
 * Phase 0.3S — Auction-items sub-route tests
 *
 * AI1  GET  /auction-items/:item/bid-history     — 200 public
 * AI2  POST /auction-items/:item/re-authorize    — 200 auth
 * AI3  POST /auction-items/:item/ship            — 200 auth
 * AI4  POST /auction-items/:item/confirm-delivery — 200 auth
 * AI5  POST /auction-items/:item/checkout-session — 201 winner creates checkout URL
 */

import { Test, TestingModule } from '@nestjs/testing';
import { NestFastifyApplication, FastifyAdapter } from '@nestjs/platform-fastify';
import { JwtModule } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { Injectable } from '@nestjs/common';
import { AuctionItemsController } from './auction-items.controller';
import { AuctionService } from './auction.service';
import { AuctionFulfillmentService } from './auction-fulfillment.service';
import { BidPaymentService } from './bid-payment.service';
import type { AuthenticatedUser, JwtPayload } from '../auth/auth.types';

const JWT_SECRET = 'test-auction-items-secret';

@Injectable()
class TestJwtStrategy extends PassportStrategy(Strategy, 'jwt') {
  constructor() {
    super({ jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(), ignoreExpiration: false, secretOrKey: JWT_SECRET });
  }
  async validate(payload: JwtPayload): Promise<AuthenticatedUser> {
    return { id: payload.sub, email: payload.email, role: payload.role as AuthenticatedUser['role'], emailVerifiedAt: null };
  }
}

const mockService = {
  getBidHistory: async () => [
    { id: 1, amount_cents: 50000, status: 'accepted', bid_type: 'live', created_at: null },
  ],
  createCheckoutSession: async (_itemId: number, _userId: number, _body: Record<string, unknown>) => ({
    checkout_url: 'https://checkout.stripe.com/test/cs_test123',
    amount_cents: 25000,
    currency: 'eur',
  }),
};

const mockPayments = {
  reAuthorize: async (_item: number, _user: number, payment: object) => ({ bid: { id: 1, payment_status: 'authorized', payment } }),
};
const mockFulfillment = {
  ship: async (id: number, body: any) => ({ auction_item_id: id, carrier: body.carrier }),
  confirmDelivery: async (id: number) => ({ auction_item_id: id, delivered_at: '2026-01-01' }),
  saveAddress: async (id: number, userId: number) => ({ auction_item_id: id, winner_user_id: userId }),
};

import jwt from 'jsonwebtoken';
const { sign } = jwt;
function makeToken(role = 'admin') {
  return sign({ sub: 1, email: 'admin@example.com', role }, JWT_SECRET, { expiresIn: '1h' });
}

describe('Phase 0.3S — Auction items controller', () => {
  let app: NestFastifyApplication;

  beforeAll(async () => {
    const module: TestingModule = await Test.createTestingModule({
      imports: [PassportModule, JwtModule.register({ secret: JWT_SECRET })],
      controllers: [AuctionItemsController],
      providers: [{ provide: AuctionService, useValue: mockService },
        { provide: BidPaymentService, useValue: mockPayments }, { provide: AuctionFulfillmentService, useValue: mockFulfillment }, TestJwtStrategy],
    }).compile();

    app = module.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
    app.setGlobalPrefix('api/v1');
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  afterAll(async () => { await app.close(); });

  it('AI1: GET /auction-items/:item/bid-history returns 200 (public)', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/auction-items/1/bid-history' });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.payload);
    expect(Array.isArray(body)).toBe(true);
  });

  const post = (action: string, role: string, payload: object = {}) => app.inject({
    method: 'POST', url: `/api/v1/auction-items/1/${action}`, payload, headers: { authorization: `Bearer ${makeToken(role)}` },
  });

  it('AI2: re-authorize needs a Stripe payment method', async () => {
    expect((await post('re-authorize', 'buyer')).statusCode).toBe(400);
    const res = await post('re-authorize', 'buyer', { payment_method_id: 'pm_1' });
    expect(res.statusCode).toBe(200);
    expect(res.json().bid).toMatchObject({ payment_status: 'authorized', payment: { paymentMethodId: 'pm_1' } });
  });

  it.each(['ship', 'confirm-delivery'])('AI3: %s is for staff only', async (action) => {
    expect((await post(action, 'buyer')).statusCode).toBe(403);
    expect((await post(action, 'operator', { carrier: 'DHL' })).statusCode).toBe(200);
  });

  it('AI4: shipping-address passes the signed-in user', async () => {
    const res = await post('shipping-address', 'buyer', { name: 'A' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ winner_user_id: 1 });
  });

  it('AI5: POST /auction-items/:item/checkout-session returns 201 with checkout_url', async () => {
    const res = await app.inject({
      method: 'POST', url: '/api/v1/auction-items/1/checkout-session',
      payload: { success_url: 'https://example.com/success', cancel_url: 'https://example.com/cancel' },
      headers: { authorization: `Bearer ${makeToken('buyer')}`, 'content-type': 'application/json' },
    });
    expect(res.statusCode).toBe(201);
    const body = JSON.parse(res.payload);
    expect(body).toHaveProperty('checkout_url');
    expect(body).toHaveProperty('amount_cents', 25000);
    expect(body).toHaveProperty('currency', 'eur');
  });
});
