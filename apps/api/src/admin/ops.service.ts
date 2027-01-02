import { Injectable, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { PrismaService } from '../prisma.service';

@Injectable()
export class OpsService {
  constructor(private readonly prisma: PrismaService) {}

  async pendingDomainEvents(limit = 50) {
    const rows = await this.prisma.domain_events.findMany({
      where: { status: 'pending' as any },
      orderBy: [{ created_at: 'asc' }],
      select: { id: true, event_type: true, aggregate_type: true, aggregate_id: true, status: true, created_at: true, next_attempt_at: true },
      take: limit,
    });
    return { data: rows, meta: { count: rows.length } };
  }

  /** Transfers that gave up after their last attempt. */
  async failedOutbox(limit = 50) {
    const rows = await this.prisma.transfer_outbox.findMany({
      where: { status: 'failed' },
      orderBy: [{ updated_at: 'desc' }],
      take: limit,
    });
    return { data: rows, meta: { count: rows.length } };
  }

  /**
   * Gives a failed transfer one more attempt. As in Laravel, the idempotency key changes, because
   * Stripe would answer the old key with the stored failure. The cron first looks for a transfer
   * that an earlier attempt may have created, so this does not pay twice.
   */
  async retryTransfer(id: number) {
    const row = await this.prisma.transfer_outbox.findUnique({ where: { id: BigInt(id) } });
    if (!row) throw new NotFoundException(`Transfer outbox row #${id} not found.`);

    const now = new Date();
    const { count } = await this.prisma.transfer_outbox.updateMany({
      where: { id: row.id, status: 'failed' },
      data: {
        status: 'pending',
        stripe_idempotency_key: `${row.stripe_idempotency_key}_retry_${Math.floor(now.getTime() / 1000)}`,
        next_attempt_at: now, last_error: null, updated_at: now,
      },
    });
    if (count !== 1)
      throw new UnprocessableEntityException(`Row #${id} has status '${row.status}'; only 'failed' rows can be retried.`);
    return { message: `Row #${id} reset to pending for retry.` };
  }

  async openReserves(limit = 50) {
    const rows = await this.prisma.reserves.findMany({
      where: { status: 'not_reached' },
      orderBy: [{ created_at: 'asc' }],
      select: { id: true, auction_item_id: true, reserve_price_cents: true, highest_bid_cents: true, status: true, created_at: true },
      take: limit,
    });
    return { data: rows, meta: { count: rows.length } };
  }

  async summary() {
    const [pendingEvents, failedOutbox, openReserves] = await this.prisma.$transaction([
      this.prisma.domain_events.count({ where: { status: 'pending' as any } }),
      this.prisma.transfer_outbox.count({ where: { status: 'failed' } }),
      this.prisma.reserves.count({ where: { status: 'not_reached' } }),
    ]);
    return {
      data: {
        pending_domain_events: Number(pendingEvents),
        failed_outbox: Number(failedOutbox),
        open_reserves: Number(openReserves),
      },
    };
  }
}
