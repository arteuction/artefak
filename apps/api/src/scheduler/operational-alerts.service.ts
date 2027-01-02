import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { isErased } from '../auth/erased-user';
import { EmailService } from '../email/email.service';
import { claimMail, sendClaimed } from '../email/mail-record';
import { SETTLED_FOR_US } from '../settlement/payment-disputes';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma.service';
import { BidGateway } from '../realtime/bid.gateway';

const MINUTE = 60_000;
export interface Problem { alert_type: string; count: number; message: string }

/** Tells the operators about work that needs a person: one log line, a message to the `admin` room and an e-mail to the admins. */
@Injectable()
export class OperationalAlertsService {
  private readonly logger = new Logger('OperationalAlert');
  private readonly logged = new Map<string, number>();

  constructor(private readonly prisma: PrismaService, private readonly gateway: BidGateway, private readonly email: EmailService) {}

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
    const problems = await openProblems(this.prisma);
    for (const { alert_type, count, message } of problems) this.report(alert_type, count, message);
    await this.write(problems.filter(({ count }) => count > 0));
  }

  /**
   * One e-mail a day (UTC) for each kind of problem, to every admin with a confirmed address. It says how many there
   * are and nothing about people. A mail server that does not answer is asked again at the next check.
   */
  private async write(problems: Problem[]): Promise<void> {
    if (!problems.length || !this.email.enabled) return;
    const day = new Date().toISOString().slice(0, 10);
    const admins = await this.prisma.user.findMany({ where: { role: 'admin', email_verified_at: { not: null } }, select: { id: true, email: true } });
    for (const { id, email } of admins) {
      if (isErased(email)) continue;
      const key = ({ alert_type }: Problem) => `alert:${day}:${alert_type}:${id}`;
      const sent = await this.prisma.notification_records.findMany({ where: { idempotency_key: { in: problems.map(key) }, status: 'sent' }, select: { idempotency_key: true } });
      const news: Problem[] = [];
      for (const problem of problems) {
        if (sent.some((one) => one.idempotency_key === key(problem))) continue;
        if (await claimMail(this.prisma, key(problem), id, `alert.${problem.alert_type}`) === 'mine') news.push(problem);
      }
      if (!news.length) continue;
      await sendClaimed(this.prisma, news.map(key), () => this.email.sendOperationalAlerts(email, news.map(({ message }) => message)))
        .catch((err: Error) => this.logger.error(`Admin ${id} was not told about ${news.length} problem(s). ${err.message}`));
    }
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
export async function openProblems(prisma: PrismaService): Promise<Problem[]> {
  const now = Date.now();
  const old = new Date(now - 10 * MINUTE);
  const abandoned = new Date(now - 5 * MINUTE);

  const [transfers, reversals, stuck, failed, transferLeases, reversalLeases, unknownRefunds, events, policies, complaints, reports, winners, [{ days }], [{ disputed }]] = await Promise.all([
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
    // A sale that is paid and not booked, or a refund. Stripe stops sending an event after about three days.
    prisma.webhook_events.count({ where: { status: { in: ['received', 'processing'] }, created_at: { lt: new Date(now - 60 * MINUTE), gt: new Date(now - 30 * 24 * 60 * MINUTE) } } }),
    prisma.governance_policies.findMany({ where: { is_active: true, type: { in: ['terms_of_service', 'privacy_policy'] } }, distinct: ['type'], select: { type: true } }),
    prisma.dispute_escalations.count({ where: { outcome: 'pending', created_at: { lt: new Date(now - 7 * 24 * 60 * MINUTE) } } }),
    prisma.disputes.count({ where: { status: 'open', created_at: { lt: new Date(now - 24 * 60 * MINUTE) } } }),
    prisma.auctionItem.count({ where: { fulfillment_status: 'awaiting_payment', bids_auction_items_winning_bid_idTobids: { status: 'won', payment_status: 'authorization_expired' } } }),
    // The last nightly comparison of each day. Nobody can close one, so it counts for 30 days or until a
    // later comparison of the same day matches, also one that a person started.
    prisma.$queryRaw<[{ days: bigint }]>`
      SELECT COUNT(*) AS days FROM reconciliation_runs r
      WHERE r.run_by IS NULL AND r.status IN ('mismatched', 'error') AND r.created_at > ${new Date(now - 30 * 24 * 60 * MINUTE)}
        AND NOT EXISTS (SELECT 1 FROM reconciliation_runs n WHERE n.period_start = r.period_start AND n.period_end = r.period_end
                          AND n.id > r.id AND (n.run_by IS NULL OR n.status = 'matched'))`,
    // Of our sales only: other websites can use the same account of Stripe. A lost one counts for 30 days, because nobody can close it.
    prisma.$queryRaw<[{ disputed: bigint }]>`
      SELECT COUNT(*) AS disputed FROM payment_disputes d JOIN settlements s ON s.stripe_payment_intent_id = d.stripe_payment_intent_id
      WHERE d.status NOT IN (${Prisma.join(SETTLED_FOR_US)}) AND (d.status <> 'lost' OR d.last_event_at > ${new Date(now - 30 * 24 * 60 * MINUTE)})`,
  ]);

  return ([
    ['transfer_failed', transfers, 'transfer(s) failed and need a manual review.'],
    ['reversal_failed', reversals, 'transfer reversal(s) failed and need a manual review.'],
    ['domain_event_stuck', stuck, 'domain event(s) are waiting for over 10 minutes.'],
    ['domain_event_failed', failed, 'domain event(s) failed and need investigation.'],
    ['outbox_lease_abandoned', transferLeases, 'transfer(s) were started and never finished. Check Stripe before trying again.'],
    ['reversal_lease_abandoned', reversalLeases, 'transfer reversal(s) were started and never finished.'],
    ['refund_without_sale', unknownRefunds, 'event(s) from Stripe about a refund of a payment that has no sale here.'],
    ['webhook_stuck', events, 'event(s) from Stripe could not be worked through for over an hour. The column "error" of webhook_events says why. "node dist/commands/process-event.js <number>" tries one again.'],
    ['policy_missing', 2 - policies.length, 'of the terms of service and the privacy policy have no active version, so nobody can accept them.'],
    ['escalation_waiting', complaints, 'escalated dispute(s) are waiting for over 7 days.'],
    ['report_waiting', reports, 'reported problem(s) are waiting for over a day, and nobody looks at them yet.'],
    ['winner_must_renew', winners, 'won lot(s) have no card reservation any more. The winner has to confirm the payment again.'],
    ['reconciliation_open', Number(days), 'day(s) of the last 30 differ from Stripe or were not compared with it.'],
    ['payment_disputed', Number(disputed), 'payment(s) are disputed at the bank, or were lost there in the last 30 days. Answer in Stripe before the last day.'],
  ] as [string, number, string][]).map(([alert_type, count, text]) => ({ alert_type, count, message: `${count} ${text}` }));
}
