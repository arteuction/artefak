import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { PrismaService } from '../prisma.service';
import { StripeService } from '../stripe/stripe.service';
import { CloseAuctionItemService } from '../auction/close-auction-item.service';

/**
 * Scheduled task runner — mirrors Laravel Kernel scheduler exactly.
 *
 * auction:close-expired-lots    → every minute (matches Laravel schedule)
 * auction:expire-bid-authorizations → every hour
 *
 * In production these will move to a dedicated worker process.
 * For PoC they run inside the API process.
 */
@Injectable()
export class SchedulerService {
  private readonly logger = new Logger(SchedulerService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly stripe: StripeService,
    private readonly closeItem: CloseAuctionItemService,
  ) {}

  /**
   * Every minute: close auction items whose auction has ended.
   * Mirrors CloseExpiredLotsCommand + CloseAuctionItemJob.
   * Uses a raw query join (more efficient than whereHas at scale).
   */
  @Cron(CronExpression.EVERY_MINUTE, { name: 'close-expired-lots' })
  async closeExpiredLots(): Promise<void> {
    const now = new Date();

    // Find open items in ended auctions
    const expiredItems = await this.prisma.$queryRaw<{ id: bigint }[]>`
      SELECT ai.id
      FROM auction_items ai
      INNER JOIN auctions a ON a.id = ai.auction_id
      WHERE ai.status = 'open'
        AND a.ends_at <= ${now}
      LIMIT 200
    `;

    if (expiredItems.length === 0) return;

    let closed = 0;
    for (const item of expiredItems) {
      try {
        if (await this.closeItem.execute(BigInt(item.id))) closed++;
      } catch (err: any) {
        this.logger.error(`Failed to close auction item ${item.id}: ${err?.message}`);
      }
    }

    if (closed > 0) this.logger.log(`Closed ${closed} expired auction item(s)`);
  }

  /**
   * Every hour: cancel and mark bids whose Stripe authorization has expired.
   * Mirrors ExpireBidAuthorizations command.
   * Stripe cancels uncaptured PIs after 7 days.
   */
  @Cron(CronExpression.EVERY_HOUR, { name: 'expire-bid-authorizations' })
  async expireBidAuthorizations(): Promise<void> {
    const now = new Date();

    const expiredBids = await this.prisma.bid.findMany({
      where: {
        status:                    { in: ['accepted', 'won'] as any[] },
        payment_status:            'authorized' as any,
        authorization_expires_at:  { not: null, lte: now },
      },
      select: { id: true, status: true, auction_item_id: true, amount_cents: true, user_id: true, stripe_payment_intent_id: true },
      take: 100,
    });

    if (expiredBids.length === 0) return;

    let processed = 0;
    for (const bid of expiredBids) {
      try {
        if (bid.stripe_payment_intent_id && this.stripe.enabled) {
          try {
            await this.stripe.cancelPaymentIntent(bid.stripe_payment_intent_id);
          } catch (err: any) {
            // Usually Stripe has canceled it already.
            this.logger.warn(`Could not cancel ${bid.stripe_payment_intent_id}: ${err?.message}`);
          }
        }

        await this.prisma.bid.update({
          where: { id: bid.id },
          data:  { payment_status: 'authorization_expired' as any, updated_at: new Date() },
        });

        if (bid.status === 'won') {
          this.logger.warn(
            `Winning bid ${bid.id} (item ${bid.auction_item_id}) authorization expired — ` +
            `winner ${bid.user_id} must re-authorize EUR ${Number(bid.amount_cents) / 100}`
          );
        }

        processed++;
      } catch (err: any) {
        this.logger.error(`Failed to expire bid ${bid.id}: ${err?.message}`);
      }
    }

    if (processed > 0) this.logger.log(`Expired ${processed} bid authorization(s)`);
  }

  /**
   * Every 30 seconds: dispatch pending domain_events to event listeners.
   *
   * Multi-instance safety: each event is claimed atomically with an UPDATE WHERE
   * status='pending'. Only one instance can transition a row from pending→processing.
   * An instance that crashes leaves the row in 'processing'; a lease expiry scan
   * (see recoverStaleClaims) resets it to 'pending' after LEASE_TIMEOUT_MS.
   */
  private static readonly DOMAIN_EVENT_LEASE_MS = 5 * 60 * 1000; // 5 min

  @Cron('*/30 * * * * *', { name: 'dispatch-domain-events' })
  async dispatchDomainEvents(): Promise<void> {
    const now = new Date();

    const events = await this.prisma.domain_events.findMany({
      where: { status: 'pending' as any, next_attempt_at: { lte: now } },
      orderBy: [{ next_attempt_at: 'asc' }],
      take: 50,
    });

    if (events.length === 0) return;

    let dispatched = 0;
    for (const event of events) {
      // Atomic claim: UPDATE ... WHERE status = 'pending' AND id = ?
      // If another instance already claimed it, rowsAffected = 0 and we skip.
      const claimed = await this.prisma.$executeRaw`
        UPDATE domain_events
        SET    status = 'processing',
               attempt = attempt + 1,
               lease_expires_at = ${new Date(Date.now() + SchedulerService.DOMAIN_EVENT_LEASE_MS)},
               updated_at = ${new Date()}
        WHERE  id = ${event.id}
          AND  status = 'pending'
      `;
      if (claimed === 0) continue; // another instance claimed it

      try {
        await this.handleDomainEvent(event.event_type, JSON.parse(event.payload));

        await this.prisma.$executeRaw`
          UPDATE domain_events
          SET status = 'dispatched', lease_expires_at = NULL, updated_at = ${new Date()}
          WHERE id = ${event.id}
        `;
        dispatched++;
      } catch (err: any) {
        const backoffSecs = Math.min(300, 30 * Math.pow(2, event.attempt));
        const nextAttempt = new Date(Date.now() + backoffSecs * 1000);
        await this.prisma.$executeRaw`
          UPDATE domain_events
          SET status = 'pending', lease_expires_at = NULL,
              last_error = ${(err as any)?.message?.slice(0, 500)},
              next_attempt_at = ${nextAttempt}, updated_at = ${new Date()}
          WHERE id = ${event.id}
        `;
        this.logger.error(`domain_event ${event.id} (${event.event_type}) failed: ${err?.message}`);
      }
    }

    if (dispatched > 0) this.logger.log(`Dispatched ${dispatched} domain event(s)`);
  }

  private async handleDomainEvent(eventType: string, payload: unknown): Promise<void> {
    switch (eventType) {
      case 'artwork.derivatives_requested': {
        const p = payload as { artwork_id: number; slug: string };
        this.logger.log(`Generating derivatives for artwork ${p.slug} (id=${p.artwork_id})`);
        // Real derivative generation (resize, watermark) would dispatch to an image
        // processing worker here. For now we log and mark complete so the outbox
        // does not retry indefinitely; the image pipeline is an M2 infrastructure task.
        break;
      }
      case 'artwork.published':
      case 'auction.closed':
      case 'bid.won':
      case 'settlement.completed':
        this.logger.debug(`domain_event '${eventType}' received — no handler yet`);
        break;
      default:
        this.logger.debug(`domain_event '${eventType}' has no registered handler`);
    }
  }

  /**
   * Every minute: dispatch released Stripe transfer outbox entries.
   *
   * A new row has next_attempt_at = NULL and is not selected: as in Laravel, an admin starts each
   * payout (AdminService.disburseSettlementLine sets the time). Only retries are automatic, with
   * the same limits as Laravel DispatchStripeTransfer: 2^attempt minutes apart, 'failed' after 5.
   *
   * Multi-instance safety: each entry is claimed atomically with an UPDATE WHERE
   * status='pending'. Only one instance can transition pending→processing.
   *
   * Stripe idempotency: the key is the row's stripe_idempotency_key, the same one Laravel sends,
   * so the two stacks can never pay one row twice. Stripe keeps keys for at least 24 hours; for
   * later retries we first look for the original transfer before creating a new one.
   */
  private static readonly TRANSFER_LEASE_MS = 10 * 60 * 1000; // 10 min
  private static readonly TRANSFER_MAX_ATTEMPTS = 5;

  @Cron(CronExpression.EVERY_MINUTE, { name: 'dispatch-transfer-outbox' })
  async dispatchTransferOutbox(): Promise<void> {
    if (!this.stripe.enabled) return;

    const now = new Date();
    const entries = await this.prisma.transfer_outbox.findMany({
      where: { status: 'pending' as any, next_attempt_at: { lte: now } },
      include: { settlement_lines: { select: { stripe_account_id: true } } },
      orderBy: [{ next_attempt_at: 'asc' }],
      take: 20,
    });

    if (entries.length === 0) return;

    let dispatched = 0;
    for (const entry of entries) {
      // Atomic claim — skip if another instance already claimed it
      const claimed = await this.prisma.$executeRaw`
        UPDATE transfer_outbox
        SET    status = 'processing',
               attempt = attempt + 1,
               lease_expires_at = ${new Date(Date.now() + SchedulerService.TRANSFER_LEASE_MS)},
               updated_at = ${new Date()}
        WHERE  id = ${entry.id}
          AND  status = 'pending'
      `;
      if (claimed === 0) continue;

      try {
        const stripeAccount = (entry.settlement_lines as any)?.stripe_account_id ?? null;

        if (stripeAccount) {
          // Mirror the lease on the line so a concurrent refund takes the reversal_pending path.
          await this.prisma.$executeRaw`
            UPDATE settlement_lines SET status = 'processing', updated_at = ${new Date()}
            WHERE id = ${entry.settlement_line_id} AND status = 'pending'
          `;

          // Reconciliation strategy (handles crash-after-Stripe-before-DB scenarios):
          //
          // 1. stripe_transfer_id already persisted → retrieve directly (covers delayed
          //    retries beyond Stripe's 24h idempotency window).
          // 2. external_ref present but no stripe_transfer_id → search Stripe by
          //    transfer_group which encodes the external_ref; covers crash between
          //    Stripe API success and our first DB write.
          // 3. Neither present → create new transfer (first attempt).
          const existingTransferId = entry.stripe_transfer_id;
          if (existingTransferId) {
            const reconciled = await this.stripe.retrieveTransfer(existingTransferId);
            if (reconciled) {
              this.logger.log(`transfer_outbox ${entry.id}: reconciled existing Stripe transfer ${existingTransferId}`);
              await this.markTransferDispatched(entry.id, entry.settlement_line_id, existingTransferId);
              dispatched++;
              continue;
            }
          }

          // Ensure a stable external_ref exists before calling Stripe.
          // Generated on first attempt; preserved on every subsequent retry.
          let externalRef = (entry as any).external_ref as string | null;
          if (!externalRef) {
            externalRef = `to-${entry.id}-${Date.now()}`;
            await this.prisma.$executeRaw`
              UPDATE transfer_outbox SET external_ref = ${externalRef}, updated_at = ${new Date()} WHERE id = ${entry.id}
            `;
          }

          const transferGroup = `outbox:${externalRef}`;

          // If no stripe_transfer_id yet, try to find an existing transfer via
          // transfer_group (covers crash after Stripe accepted but before DB write).
          // Verifies exact external_ref, amount, currency and destination to avoid
          // blindly accepting any transfer in the group.
          if (!existingTransferId) {
            const found = await this.stripe.findTransferByGroup({
              transferGroup,
              externalRef,
              amountCents: Number(entry.amount_cents),
              currency: entry.currency,
              destination: stripeAccount,
            });
            if (found) {
              this.logger.log(`transfer_outbox ${entry.id}: found orphaned Stripe transfer ${found.transfer_id} via transfer_group`);
              await this.markTransferDispatched(entry.id, entry.settlement_line_id, found.transfer_id);
              dispatched++;
              continue;
            }
          }

          // The sale was refunded while this row waited for a retry. Sending the money now would pay
          // out a refunded sale. An earlier attempt may have reached Stripe, so an operator decides.
          const line = await this.prisma.settlement_lines.findUnique({
            where: { id: entry.settlement_line_id }, select: { status: true },
          });
          if (line?.status !== 'processing') {
            this.logger.error(`transfer_outbox ${entry.id}: not sent, settlement line is '${line?.status}'`);
            await this.prisma.$executeRaw`
              UPDATE transfer_outbox
              SET status = 'failed', lease_expires_at = NULL, next_attempt_at = NULL,
                  last_error = 'Not sent: the sale was refunded. Check Stripe for an earlier attempt.', updated_at = ${new Date()}
              WHERE id = ${entry.id}
            `;
            continue;
          }

          const result = await this.stripe.createTransfer({
            amount_cents: Number(entry.amount_cents),
            currency: entry.currency,
            destination: stripeAccount,
            transfer_group: transferGroup,
            idempotency_key: entry.stripe_idempotency_key,
            metadata: { outbox_id: String(entry.id), external_ref: externalRef },
          });

          // Persist the Stripe transfer ID immediately so crash recovery can reconcile
          await this.prisma.$executeRaw`
            UPDATE transfer_outbox
            SET stripe_transfer_id = ${result?.transfer_id ?? null}, updated_at = ${new Date()}
            WHERE id = ${entry.id}
          `;

          this.logger.log(`transfer_outbox ${entry.id}: EUR ${Number(entry.amount_cents) / 100} dispatched to ${stripeAccount} (${result?.transfer_id ?? 'no-id'})`);
          if (result?.transfer_id) {
            await this.markTransferDispatched(entry.id, entry.settlement_line_id, result.transfer_id);
            dispatched++;
          } else {
            // Stripe returned no transfer id: leave the row pending for retry rather than claim success.
            throw new Error('Stripe returned no transfer id');
          }
        } else {
          this.logger.warn(`transfer_outbox ${entry.id}: no stripe_account_id — nothing to transfer`);
          await this.prisma.$executeRaw`
            UPDATE transfer_outbox
            SET status = 'canceled', lease_expires_at = NULL, last_error = 'no stripe_account_id', updated_at = ${new Date()}
            WHERE id = ${entry.id}
          `;
        }
      } catch (err: any) {
        const attempt = Number(entry.attempt) + 1; // the claim has already stored this value
        const isFinal = attempt >= SchedulerService.TRANSFER_MAX_ATTEMPTS;
        const nextAt  = isFinal ? null : new Date(Date.now() + 2 ** attempt * 60 * 1000);
        await this.prisma.$executeRaw`
          UPDATE transfer_outbox
          SET status = ${isFinal ? 'failed' : 'pending'}, lease_expires_at = NULL,
              last_error = ${String(err?.message ?? err).slice(0, 500)},
              next_attempt_at = ${nextAt}, updated_at = ${new Date()}
          WHERE id = ${entry.id}
        `;
        await this.prisma.$executeRaw`
          UPDATE settlement_lines SET status = 'pending', updated_at = ${new Date()}
          WHERE id = ${entry.settlement_line_id} AND status = 'processing'
        `;
        this.logger.error(`transfer_outbox ${entry.id} attempt ${attempt}${isFinal ? ' (FINAL)' : ''} failed: ${err?.message}`);
      }
    }

    if (dispatched > 0) this.logger.log(`Dispatched ${dispatched} transfer outbox entry/entries`);
  }

  /**
   * Every minute: execute pending transfer_reversal_orders (port of Laravel DispatchStripeReversal).
   * Claim → Stripe reversal outside any transaction → one transaction marking the order, refund line
   * and settlement line 'reversed'. Failures back off 2^attempt minutes and go 'failed' after 5.
   * The reversal idempotency key is stable per order, so a crash after Stripe succeeds is safe to retry.
   * If Stripe reports insufficient connected-account balance the order ends 'failed' and needs an operator.
   */
  private static readonly REVERSAL_MAX_ATTEMPTS = 5;
  private static readonly REVERSAL_LEASE_MS = 5 * 60 * 1000;

  @Cron(CronExpression.EVERY_MINUTE, { name: 'dispatch-transfer-reversals' })
  async dispatchTransferReversals(): Promise<void> {
    if (!this.stripe.enabled) return;

    const now = new Date();
    const orders = await this.prisma.transfer_reversal_orders.findMany({
      where: { status: 'pending' as any, OR: [{ next_attempt_at: null }, { next_attempt_at: { lte: now } }] },
      include: { refund_lines: { select: { settlement_line_id: true } } },
      orderBy: { id: 'asc' },
      take: 20,
    });
    if (orders.length === 0) return;

    for (const order of orders) {
      const claimed = await this.prisma.$executeRaw`
        UPDATE transfer_reversal_orders
        SET status = 'processing', processing_started_at = ${new Date()}, updated_at = ${new Date()}
        WHERE id = ${order.id} AND status = 'pending'
      `;
      if (claimed === 0) continue;

      try {
        const result = await this.stripe.createTransferReversal({
          transfer_id: order.stripe_transfer_id,
          amount_cents: Number(order.amount_cents),
          idempotency_key: order.idempotency_key,
        });
        if (!result) throw new Error('Stripe returned no reversal');

        const done = new Date();
        const settlementLineId = (order.refund_lines as any).settlement_line_id;
        await this.prisma.$transaction([
          this.prisma.$executeRaw`
            UPDATE transfer_reversal_orders
            SET status = 'reversed', stripe_reversal_id = ${result.reversal_id}, reversed_at = ${done},
                processing_started_at = NULL, updated_at = ${done}
            WHERE id = ${order.id}
          `,
          this.prisma.$executeRaw`
            UPDATE refund_lines SET status = 'reversed', updated_at = ${done} WHERE id = ${order.refund_line_id}
          `,
          this.prisma.$executeRaw`
            UPDATE settlement_lines SET status = 'reversed', updated_at = ${done} WHERE id = ${settlementLineId}
          `,
        ]);
        this.logger.log(`transfer_reversal_order ${order.id}: reversed ${result.reversal_id}`);
      } catch (err: any) {
        const attempt = Number(order.attempt) + 1;
        const isFinal = attempt >= SchedulerService.REVERSAL_MAX_ATTEMPTS;
        const nextAt = isFinal ? null : new Date(Date.now() + 2 ** attempt * 60 * 1000);
        await this.prisma.$executeRaw`
          UPDATE transfer_reversal_orders
          SET status = ${isFinal ? 'failed' : 'pending'}, attempt = ${attempt},
              last_error = ${String(err?.message ?? err).slice(0, 500)},
              next_attempt_at = ${nextAt}, processing_started_at = NULL, updated_at = ${new Date()}
          WHERE id = ${order.id}
        `;
        this.logger.error(`transfer_reversal_order ${order.id} attempt ${attempt}${isFinal ? ' (FINAL)' : ''} failed: ${err?.message}`);
      }
    }
  }

  /**
   * Success state, mirroring Laravel DispatchStripeTransfer step 3a: outbox → dispatched and the
   * line records the transfer id (reversals need it). The line advances to 'transferred' only if
   * it is still in our 'processing' lease; a refund that already set it to 'reversal_pending' wins,
   * and then the reversal orders it could not create without a transfer id are created here.
   */
  private async markTransferDispatched(outboxId: bigint, lineId: bigint, transferId: string): Promise<void> {
    const now = new Date();
    await this.prisma.$transaction([
      this.prisma.$executeRaw`
        UPDATE transfer_outbox
        SET status = 'dispatched', stripe_transfer_id = ${transferId}, lease_expires_at = NULL,
            dispatched_at = ${now}, updated_at = ${now}
        WHERE id = ${outboxId}
      `,
      this.prisma.$executeRaw`
        UPDATE settlement_lines
        SET stripe_transfer_id = ${transferId},
            status = CASE WHEN status = 'processing' THEN 'transferred' ELSE status END,
            updated_at = ${now}
        WHERE id = ${lineId}
      `,
      this.prisma.$executeRaw`
        INSERT INTO transfer_reversal_orders
          (refund_line_id, stripe_transfer_id, amount_cents, currency, idempotency_key, status, attempt, created_at, updated_at)
        SELECT rl.id, ${transferId}, rl.amount_cents, rl.currency,
               CONCAT('rev_', r.stripe_refund_id, '_line_', sl.id), 'pending', 0, ${now}, ${now}
        FROM settlement_lines sl
        JOIN refund_lines rl ON rl.settlement_line_id = sl.id
        JOIN refunds r ON r.id = rl.refund_id AND r.refund_status = 'succeeded'
        LEFT JOIN transfer_reversal_orders o ON o.refund_line_id = rl.id
        WHERE sl.id = ${lineId} AND sl.status = 'reversal_pending' AND o.id IS NULL
      `,
    ]);
  }

  /**
   * Every 5 minutes: reset stale 'processing' claims whose lease has expired.
   * This recovers from worker crashes that left entries stuck in processing.
   */
  @Cron('*/5 * * * *', { name: 'recover-stale-claims' })
  async recoverStaleClaims(): Promise<void> {
    const now = new Date();

    const [domainRecovered, transferRecovered, reversalRecovered] = await Promise.all([
      this.prisma.$executeRaw`
        UPDATE domain_events
        SET    status = 'pending', lease_expires_at = NULL, updated_at = ${now}
        WHERE  status = 'processing'
          AND  lease_expires_at IS NOT NULL
          AND  lease_expires_at < ${now}
      `,
      this.prisma.$executeRaw`
        UPDATE transfer_outbox
        SET    status = 'pending', lease_expires_at = NULL, updated_at = ${now}
        WHERE  status = 'processing'
          AND  lease_expires_at IS NOT NULL
          AND  lease_expires_at < ${now}
      `,
      this.prisma.$executeRaw`
        UPDATE transfer_reversal_orders
        SET    status = 'pending', processing_started_at = NULL, updated_at = ${now}
        WHERE  status = 'processing'
          AND  processing_started_at IS NOT NULL
          AND  processing_started_at < ${new Date(now.getTime() - SchedulerService.REVERSAL_LEASE_MS)}
      `,
    ]);

    if (Number(domainRecovered) > 0)
      this.logger.warn(`Recovered ${Number(domainRecovered)} stale domain_event claim(s)`);
    if (Number(transferRecovered) > 0)
      this.logger.warn(`Recovered ${Number(transferRecovered)} stale transfer_outbox claim(s)`);
    if (Number(reversalRecovered) > 0)
      this.logger.warn(`Recovered ${Number(reversalRecovered)} stale transfer_reversal_order claim(s)`);
  }
}
