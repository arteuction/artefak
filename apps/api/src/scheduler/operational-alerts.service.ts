import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { PrismaService } from '../prisma.service';
import { BidGateway } from '../realtime/bid.gateway';

const MINUTE = 60_000;

/** Tells the operators about work that needs a person: one log line and a message to the `admin` room. */
@Injectable()
export class OperationalAlertsService {
  private readonly logger = new Logger('OperationalAlert');
  private readonly logged = new Map<string, number>();

  constructor(private readonly prisma: PrismaService, private readonly gateway: BidGateway) {}

  alert(type: string, message: string, context: Record<string, unknown> = {}): void {
    this.logger.error(`${type}: ${message}`);
    this.gateway.emitAdminAlert({ alert_type: type, message, context, fired_at: new Date().toISOString() });
  }

  /**
   * Every 5 minutes, as Laravel arteuction:check-operational-alerts. The two checks of the Laravel
   * queue tables are left out: this application has no such queue. The last two checks are those of
   * Laravel governance:health, which a person had to run.
   */
  @Cron('*/5 * * * *', { name: 'check-operational-alerts' })
  async check(): Promise<void> {
    for (const { alert_type, count, message } of await openProblems(this.prisma)) this.report(alert_type, count, message);
  }

  /** The room hears every check, so an operator who has just connected knows too. The log only hears changes. */
  private report(type: string, count: number, message: string): void {
    const before = this.logged.get(type) ?? 0;
    this.logged.set(type, count);
    if (count === 0) return;
    if (count !== before) this.logger.error(`${type}: ${message}`);
    this.gateway.emitAdminAlert({ alert_type: type, message, context: { count }, fired_at: new Date().toISOString() });
  }
}

/** What needs a person now. The page for operators asks for the same. */
export async function openProblems(prisma: PrismaService): Promise<{ alert_type: string; count: number; message: string }[]> {
  const now = Date.now();
  const old = new Date(now - 10 * MINUTE);
  const abandoned = new Date(now - 5 * MINUTE);

  const [transfers, reversals, stuck, failed, transferLeases, reversalLeases, unknownRefunds, policies, complaints] = await Promise.all([
    prisma.transfer_outbox.count({ where: { status: 'failed' } }),
    prisma.transfer_reversal_orders.count({ where: { status: 'failed' } }),
    prisma.domain_events.count({ where: { status: { in: ['pending', 'processing'] }, created_at: { lt: old } } }),
    prisma.domain_events.count({ where: { status: 'failed' } }),
    // Rows that Laravel claimed have processing_started_at and no lease. Nothing takes those back by
    // itself: their transfer may have reached Stripe, and it has no mark by which we could find it.
    prisma.transfer_outbox.count({ where: { status: 'processing', OR: [
      { lease_expires_at: { lt: abandoned } },
      { lease_expires_at: null, processing_started_at: { lt: abandoned } },
    ] } }),
    prisma.transfer_reversal_orders.count({ where: { status: 'processing', processing_started_at: { lt: new Date(now - 10 * MINUTE) } } }),
    prisma.webhook_events.count({ where: { status: 'failed', updated_at: { gt: new Date(now - 7 * 24 * 60 * MINUTE) } } }), // nobody can close one
    prisma.governance_policies.findMany({ where: { is_active: true, type: { in: ['terms_of_service', 'privacy_policy'] } }, distinct: ['type'], select: { type: true } }),
    prisma.dispute_escalations.count({ where: { outcome: 'pending', created_at: { lt: new Date(now - 7 * 24 * 60 * MINUTE) } } }),
  ]);

  return ([
    ['transfer_failed', transfers, 'transfer(s) failed and need a manual review.'],
    ['reversal_failed', reversals, 'transfer reversal(s) failed and need a manual review.'],
    ['domain_event_stuck', stuck, 'domain event(s) are waiting for over 10 minutes.'],
    ['domain_event_failed', failed, 'domain event(s) failed and need investigation.'],
    ['outbox_lease_abandoned', transferLeases, 'transfer(s) were started and never finished. Check Stripe before trying again.'],
    ['reversal_lease_abandoned', reversalLeases, 'transfer reversal(s) were started and never finished.'],
    ['refund_without_sale', unknownRefunds, 'event(s) from Stripe about a refund of a payment that has no sale here.'],
    ['policy_missing', 2 - policies.length, 'of the terms of service and the privacy policy have no active version, so nobody can accept them.'],
    ['escalation_waiting', complaints, 'escalated dispute(s) are waiting for over 7 days.'],
  ] as [string, number, string][]).map(([alert_type, count, text]) => ({ alert_type, count, message: `${count} ${text}` }));
}
