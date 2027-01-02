import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import type { Prisma } from '@prisma/client';
import { appendDomainEvent } from '../settlement/append-domain-event';
import { isDisputed } from '../settlement/payment-disputes';
import { PrismaService } from '../prisma.service';
import { keyAfter } from '../stripe/idempotency-key';
import { StripeService } from '../stripe/stripe.service';
import { CloseAuctionItemService, PAYMENT_WINDOW_MS } from '../auction/close-auction-item.service';
import { CONFIRMATION_MINUTES } from '../auction/bid-payment.service';
import { moneyText } from '../common/money-text';
import { appUrl } from '../common/public-urls';
import { OperationalAlertsService } from './operational-alerts.service';

/**
 * Scheduled work of the auctions and of the transfers. The rest of the Laravel schedule is in
 * domain-events, operational-alerts and nightly-reconciliation.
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
    private readonly alerts: OperationalAlertsService,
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
   * Every 15 minutes: release reserved money that belongs to no bid. That happens when the bidder
   * confirms the payment with the bank and then closes the page, or when a release has failed.
   * Such a payment is too old to become a bid any more: BidPaymentService refuses it.
   */
  @Cron('7-59/15 * * * *', { name: 'release-abandoned-payments', waitForCompletion: true })
  async releaseAbandonedPayments(): Promise<void> {
    // Without APP_URL two environments would call themselves the same, and release each other's payments.
    if (!this.stripe.enabled || !process.env.APP_URL) return;

    const ids = await this.stripe.reservedPayments(appUrl(), new Date(Date.now() - 2 * CONFIRMATION_MINUTES * 60_000));
    const bids = await this.prisma.bid.findMany({ where: { stripe_payment_intent_id: { in: ids } }, select: { stripe_payment_intent_id: true } });
    const used = new Set(bids.map((bid) => bid.stripe_payment_intent_id));
    for (const id of ids) {
      if (used.has(id)) continue;
      try {
        await this.stripe.cancelPaymentIntent(id);
        this.logger.log(`Released ${id}: it belongs to no bid`);
      } catch (err: any) {
        this.logger.error(`Could not release ${id}: ${err?.message}`);
      }
    }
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
        // Throws when the money was taken already, or when Stripe does not answer. Then the bid stays as
        // it is: marked as expired, its winner would be asked to pay a second time.
        if (bid.stripe_payment_intent_id && this.stripe.enabled) await this.stripe.cancelPaymentIntent(bid.stripe_payment_intent_id);

        if (!(await this.markExpired(bid))) continue;

        if (bid.status === 'won') {
          this.alerts.alert(
            'winner_authorization_expired',
            `The card reservation of winning bid ${bid.id} (item ${bid.auction_item_id}) expired. The winner has to authorize the payment again.`,
            { bid_id: Number(bid.id), auction_item_id: Number(bid.auction_item_id), user_id: Number(bid.user_id), amount_cents: Number(bid.amount_cents) },
          );
        }

        processed++;
      } catch (err: any) {
        this.logger.error(`Failed to expire bid ${bid.id}: ${err?.message}`);
      }
    }

    if (processed > 0) this.logger.log(`Expired ${processed} bid authorization(s)`);
  }

  /** A winner who has not paid yet gets an e-mail, and the same time as after the auction to confirm the card again. */
  private markExpired(bid: { id: bigint; status: string; auction_item_id: bigint; stripe_payment_intent_id: string | null }): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      const now = new Date();
      if (bid.status === 'won') await tx.$queryRaw`SELECT id FROM auction_items WHERE id = ${bid.auction_item_id} FOR UPDATE`; // first, as everywhere
      const { count } = await tx.bid.updateMany({
        where: { id: bid.id, payment_status: 'authorized', stripe_payment_intent_id: bid.stripe_payment_intent_id },
        data:  { payment_status: 'authorization_expired', updated_at: now },
      });
      if (count === 0) return false;
      const waits = bid.status === 'won' ? await tx.auctionItem.updateMany({
        where: { id: bid.auction_item_id, winning_bid_id: bid.id, fulfillment_status: 'awaiting_payment' },
        data:  { payment_deadline: new Date(now.getTime() + PAYMENT_WINDOW_MS), updated_at: now },
      }) : { count: 0 };
      if (waits.count > 0) await appendDomainEvent(tx, {
        aggregateType: 'AuctionItem', aggregateId: bid.auction_item_id, eventType: 'bid.authorization_expired',
        payload: { bid_id: Number(bid.id) }, idempotencyKey: `bid.authorization_expired:${bid.id}:${bid.stripe_payment_intent_id ?? 'none'}`,
      });
      return true;
    });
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
   * so the two stacks can never pay one row twice. It changes only after Stripe has refused, because
   * Stripe repeats a refusal for the same key. Stripe keeps keys for at least 24 hours, so before
   * every retry we first look for the original transfer.
   */
  private static readonly TRANSFER_LEASE_MS = 10 * 60 * 1000; // 10 min
  private static readonly TRANSFER_MAX_ATTEMPTS = 5;

  private static readonly DISPUTE_WAIT_MS = 60 * 60_000;

  @Cron(CronExpression.EVERY_MINUTE, { name: 'dispatch-transfer-outbox', waitForCompletion: true })
  async dispatchTransferOutbox(): Promise<void> {
    if (!this.stripe.enabled) return;

    const now = new Date();
    const due = await this.prisma.transfer_outbox.findMany({
      where: { status: 'pending' as any, next_attempt_at: { lte: now } },
      select: { id: true, settlement_line_id: true },
      orderBy: [{ next_attempt_at: 'asc' }, { id: 'asc' }],
      take: 20,
    });

    if (due.length === 0) return;

    let dispatched = 0;
    for (const { id, settlement_line_id } of due) {
      let entry: Awaited<ReturnType<SchedulerService['claimTransfer']>>;
      try {
        entry = await this.claimTransfer(id, settlement_line_id);
      } catch (err: any) {
        this.logger.error(`transfer_outbox ${id} could not be claimed: ${err?.message}`);
        continue;
      }
      if (!entry) continue;

      try {
        const stripeAccount = entry.settlement_lines.stripe_account_id;

        if (stripeAccount) {
          // Reconciliation strategy (handles crash-after-Stripe-before-DB scenarios):
          //
          // 1. stripe_transfer_id already persisted → retrieve directly (covers delayed
          //    retries beyond Stripe's 24h idempotency window).
          // 2. Otherwise → search Stripe by transfer_group which encodes the external_ref
          //    of the claim; covers a crash between Stripe API success and our first DB write.
          // 3. Tried before, but without external_ref → nobody can find that transfer: an operator decides.
          // 4. Nothing found → create new transfer.
          const existingTransferId = entry.stripe_transfer_id;
          if (existingTransferId) {
            // Throws when Stripe does not know the transfer or does not answer: never pay again then.
            await this.stripe.retrieveTransfer(existingTransferId);
            this.logger.log(`transfer_outbox ${entry.id}: reconciled existing Stripe transfer ${existingTransferId}`);
            await this.markTransferDispatched(entry.id, entry.settlement_line_id, existingTransferId);
            dispatched++;
            continue;
          }

          const externalRef = entry.external_ref;
          if (!externalRef) {
            await this.giveUp(entry, 'Tried before without a mark. Check Stripe for that transfer, then retry with no_transfer_at_stripe.');
            continue;
          }

          const transferGroup = `outbox:${externalRef}`;

          // Try to find an existing transfer via
          // transfer_group (covers crash after Stripe accepted but before DB write).
          // Verifies exact external_ref, amount, currency and destination to avoid
          // blindly accepting any transfer in the group.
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

          // The sale was refunded while this row waited for a retry, and Stripe has no transfer for it.
          const line = await this.prisma.settlement_lines.findUnique({
            where: { id: entry.settlement_line_id }, select: { status: true },
          });
          if (line?.status !== 'processing') {
            await this.settleUnsentRefund(entry);
            continue;
          }
          if (await this.lineDisputed(this.prisma, entry.settlement_line_id)) {
            await this.postpone(entry);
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

          this.logger.log(`transfer_outbox ${entry.id}: ${moneyText(entry.amount_cents, entry.currency)} dispatched to ${stripeAccount} (${result?.transfer_id ?? 'no-id'})`);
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
        await this.transferFailed(entry, err);
      }
    }

    if (dispatched > 0) this.logger.log(`Dispatched ${dispatched} transfer outbox entry/entries`);
  }

  /**
   * Every minute: execute pending transfer_reversal_orders (port of Laravel DispatchStripeReversal).
   * Claim → Stripe reversal outside any transaction → one transaction marking the order, refund line
   * and settlement line 'reversed'. Failures back off 2^attempt minutes and go 'failed' after 5.
   * Before each attempt we look for a reversal that an earlier one made, so a lost answer or a crash
   * after Stripe succeeds does not take the money twice. If the connected account has no balance
   * the order ends 'failed'. An operator starts it again (OpsService.retryReversal).
   */
  private static readonly REVERSAL_MAX_ATTEMPTS = 5;
  private static readonly REVERSAL_LEASE_MS = 5 * 60 * 1000;

  @Cron(CronExpression.EVERY_MINUTE, { name: 'dispatch-transfer-reversals', waitForCompletion: true })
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
        const result = await this.findReversal(order) ?? await this.stripe.createTransferReversal({
          transfer_id: order.stripe_transfer_id,
          amount_cents: Number(order.amount_cents),
          idempotency_key: order.idempotency_key,
          order_id: String(order.id),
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
              idempotency_key = ${keyAfter(order.idempotency_key, err)},
              last_error = ${String(err?.message ?? err).slice(0, 500)},
              next_attempt_at = ${nextAt}, processing_started_at = NULL, updated_at = ${new Date()}
          WHERE id = ${order.id}
        `;
        this.logger.error(`transfer_reversal_order ${order.id} attempt ${attempt}${isFinal ? ' (FINAL)' : ''} failed: ${err?.message}`);
      }
    }
  }

  /**
   * The reversal that this order has made already. One without our mark was made by Laravel or by a person. One with the
   * mark of an order that is not here was made before a restore from a backup, when this refund had another order. Both
   * count when the amount is right and no other order has it.
   */
  private async findReversal(order: { id: bigint; stripe_transfer_id: string; amount_cents: number }): Promise<{ reversal_id: string } | null> {
    const made = await this.stripe.listReversals(order.stripe_transfer_id);
    const own = made.find((reversal) => reversal.order_id === String(order.id));
    if (own) return own;
    const same = made.filter((reversal) => reversal.amount_cents === Number(order.amount_cents));
    if (same.length === 0) return null;
    const marks = same.flatMap(({ order_id: mark }) => (/^\d{1,18}$/.test(mark ?? '') ? [BigInt(mark!)] : []));
    const taken = await this.prisma.transfer_reversal_orders.findMany({
      where: { OR: [{ stripe_reversal_id: { in: same.map((reversal) => reversal.reversal_id) } }, { id: { in: marks } }] }, select: { id: true, stripe_reversal_id: true },
    });
    return same.find((reversal) => !taken.some((other) => other.stripe_reversal_id === reversal.reversal_id || String(other.id) === reversal.order_id)) ?? null;
  }

  /**
   * Takes a row for one attempt, or answers null when another run has it or has just tried it.
   * One transaction, line first as in RefundService: a refund sees either both rows free or both taken.
   * The first attempt stores external_ref, the mark by which its transfer can be found at Stripe.
   */
  private claimTransfer(id: bigint, lineId: bigint) {
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM settlement_lines WHERE id = ${lineId} FOR UPDATE`;
      const now = new Date();
      // The bank may take the money back. Ask again in an hour; this is no attempt. A row that was tried before
      // goes on: its transfer may have reached Stripe, and then it has to be recorded.
      if (await this.lineDisputed(tx, lineId)) {
        const { count } = await tx.transfer_outbox.updateMany({
          where: { id, status: 'pending', attempt: 0, external_ref: null, stripe_transfer_id: null },
          data: { next_attempt_at: new Date(now.getTime() + SchedulerService.DISPUTE_WAIT_MS), updated_at: now },
        });
        if (count > 0) return null;
      }
      const claimed = await tx.$executeRaw`
        UPDATE transfer_outbox
        SET    external_ref = CASE WHEN attempt = 0 AND external_ref IS NULL THEN ${`to-${id}-${now.getTime()}`} ELSE external_ref END,
               status = 'processing',
               attempt = attempt + 1,
               lease_expires_at = ${new Date(now.getTime() + SchedulerService.TRANSFER_LEASE_MS)},
               updated_at = ${now}
        WHERE  id = ${id}
          AND  status = 'pending'
          AND  next_attempt_at <= ${now}
      `;
      if (claimed === 0) return null;
      // Mirror the lease on the line so a concurrent refund takes the reversal_pending path.
      await tx.$executeRaw`
        UPDATE settlement_lines SET status = 'processing', updated_at = ${now}
        WHERE id = ${lineId} AND status = 'pending' AND stripe_account_id IS NOT NULL
      `;
      return tx.transfer_outbox.findUniqueOrThrow({
        where: { id }, include: { settlement_lines: { select: { stripe_account_id: true, status: true } } },
      });
    }, { isolationLevel: 'ReadCommitted' });
  }

  private async lineDisputed(db: Prisma.TransactionClient, lineId: bigint): Promise<boolean> {
    const { settlements } = await db.settlement_lines.findUniqueOrThrow({ where: { id: lineId }, select: { settlements: { select: { stripe_payment_intent_id: true } } } });
    return isDisputed(db, settlements.stripe_payment_intent_id);
  }

  /** Nothing was sent, because the payment is disputed. The row keeps its mark and waits, and the attempt does not count. */
  private async postpone(entry: { id: bigint; settlement_line_id: bigint }): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM settlement_lines WHERE id = ${entry.settlement_line_id} FOR UPDATE`;
      const now = new Date();
      await tx.$executeRaw`
        UPDATE transfer_outbox
        SET status = 'pending', attempt = attempt - 1, lease_expires_at = NULL, next_attempt_at = ${new Date(now.getTime() + SchedulerService.DISPUTE_WAIT_MS)}, updated_at = ${now}
        WHERE id = ${entry.id} AND status = 'processing'
      `;
      await tx.$executeRaw`
        UPDATE settlement_lines SET status = 'pending', updated_at = ${now} WHERE id = ${entry.settlement_line_id} AND status = 'processing'
      `;
    }, { isolationLevel: 'ReadCommitted' });
  }

  /** One attempt failed: the row waits for the next one, or gives up. The line is locked first, as in RefundService. */
  private async transferFailed(
    entry: { id: bigint; settlement_line_id: bigint; attempt: number; stripe_idempotency_key: string; settlement_lines: { status: string } }, err: any,
  ): Promise<void> {
    const attempt = Number(entry.attempt); // counted by the claim
    const isFinal = await this.prisma.$transaction(async (tx) => {
      const [line] = await tx.$queryRaw<{ status: string }[]>`SELECT status FROM settlement_lines WHERE id = ${entry.settlement_line_id} FOR UPDATE`;
      const last = attempt >= SchedulerService.TRANSFER_MAX_ATTEMPTS;
      // A refund came during this attempt and left it to us to find out whether anything was sent. We look again,
      // but not at once, because the transfer may still be on its way.
      const refunded = last && entry.settlement_lines.status === 'processing' && line.status === 'reversal_pending';
      const nextAt = refunded ? new Date(Date.now() + 5 * 60_000) : last ? null : new Date(Date.now() + 2 ** attempt * 60 * 1000);
      await tx.$executeRaw`
        UPDATE transfer_outbox
        SET status = ${last && !refunded ? 'failed' : 'pending'}, lease_expires_at = NULL, attempt = ${refunded ? 0 : attempt},
            stripe_idempotency_key = ${keyAfter(entry.stripe_idempotency_key, err)},
            last_error = ${String(err?.message ?? err).slice(0, 500)},
            next_attempt_at = ${nextAt}, updated_at = ${new Date()}
        WHERE id = ${entry.id}
      `;
      await tx.$executeRaw`
        UPDATE settlement_lines SET status = 'pending', updated_at = ${new Date()}
        WHERE id = ${entry.settlement_line_id} AND status = 'processing'
      `;
      return last && !refunded;
    }, { isolationLevel: 'ReadCommitted' });
    this.logger.error(`transfer_outbox ${entry.id} attempt ${attempt}${isFinal ? ' (FINAL)' : ''} failed: ${err?.message}`);
  }

  /** Stops the retries. The row stays 'failed', which operators are told about, until one of them acts. */
  private async giveUp(entry: { id: bigint; settlement_line_id: bigint }, reason: string): Promise<void> {
    this.logger.error(`transfer_outbox ${entry.id}: not sent. ${reason}`);
    const now = new Date();
    await this.prisma.$transaction([
      this.prisma.$executeRaw`
        UPDATE settlement_lines SET status = 'pending', updated_at = ${now} WHERE id = ${entry.settlement_line_id} AND status = 'processing'
      `,
      this.prisma.$executeRaw`
        UPDATE transfer_outbox
        SET status = 'failed', lease_expires_at = NULL, next_attempt_at = NULL, last_error = ${reason}, updated_at = ${now}
        WHERE id = ${entry.id}
      `,
    ]);
  }

  /**
   * The sale was refunded, fully or partly, and the attempts before it have sent nothing. Nothing has to
   * be taken back then: what is left of the payout is sent with a new key, because Stripe refuses
   * an old key with another amount.
   */
  private async settleUnsentRefund(entry: { id: bigint; settlement_line_id: bigint; stripe_idempotency_key: string }): Promise<void> {
    const outcome = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM settlement_lines WHERE id = ${entry.settlement_line_id} FOR UPDATE`;
      const line = await tx.settlement_lines.findUniqueOrThrow({ where: { id: entry.settlement_line_id }, select: { status: true, amount_cents: true } });
      if (line.status !== 'reversal_pending' && line.status !== 'canceled') return null;

      const { _sum } = await tx.refund_lines.aggregate({
        _sum: { amount_cents: true }, where: { settlement_line_id: entry.settlement_line_id, refunds: { refund_status: 'succeeded' } },
      });
      const refunded = _sum.amount_cents ?? 0;
      const left = line.status === 'canceled' ? 0 : line.amount_cents - refunded;
      const now = new Date();
      await tx.refund_lines.updateMany({ where: { settlement_line_id: entry.settlement_line_id, status: 'pending' }, data: { status: 'reversed', updated_at: now } });
      await tx.settlement_lines.update({ where: { id: entry.settlement_line_id }, data: { status: left > 0 ? 'pending' : 'canceled', updated_at: now } });
      await tx.transfer_outbox.update({ where: { id: entry.id }, data: left > 0
        ? { status: 'pending', amount_cents: left, stripe_idempotency_key: `${entry.stripe_idempotency_key}_net_${refunded}`,
            attempt: 0, next_attempt_at: now, lease_expires_at: null, last_error: null, updated_at: now }
        : { status: 'canceled', next_attempt_at: null, lease_expires_at: null, last_error: 'Canceled: settlement refunded', updated_at: now } });
      return left > 0 ? `${left} cents are left to send` : 'canceled';
    }, { isolationLevel: 'ReadCommitted' });
    if (outcome === null) await this.giveUp(entry, 'The settlement line is in an unexpected state.');
    else this.logger.log(`transfer_outbox ${entry.id}: refunded before anything was sent, ${outcome}`);
  }

  /**
   * Success state, mirroring Laravel DispatchStripeTransfer step 3a: outbox → dispatched and the
   * line records the transfer id (reversals need it). The line advances to 'transferred' only if
   * it is still in our 'processing' lease; a refund that already set it to 'reversal_pending' wins,
   * and then the reversal orders it could not create without a transfer id are created here. A refund
   * line that is 'reversed' already was taken off the payout before it was sent.
   */
  private async markTransferDispatched(outboxId: bigint, lineId: bigint, transferId: string): Promise<void> {
    const now = new Date();
    await this.prisma.$transaction([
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
        WHERE sl.id = ${lineId} AND sl.status = 'reversal_pending' AND rl.status = 'pending' AND o.id IS NULL
      `,
      this.prisma.$executeRaw`
        UPDATE transfer_outbox
        SET status = 'dispatched', stripe_transfer_id = ${transferId}, lease_expires_at = NULL,
            dispatched_at = ${now}, updated_at = ${now}
        WHERE id = ${outboxId}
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

    const [transferRecovered, reversalRecovered] = await Promise.all([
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

    if (Number(transferRecovered) > 0)
      this.logger.warn(`Recovered ${Number(transferRecovered)} stale transfer_outbox claim(s)`);
    if (Number(reversalRecovered) > 0)
      this.logger.warn(`Recovered ${Number(reversalRecovered)} stale transfer_reversal_order claim(s)`);
  }
}
