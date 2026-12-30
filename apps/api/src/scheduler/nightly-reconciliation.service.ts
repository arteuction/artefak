import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { oneAtATime } from '../common/one-at-a-time';
import { PrismaService } from '../prisma.service';
import { compareWithStripe } from '../settlement/compare-with-stripe';
import { StripeService } from '../stripe/stripe.service';
import { OperationalAlertsService } from './operational-alerts.service';

const DAY = 864e5;

/** Every night compares yesterday's sales and transfers with Stripe (port of Laravel reconciliation:nightly). */
@Injectable()
export class NightlyReconciliationService {
  private readonly logger = new Logger(NightlyReconciliationService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly stripe: StripeService,
    private readonly alerts: OperationalAlertsService,
  ) {}

  @Cron('0 2 * * *', { name: 'nightly-reconciliation', timeZone: 'UTC' })
  async night(): Promise<void> {
    const today = Math.floor(Date.now() / DAY) * DAY;
    // Every instance starts at 02:00. Yesterday, and the two days before it when Stripe or this server was away.
    await oneAtATime(this.prisma, 'nightly-reconciliation', 60 * 60, async () => {
      for (const back of [3, 2, 1]) await this.day(new Date(today - back * DAY));
    });
  }

  /** `day` is midnight UTC. */
  async day(day: Date): Promise<void> {
    if (!this.stripe.enabled) return this.logger.warn('Stripe is not configured: no nightly reconciliation');

    // This day may have been compared already, here or by Laravel. Runs that people start do not count.
    const label = day.toISOString().slice(0, 10);
    const done = await this.prisma.reconciliation_runs.count({
      where: { period_start: day, period_end: day, run_by: null, status: { in: ['matched', 'mismatched'] } },
    });
    if (done > 0) return;

    let totals: { received: bigint; transferred: bigint };
    try {
      totals = await this.stripe.balanceTotals(day, new Date(day.getTime() + DAY));
    } catch (err) {
      const now = new Date();
      await this.prisma.reconciliation_runs.create({
        data: { period_start: day, period_end: day, status: 'error', notes: 'Stripe did not answer.', completed_at: now, created_at: now, updated_at: now },
      });
      return this.alerts.alert('reconciliation_error', `${label} was not compared with Stripe: ${(err as Error).message}`, { period: label });
    }

    const run = await compareWithStripe(this.prisma, { start: day, end: day, ...totals, runBy: null });
    if (run.status === 'matched') return this.logger.log(`Reconciliation of ${label}: matched, ${run.internal_settlement_count} settlement(s)`);
    this.alerts.alert(
      'reconciliation_mismatch',
      `${label} differs from Stripe: received ${run.delta_received_cents} cents, transferred ${run.delta_transferred_cents} cents.`,
      { run_id: Number(run.id), period: label, delta_received_cents: Number(run.delta_received_cents), delta_transferred_cents: Number(run.delta_transferred_cents) },
    );
  }
}
