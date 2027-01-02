import {
  Controller, Post, Headers, RawBodyRequest, Req,
  HttpCode, Logger, BadRequestException, InternalServerErrorException, ServiceUnavailableException,
} from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import { Request } from 'express';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { PrismaService } from '../prisma.service';
import { WebhookHandlerService } from './webhook-handler.service';

/** Same as the Stripe SDK default. */
const SIGNATURE_TOLERANCE_SECONDS = 300;

/**
 * Stripe webhook receiver.
 *
 * 1. Verifies Stripe-Signature (HMAC-SHA256, timing-safe compare).
 * 2. Inserts webhook_events with status 'received' (idempotent on stripe_event_id).
 * 3. Processes it. Synchronous: Stripe is the retry queue.
 * 4. Returns 200 only when the event is processed. Any other result is an error
 *    status, so Stripe delivers the event again and the stored row is retried.
 *
 * Laravel answers 200 once the event is stored, because its own queue retries.
 */
@ApiExcludeController()
@Controller('stripe')
export class StripeWebhookController {
  private readonly logger = new Logger(StripeWebhookController.name);

  constructor(
    private readonly prisma:   PrismaService,
    private readonly handler:  WebhookHandlerService,
  ) {}

  /** No limit per address: many events come at once from few addresses, and the signature says who sends them. */
  @Post('webhook')
  @SkipThrottle()
  @HttpCode(200)
  async handle(
    @Req() req: RawBodyRequest<Request>,
    @Headers('stripe-signature') sig: string,
  ): Promise<{ received: boolean }> {
    const secret  = process.env.STRIPE_WEBHOOK_SECRET;
    const rawBody = (req as any).rawBody as Buffer | undefined;

    if (!secret || !rawBody) {
      this.logger.error('STRIPE_WEBHOOK_SECRET not set or rawBody missing');
      throw new InternalServerErrorException('Webhook receiver is not configured');
    }

    if (!sig || !this.verifySignature(rawBody, sig, secret)) {
      throw new BadRequestException('Invalid Stripe signature');
    }

    let event: any;
    try {
      event = JSON.parse(rawBody.toString('utf8'));
    } catch {
      throw new BadRequestException('Invalid JSON payload');
    }

    const stripeEventId = event.id;
    if (!stripeEventId) throw new BadRequestException('Missing event id');

    const now = new Date();

    // Insert webhook_event — idempotent on stripe_event_id
    let webhookEventId: number;
    try {
      const row = await this.prisma.webhook_events.create({
        data: {
          stripe_event_id: stripeEventId,
          type:            event.type,
          payload:         rawBody.toString('utf8'),
          status:          'received',
          created_at:      now,
          updated_at:      now,
        },
        select: { id: true },
      });
      webhookEventId = Number(row.id);
    } catch (err: any) {
      // Delivered before: process the stored row, which is a no-op once it is processed.
      const stored = err?.code === 'P2002'
        ? await this.prisma.webhook_events.findUnique({ where: { stripe_event_id: stripeEventId }, select: { id: true } })
        : null;
      if (!stored) {
        this.logger.error(`Failed to store webhook event ${stripeEventId}: ${err?.message}`);
        throw new InternalServerErrorException('Webhook event not stored');
      }
      webhookEventId = Number(stored.id);
    }

    let processed: boolean;
    try {
      processed = await this.handler.processWebhookEvent(webhookEventId);
    } catch (err: any) {
      this.logger.error(`Webhook processing failed for event ${stripeEventId}: ${err?.message}`);
      throw new InternalServerErrorException('Webhook event not processed');
    }
    if (!processed) throw new ServiceUnavailableException('Webhook event is being processed');

    return { received: true };
  }

  /**
   * Stripe-Signature: t=<timestamp>,v1=<sig>[,v1=<sig>...]; several v1 while a secret is rotated.
   * v1 = HMAC-SHA256(secret, `${t}.${rawBody}`). Old timestamps are rejected to stop replays.
   */
  private verifySignature(rawBody: Buffer, header: string, secret: string): boolean {
    const parts     = header.split(',').map((p) => p.trim().split('='));
    const timestamp = parts.find(([k]) => k === 't')?.[1];
    const age       = Math.abs(Date.now() / 1000 - Number(timestamp));
    if (!timestamp || !(age <= SIGNATURE_TOLERANCE_SECONDS)) return false;

    const mac = createHmac('sha256', secret).update(`${timestamp}.`).update(rawBody).digest();
    return parts.some(([k, v]) => {
      if (k !== 'v1' || !v) return false;
      const given = Buffer.from(v, 'hex');
      return given.length === mac.length && timingSafeEqual(given, mac);
    });
  }
}
