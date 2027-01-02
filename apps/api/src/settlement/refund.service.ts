import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma.service';
import { refundParts } from './refund-split';

/** The refund came before its sale was booked, or the payment does not belong to a sale at all. */
export class UnknownPayment extends Error {
  constructor(paymentIntentId: string) { super(`No settlement found for payment_intent ${paymentIntentId}.`); }
}

export interface ProcessRefundParams {
  stripeRefundId: string;
  paymentIntentId: string;
  amountCents: number;
  currency?: string;
  refundStatus?: 'pending' | 'succeeded' | 'failed' | 'canceled';
  chargeId?: string | null;
  reason?: string | null;
}

export interface ProcessRefundResult {
  refundId: bigint;
  reversalOrderIds: bigint[];
}

/**
 * Port of Laravel ProcessRefund. Idempotent on stripe_refund_id.
 *
 * Only 'succeeded' refunds change financial state; other statuses are stored for audit.
 * Cumulative partial refunds allocate the cumulative total across the frozen original
 * settlement lines and write only the delta, so 33.33 + 66.66 equals one 99.99 refund.
 * Ledger debits are per refund line, written here and never by the reversal worker.
 *
 * What a recipient got minus what was taken back must become their share minus the refunds of it:
 * - a payout that was never tried is made smaller, or canceled when nothing of it is left;
 * - a payout that reached the recipient gets a reversal order for the refunded part;
 * - a payout that is being sent, or was tried without a clear answer, waits as 'reversal_pending'.
 *   The transfer worker then finds out which of the two it is.
 * A refund line is 'reversed' as soon as nothing more has to be taken back for it.
 * THREE-LEDGER INVARIANT: only ledger_entries is written.
 */
@Injectable()
export class RefundService {
  private readonly logger = new Logger(RefundService.name);

  constructor(private readonly prisma: PrismaService) {}

  async process(p: ProcessRefundParams): Promise<ProcessRefundResult> {
    const currency = (p.currency ?? 'EUR').toUpperCase();
    const refundStatus = p.refundStatus ?? 'succeeded';
    const active = refundStatus === 'succeeded';
    const reversalOrderIds: bigint[] = [];

    const refundId = await this.prisma.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<{ id: bigint; currency: string; gross_cents: number }[]>`
        SELECT id, currency, gross_cents FROM settlements
        WHERE stripe_payment_intent_id = ${p.paymentIntentId}
        FOR UPDATE
      `;
      const settlement = locked[0];
      if (!settlement) throw new UnknownPayment(p.paymentIntentId);

      // Lock the lines before the first plain read. Otherwise a transfer that commits in between
      // leaves this transaction with a stale 'processing' line and no reversal order.
      await tx.$queryRaw`SELECT id FROM settlement_lines WHERE settlement_id = ${settlement.id} FOR UPDATE`;

      const gross = Number(settlement.gross_cents);
      if (currency !== String(settlement.currency).toUpperCase()) {
        throw new Error(`Currency mismatch: refund is ${currency}, settlement is ${settlement.currency}.`);
      }

      const existing = await tx.refunds.findUnique({
        where: { stripe_refund_id: p.stripeRefundId },
        select: { id: true, refund_status: true },
      });
      // A refund that failed or was canceled is over. When Stripe then says 'succeeded', that is an old event.
      if (existing && (!active || existing.refund_status !== 'pending')) {
        if (existing.refund_status === 'pending') await tx.refunds.update({ where: { id: existing.id }, data: { refund_status: refundStatus, updated_at: new Date() } });
        // The bank can send the money back weeks later. What was booked and reversed stays: a person must look.
        else if (existing.refund_status === 'succeeded' && !active) this.logger.error(`Refund ${p.stripeRefundId} is '${refundStatus}' at Stripe, but it was booked as succeeded. Correct it by hand.`);
        return existing.id;
      }

      const priorSucceeded = Number(
        (await tx.refunds.aggregate({
          _sum: { amount_cents: true },
          where: { settlement_id: settlement.id, refund_status: 'succeeded' as any },
        }))._sum.amount_cents ?? 0,
      );

      if (active && priorSucceeded + p.amountCents > gross) {
        throw new Error(
          `Cumulative refund ${priorSucceeded + p.amountCents} exceeds gross ${gross} for settlement ${settlement.id}.`,
        );
      }

      const now = new Date();
      const isPartial = p.amountCents < gross;
      // Stripe can report a refund as pending first, and as succeeded later.
      const refund = existing ? await tx.refunds.update({
        where: { id: existing.id },
        data: { refund_status: 'succeeded', reconciliation_status: 'pending', updated_at: now },
        select: { id: true },
      }) : await tx.refunds.create({
        data: {
          stripe_refund_id: p.stripeRefundId,
          stripe_charge_id: p.chargeId ?? null,
          settlement_id: settlement.id,
          amount_cents: p.amountCents,
          currency,
          is_partial: isPartial,
          refund_status: refundStatus as any,
          reconciliation_status: (active ? 'pending' : 'not_required') as any,
          reason: p.reason ?? null,
          created_at: now,
          updated_at: now,
        },
        select: { id: true },
      });

      if (!active) return refund.id;

      const lines = await tx.settlement_lines.findMany({
        where: { settlement_id: settlement.id },
        orderBy: { id: 'asc' },
        select: { id: true, amount_cents: true, recipient_type: true, status: true, stripe_transfer_id: true },
      });
      if (lines.length === 0) throw new Error(`Settlement ${settlement.id} has no lines to refund.`);

      const prevLines = await tx.refund_lines.findMany({
        where: { refund_id: { not: refund.id }, refunds: { settlement_id: settlement.id, refund_status: 'succeeded' as any } },
        select: { settlement_line_id: true, amount_cents: true },
      });
      const payouts = await tx.transfer_outbox.findMany({
        where: { settlement_line_id: { in: lines.map((l) => l.id) } },
        orderBy: { id: 'asc' },
        select: { id: true, settlement_line_id: true, status: true, attempt: true, external_ref: true },
      });
      const prevByLine = new Map<string, number>();
      for (const pl of prevLines) {
        const k = String(pl.settlement_line_id);
        prevByLine.set(k, (prevByLine.get(k) ?? 0) + Number(pl.amount_cents));
      }

      const before = lines.map((line) => prevByLine.get(String(line.id)) ?? 0);
      const parts  = refundParts(lines.map((line) => Number(line.amount_cents)), before, priorSucceeded, p.amountCents);

      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const delta = parts[i];
        if (delta <= 0) continue;

        const refundLine = await tx.refund_lines.create({
          data: {
            refund_id: refund.id,
            settlement_line_id: line.id,
            amount_cents: delta,
            currency,
            recipient_type: line.recipient_type as any,
            status: 'pending' as any,
            created_at: now,
            updated_at: now,
          },
          select: { id: true },
        });

        await tx.ledger_entries.create({
          data: {
            settlement_id: settlement.id,
            settlement_line_id: line.id,
            refund_line_id: refundLine.id,
            type: 'debit' as any,
            amount_cents: delta,
            currency,
            idempotency_key: `refund:${refundLine.id}:debit`,
            note: isPartial ? 'Partial refund' : 'Full refund',
            created_at: now,
            updated_at: now,
          },
        });

        const payout = payouts.filter((row) => row.settlement_line_id === line.id).at(-1);
        const unclear = line.status === 'pending' && payout !== undefined
          && ['pending', 'processing', 'failed'].includes(payout.status) && (payout.attempt > 0 || payout.external_ref !== null);

        if (line.stripe_transfer_id) {
          await tx.settlement_lines.update({ where: { id: line.id }, data: { status: 'reversal_pending' as any, updated_at: now } });
          const order = await tx.transfer_reversal_orders.create({
            data: {
              refund_line_id: refundLine.id,
              stripe_transfer_id: line.stripe_transfer_id,
              amount_cents: delta,
              currency,
              idempotency_key: `rev_${p.stripeRefundId}_line_${line.id}`,
              status: 'pending' as any,
              attempt: 0,
              created_at: now,
              updated_at: now,
            },
            select: { id: true },
          });
          reversalOrderIds.push(order.id);
        } else if (line.status === 'processing' || line.status === 'reversal_pending' || unclear) {
          await tx.settlement_lines.update({ where: { id: line.id }, data: { status: 'reversal_pending' as any, updated_at: now } });
          // The worker does not read a row that gave up. With a mark it can look for the transfer again.
          // Not at once, because the last attempt may still be on its way.
          if (payout?.status === 'failed' && payout.external_ref !== null) await tx.transfer_outbox.update({
            where: { id: payout.id },
            data: { status: 'pending', attempt: 0, next_attempt_at: new Date(now.getTime() + 5 * 60_000), updated_at: now },
          });
        } else {
          const left = Number(line.amount_cents) - before[i] - delta;
          await tx.refund_lines.update({ where: { id: refundLine.id }, data: { status: 'reversed', updated_at: now } });
          if (left === 0) await tx.settlement_lines.update({ where: { id: line.id }, data: { status: 'canceled' as any, updated_at: now } });
          await tx.transfer_outbox.updateMany({
            where: { settlement_line_id: line.id, status: 'pending' as any },
            data: left > 0 ? { amount_cents: left, updated_at: now }
              : { status: 'canceled' as any, last_error: 'Canceled: settlement refunded', updated_at: now },
          });
        }
      }

      await tx.settlements.update({
        where: { id: settlement.id },
        data: { status: (priorSucceeded + p.amountCents >= gross ? 'refunded' : 'partially_refunded') as any, updated_at: now },
      });

      // All the money is back, so the book is not theirs any more. Access from another purchase or a gift stays.
      if (priorSucceeded + p.amountCents >= gross) {
        const access = await tx.book_entitlements.findFirst({
          where: { book_purchases: { stripe_payment_intent_id: p.paymentIntentId }, source: 'paid', revoked_at: null },
          select: { id: true, book_id: true, user_id: true, book_purchase_id: true },
        });
        if (access) {
          // Somebody who paid twice gets one payment back and keeps the book.
          const others = await tx.book_purchases.findMany({
            where: { buyer_id: access.user_id, book_id: access.book_id, status: 'paid', id: { not: access.book_purchase_id! }, stripe_payment_intent_id: { not: null } },
            orderBy: { id: 'asc' }, select: { id: true, stripe_payment_intent_id: true },
          });
          const refunded = new Set((await tx.settlements.findMany({
            where: { stripe_payment_intent_id: { in: others.map((one) => one.stripe_payment_intent_id!) }, status: 'refunded' }, select: { stripe_payment_intent_id: true },
          })).map((one) => one.stripe_payment_intent_id));
          const kept = others.find((one) => !refunded.has(one.stripe_payment_intent_id!));
          await tx.book_entitlements.update({ where: { id: access.id }, data: kept ? { book_purchase_id: kept.id } : { revoked_at: now } });
        }
      }

      return refund.id;
    });

    if (reversalOrderIds.length > 0) {
      this.logger.log(`refund ${p.stripeRefundId}: ${reversalOrderIds.length} transfer reversal order(s) queued`);
    }
    return { refundId, reversalOrderIds };
  }
}
