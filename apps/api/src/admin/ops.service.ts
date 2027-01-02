import { Injectable, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { moneyText } from '../common/money-text';
import { paged, type PageQuery } from '../common/paged';
import { PrismaService } from '../prisma.service';
import { openProblems } from '../scheduler/operational-alerts.service';
import { nextKey } from '../stripe/idempotency-key';

@Injectable()
export class OpsService {
  constructor(private readonly prisma: PrismaService) {}

  async alerts() {
    return { data: (await openProblems(this.prisma)).filter(({ count }) => count > 0) };
  }

  pendingDomainEvents(query: PageQuery = {}) {
    return paged(this.prisma.domain_events, {
      where: { status: 'pending' }, orderBy: { id: 'asc' },
      select: { id: true, event_type: true, aggregate_type: true, aggregate_id: true, status: true, created_at: true, next_attempt_at: true },
    }, { per_page: 50, ...query });
  }

  /** Transfers that gave up after their last attempt. */
  failedOutbox(query: PageQuery = {}) {
    return paged(this.prisma.transfer_outbox, { where: { status: 'failed' }, orderBy: [{ updated_at: 'desc' }, { id: 'desc' }] }, { per_page: 50, ...query });
  }

  /**
   * Gives a failed transfer one more attempt. As in Laravel, the idempotency key changes, because
   * Stripe would answer the old key with the stored failure. The cron first looks for a transfer
   * that an earlier attempt may have created, so this does not pay twice.
   *
   * It finds that transfer by external_ref. A row that was tried without one needs a person
   * who has looked in Stripe and says that there is no transfer.
   */
  async retryTransfer(id: number, noTransferAtStripe = false) {
    const row = await this.prisma.transfer_outbox.findUnique({ where: { id: BigInt(id) } });
    if (!row) throw new NotFoundException(`Transfer outbox row #${id} not found.`);

    const now = new Date();
    const unmarked = row.external_ref === null && row.stripe_transfer_id === null && row.attempt > 0;
    if (row.status === 'failed' && unmarked && !noTransferAtStripe)
      throw new UnprocessableEntityException(
        `Row #${id} was tried before without a mark. Look in Stripe for a transfer of ${moneyText(row.amount_cents, row.currency)} to ${row.stripe_account_id}. If there is none, send no_transfer_at_stripe: true.`,
      );
    const { count } = await this.prisma.transfer_outbox.updateMany({
      where: { id: row.id, status: 'failed' },
      data: {
        status: 'pending',
        ...(unmarked && { external_ref: `to-${id}-${now.getTime()}` }),
        stripe_idempotency_key: nextKey(row.stripe_idempotency_key),
        next_attempt_at: now, last_error: null, updated_at: now,
      },
    });
    if (count !== 1)
      throw new UnprocessableEntityException(`Row #${id} has status '${row.status}'; only 'failed' rows can be retried.`);
    return { message: `Row #${id} reset to pending for retry.` };
  }

  failedReversals(query: PageQuery = {}) {
    return paged(this.prisma.transfer_reversal_orders, { where: { status: 'failed' }, orderBy: [{ updated_at: 'desc' }, { id: 'desc' }] }, { per_page: 50, ...query });
  }

  /**
   * Gives a reversal that gave up all its attempts again, for example when the recipient has a balance again.
   * The cron first looks for a reversal that was made already, also by hand in Stripe.
   */
  async retryReversal(id: number) {
    const order = await this.prisma.transfer_reversal_orders.findUnique({ where: { id: BigInt(id) }, select: { id: true, status: true, idempotency_key: true } });
    if (!order) throw new NotFoundException(`Transfer reversal #${id} not found.`);
    const now = new Date();
    const { count } = await this.prisma.transfer_reversal_orders.updateMany({
      where: { id: order.id, status: 'failed' },
      data: { status: 'pending', attempt: 0, idempotency_key: nextKey(order.idempotency_key), next_attempt_at: now, last_error: null, updated_at: now },
    });
    if (count !== 1) throw new UnprocessableEntityException(`Reversal #${id} has status '${order.status}'; only 'failed' ones can be tried again.`);
    return { message: `Reversal #${id} will be tried again.` };
  }

  /** Gives an event that gave up all its attempts again. An e-mail that was sent is not sent twice. */
  async retryDomainEvent(id: number) {
    const { count } = await this.prisma.domain_events.updateMany({
      where: { id: BigInt(id), status: 'failed' },
      data: { status: 'pending', attempt: 0, next_attempt_at: null, last_error: null, updated_at: new Date() },
    });
    if (count === 1) return { message: `Event #${id} will be tried again.` };
    const event = await this.prisma.domain_events.findUnique({ where: { id: BigInt(id) }, select: { status: true } });
    if (!event) throw new NotFoundException(`Domain event #${id} not found.`);
    throw new UnprocessableEntityException(`Event #${id} has status '${event.status}'; only 'failed' events can be tried again.`);
  }

  /** Lots that ended below their reserve and wait for a decision, the oldest first. */
  async openReserves(query: PageQuery = {}) {
    const { data, meta } = await paged(this.prisma.reserves, {
      where: { status: 'not_reached' }, orderBy: { id: 'asc' },
      select: {
        id: true, auction_item_id: true, reserve_price_cents: true, highest_bid_cents: true, status: true, created_at: true,
        auction_items: { select: { id: true, auction_id: true, art_lot_id: true, lot_number: true, status: true } },
      },
    }, { per_page: 50, ...query });
    return { data: data.map(({ auction_items: auction_item, ...reserve }) => ({ ...reserve, auction_item })), meta };
  }

  async summary() {
    const [pendingEvents, failedOutbox, openReserves, activeConsignments, incompleteDonors] = await this.prisma.$transaction([
      this.prisma.domain_events.count({ where: { status: 'pending' as any } }),
      this.prisma.transfer_outbox.count({ where: { status: 'failed' } }),
      this.prisma.reserves.count({ where: { status: 'not_reached' } }),
      this.prisma.consignments.count({ where: { status: 'active' } }),
      this.prisma.donor_fiscal_years.findMany({
        where: { fiscal_year: new Date().getUTCFullYear(), documentation_status: 'incomplete' }, distinct: ['donor_id'], select: { donor_id: true },
      }),
    ]);
    return {
      data: {
        pending_domain_events: Number(pendingEvents),
        failed_outbox: Number(failedOutbox),
        open_reserves: Number(openReserves),
        active_consignments: activeConsignments,
        fy_incomplete_donors: incompleteDonors.length,
      },
    };
  }

  activeConsignments(query: PageQuery) {
    return paged(this.prisma.consignments, {
      where: { status: 'active' }, orderBy: [{ ends_at: 'asc' }, { id: 'asc' }],
      include: { artworks: { select: { id: true, title: true, slug: true } }, galleries: { select: { id: true, name: true } } },
    }, query);
  }

  fiscalYear(year: string | undefined, query: PageQuery) {
    return paged(this.prisma.donor_fiscal_years, { where: { fiscal_year: fiscalYear(year) }, orderBy: [{ donor_id: 'asc' }, { id: 'asc' }] }, query);
  }

  /** (Laravel reads a column donated_at that does not exist, so its report always fails.)
   *  Donations and deductible amounts of a year, for the tax report under art. 31 ZKPO. Reads only the donations ledger. */
  async zkpoReport(yearParam?: string) {
    const year = fiscalYear(yearParam);
    const where = { fiscal_year: year };
    const [totals, donors, byBasis, byStatus, perProject] = await Promise.all([
      this.prisma.donor_fiscal_years.aggregate({
        where, _sum: { aggregate_donated_cents: true, aggregate_max_deductible_cents: true, donation_count: true },
      }),
      this.prisma.donor_fiscal_years.findMany({ where, distinct: ['donor_id'], select: { donor_id: true } }),
      this.prisma.donor_fiscal_years.groupBy({ by: ['eligibility_basis'], where, _count: true, _sum: { aggregate_donated_cents: true } }),
      this.prisma.donor_fiscal_years.groupBy({ by: ['documentation_status'], where, _count: true }),
      this.prisma.$queryRaw<Array<{ id: bigint; title: string; slug: string; total_donated_cents: bigint; donation_count: bigint }>>`
        SELECT p.id, p.title, p.slug, CAST(SUM(d.donated_cents) AS SIGNED) AS total_donated_cents, COUNT(*) AS donation_count
        FROM donations d JOIN impact_projects p ON p.id = d.impact_project_id
        WHERE d.status = 'confirmed' AND d.type = 'donation' AND YEAR(d.created_at) = ${year}
        GROUP BY p.id, p.title, p.slug ORDER BY total_donated_cents DESC, p.id`,
    ]);
    return {
      fiscal_year: year,
      total_donated_cents: totals._sum.aggregate_donated_cents ?? 0n,
      total_deductible_cents: totals._sum.aggregate_max_deductible_cents ?? 0n,
      total_donations: totals._sum.donation_count ?? 0,
      total_donors: donors.length,
      documentation_status: Object.fromEntries(byStatus.map((s) => [s.documentation_status, s._count])),
      eligibility_basis: byBasis.map((b) => ({ eligibility_basis: b.eligibility_basis, cnt: b._count, donated_cents: b._sum.aggregate_donated_cents ?? 0n })),
      per_project: perProject,
    };
  }

  /** How many domain events each consumer has not seen, and how old the oldest of them is. */
  async consumerLag() {
    const data = await this.prisma.$queryRaw<Array<Record<string, unknown>>>`
      SELECT c.consumer, c.processed, c.last_processed_at,
             (SELECT COUNT(*) FROM domain_events e WHERE NOT EXISTS
                (SELECT 1 FROM consumer_inbox i WHERE i.consumer = c.consumer AND i.domain_event_id = e.id)) AS lag_events,
             (SELECT TIMESTAMPDIFF(SECOND, MIN(e.created_at), UTC_TIMESTAMP()) FROM domain_events e WHERE NOT EXISTS
                (SELECT 1 FROM consumer_inbox i WHERE i.consumer = c.consumer AND i.domain_event_id = e.id)) AS lag_seconds
      FROM (SELECT consumer, COUNT(*) AS processed, MAX(processed_at) AS last_processed_at FROM consumer_inbox GROUP BY consumer) c
      ORDER BY c.consumer`;
    return { data };
  }
}

function fiscalYear(year?: string): number {
  if (year === undefined) return new Date().getUTCFullYear();
  if (!/^(19|20)\d{2}$/.test(year)) throw new UnprocessableEntityException('year must have four digits.');
  return Number(year);
}
