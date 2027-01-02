/**
 * Phase 0.5 — StripeWebhookController
 *
 * SW1  valid signature + new event: stores + processes, returns {received:true}
 * SW2  invalid signature: throws BadRequestException
 * SW3  missing signature header: throws BadRequestException
 * SW4  redelivered event: processes the stored row again (a no-op once processed)
 * SW5  processing error: 500, so Stripe delivers the event again
 * SW6  missing STRIPE_WEBHOOK_SECRET: 500
 * SW7  malformed JSON body: throws BadRequestException
 * SW8  event not stored: 500, not processed
 * SW9  event held by another worker: 503
 * SW10 signature older than 5 minutes: rejected (replay)
 * SW11 several v1 signatures: accepted when one matches
 */

import { jest } from '@jest/globals';
import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException, InternalServerErrorException, ServiceUnavailableException } from '@nestjs/common';
import { createHmac } from 'node:crypto';
import { StripeWebhookController } from './stripe-webhook.controller';
import { WebhookHandlerService } from './webhook-handler.service';
import { PrismaService } from '../prisma.service';

const fn = () => jest.fn() as any;

const WEBHOOK_SECRET = 'whsec_test_secret_for_spec';

const mockHandler  = { processWebhookEvent: fn() };
const mockPrisma   = { webhook_events: { create: fn(), findUnique: fn() } };

function makeSignedRequest(body: object, secret: string, at = Date.now()) {
  const rawBody  = Buffer.from(JSON.stringify(body));
  const ts       = Math.floor(at / 1000).toString();
  const signed   = `${ts}.${rawBody.toString('utf8')}`;
  const mac      = createHmac('sha256', secret).update(signed).digest('hex');
  const sig      = `t=${ts},v1=${mac}`;
  return { rawBody, sig };
}

const STUB_EVENT = { id: 'evt_test_1', type: 'payment_intent.succeeded', data: { object: {} } };

describe('Phase 0.5 — StripeWebhookController', () => {
  let ctrl: StripeWebhookController;
  let origSecret: string | undefined;

  beforeAll(async () => {
    const module: TestingModule = await Test.createTestingModule({
      controllers: [StripeWebhookController],
      providers: [
        { provide: WebhookHandlerService, useValue: mockHandler },
        { provide: PrismaService,         useValue: mockPrisma },
      ],
    }).compile();
    ctrl = module.get(StripeWebhookController);
    origSecret = process.env.STRIPE_WEBHOOK_SECRET;
    process.env.STRIPE_WEBHOOK_SECRET = WEBHOOK_SECRET;
  });

  afterAll(() => {
    process.env.STRIPE_WEBHOOK_SECRET = origSecret;
  });

  beforeEach(() => { jest.resetAllMocks(); });

  it('SW1: valid signature + new event: stores + processes', async () => {
    const { rawBody, sig } = makeSignedRequest(STUB_EVENT, WEBHOOK_SECRET);
    mockPrisma.webhook_events.create.mockResolvedValueOnce({ id: BigInt(1) });
    mockHandler.processWebhookEvent.mockResolvedValueOnce(true);

    const result = await ctrl.handle({ rawBody } as any, sig);

    expect(result).toEqual({ received: true });
    expect(mockPrisma.webhook_events.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ stripe_event_id: 'evt_test_1' }) })
    );
    expect(mockHandler.processWebhookEvent).toHaveBeenCalledWith(1);
  });

  it('SW2: invalid signature: throws BadRequestException', async () => {
    const rawBody = Buffer.from(JSON.stringify(STUB_EVENT));
    const badSig  = 't=12345,v1=deadbeefdeadbeef';

    await expect(ctrl.handle({ rawBody } as any, badSig))
      .rejects.toBeInstanceOf(BadRequestException);
  });

  it('SW3: missing signature header: throws BadRequestException', async () => {
    const rawBody = Buffer.from(JSON.stringify(STUB_EVENT));

    await expect(ctrl.handle({ rawBody } as any, undefined as any))
      .rejects.toBeInstanceOf(BadRequestException);
  });

  it('SW4: redelivered event — processes the stored row', async () => {
    const { rawBody, sig } = makeSignedRequest(STUB_EVENT, WEBHOOK_SECRET);
    mockPrisma.webhook_events.create.mockRejectedValueOnce(Object.assign(new Error('Unique'), { code: 'P2002' }));
    mockPrisma.webhook_events.findUnique.mockResolvedValueOnce({ id: BigInt(7) });
    mockHandler.processWebhookEvent.mockResolvedValueOnce(true);

    expect(await ctrl.handle({ rawBody } as any, sig)).toEqual({ received: true });
    expect(mockHandler.processWebhookEvent).toHaveBeenCalledWith(7);
  });

  it('SW5: processing error — 500 so that Stripe retries', async () => {
    const { rawBody, sig } = makeSignedRequest(STUB_EVENT, WEBHOOK_SECRET);
    mockPrisma.webhook_events.create.mockResolvedValueOnce({ id: BigInt(2) });
    mockHandler.processWebhookEvent.mockRejectedValueOnce(new Error('processing blew up'));

    await expect(ctrl.handle({ rawBody } as any, sig)).rejects.toBeInstanceOf(InternalServerErrorException);
  });

  it('SW8: event not stored — 500, not processed', async () => {
    const { rawBody, sig } = makeSignedRequest(STUB_EVENT, WEBHOOK_SECRET);
    mockPrisma.webhook_events.create.mockRejectedValueOnce(new Error('DB down'));

    await expect(ctrl.handle({ rawBody } as any, sig)).rejects.toBeInstanceOf(InternalServerErrorException);
    expect(mockHandler.processWebhookEvent).not.toHaveBeenCalled();
  });

  it('SW9: event held by another worker — 503', async () => {
    const { rawBody, sig } = makeSignedRequest(STUB_EVENT, WEBHOOK_SECRET);
    mockPrisma.webhook_events.create.mockResolvedValueOnce({ id: BigInt(3) });
    mockHandler.processWebhookEvent.mockResolvedValueOnce(false);

    await expect(ctrl.handle({ rawBody } as any, sig)).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('SW10: valid signature older than 5 minutes — rejected', async () => {
    const { rawBody, sig } = makeSignedRequest(STUB_EVENT, WEBHOOK_SECRET, Date.now() - 6 * 60 * 1000);
    await expect(ctrl.handle({ rawBody } as any, sig)).rejects.toBeInstanceOf(BadRequestException);
    expect(mockPrisma.webhook_events.create).not.toHaveBeenCalled();
  });

  it('SW11: several v1 signatures — accepted when one matches', async () => {
    const { rawBody, sig } = makeSignedRequest(STUB_EVENT, WEBHOOK_SECRET);
    mockPrisma.webhook_events.create.mockResolvedValueOnce({ id: BigInt(4) });
    mockHandler.processWebhookEvent.mockResolvedValueOnce(true);

    const rotated = sig.replace(',v1=', `,v1=${'0'.repeat(64)},v1=`);
    expect(await ctrl.handle({ rawBody } as any, rotated)).toEqual({ received: true });
  });

  it('SW6: missing STRIPE_WEBHOOK_SECRET: 500', async () => {
    const savedSecret = process.env.STRIPE_WEBHOOK_SECRET;
    delete process.env.STRIPE_WEBHOOK_SECRET;

    const rawBody = Buffer.from(JSON.stringify(STUB_EVENT));
    await expect(ctrl.handle({ rawBody } as any, 't=1,v1=abc')).rejects.toBeInstanceOf(InternalServerErrorException);
    process.env.STRIPE_WEBHOOK_SECRET = savedSecret;
  });

  it('SW7: malformed JSON body: throws BadRequestException', async () => {
    const rawBody = Buffer.from('not-json{{{');
    const secret  = WEBHOOK_SECRET;
    const ts      = Math.floor(Date.now() / 1000).toString();
    const signed  = `${ts}.${rawBody.toString('utf8')}`;
    const mac     = createHmac('sha256', secret).update(signed).digest('hex');
    const sig     = `t=${ts},v1=${mac}`;

    await expect(ctrl.handle({ rawBody } as any, sig))
      .rejects.toBeInstanceOf(BadRequestException);
  });
});
