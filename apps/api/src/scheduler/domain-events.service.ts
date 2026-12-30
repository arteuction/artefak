import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { PrismaService } from '../prisma.service';
import { EventMailsService } from './event-mails.service';

const LEASE_MS = 5 * 60_000;
/** With the waiting times below: about a day, so that a mail server can be away for a night. */
const MAX_ATTEMPTS = 30;
const waitMs = (attempt: number) => Math.min(15_000 * 2 ** (attempt - 1), 60 * 60_000);

/**
 * Works through the `domain_events` outbox (port of Laravel DomainEventDispatcher).
 *
 * Both applications can read this table, and an event goes to the one that claims it first. Laravel
 * marks events that it has no handler for as dispatched, so only one of them may run this job:
 * SCHEDULER_ENABLED here, `outbox:dispatch` there.
 */
@Injectable()
export class DomainEventsService {
  private readonly logger = new Logger(DomainEventsService.name);

  constructor(private readonly prisma: PrismaService, private readonly mails: EventMailsService) {}

  @Cron('*/30 * * * * *', { name: 'dispatch-domain-events', waitForCompletion: true })
  async dispatch(): Promise<void> {
    const events = await this.prisma.domain_events.findMany({
      // A new event has no next_attempt_at.
      where: { status: 'pending', OR: [{ next_attempt_at: null }, { next_attempt_at: { lte: new Date() } }] },
      orderBy: { id: 'asc' },
      take: 100,
    });

    let dispatched = 0;
    for (const event of events) {
      const now = new Date();
      // Only one instance can move the row from pending to processing.
      const { count } = await this.prisma.domain_events.updateMany({
        where: { id: event.id, status: 'pending', attempt: event.attempt }, // not when it was tried meanwhile
        data: {
          status: 'processing', attempt: { increment: 1 }, processing_started_at: now,
          lease_expires_at: new Date(now.getTime() + LEASE_MS), updated_at: now,
        },
      });
      if (count === 0) continue;

      try {
        await this.mails.handle(event);
        await this.finish(event.id, { status: 'dispatched', dispatched_at: new Date(), last_error: null });
        dispatched++;
      } catch (err) {
        const attempt = event.attempt + 1;
        const final = attempt >= MAX_ATTEMPTS;
        const reason = String((err as Error)?.message ?? err).slice(0, 500);
        await this.finish(event.id, {
          status: final ? 'failed' : 'pending', last_error: reason,
          next_attempt_at: final ? null : new Date(Date.now() + waitMs(attempt)),
        });
        this.logger.error(`domain_event ${event.id} (${event.event_type}) attempt ${attempt}${final ? ' (FINAL)' : ''} failed: ${reason}`);
      }
    }

    if (dispatched > 0) this.logger.log(`Dispatched ${dispatched} domain event(s)`);
  }

  private finish(id: bigint, data: { status: 'dispatched' | 'pending' | 'failed' } & Record<string, unknown>) {
    return this.prisma.domain_events.updateMany({
      where: { id, status: 'processing' }, data: { ...data, lease_expires_at: null, updated_at: new Date() },
    });
  }

  /** Every 5 minutes: events of a process that stopped in the middle. Laravel's claims have no lease. */
  @Cron('*/5 * * * *', { name: 'recover-domain-events' })
  async recover(): Promise<void> {
    const now = new Date();
    const count = await this.prisma.$executeRaw`
      UPDATE domain_events
      SET    status = IF(attempt >= ${MAX_ATTEMPTS}, 'failed', 'pending'), lease_expires_at = NULL,
             processing_started_at = NULL, next_attempt_at = NULL, updated_at = ${now},
             last_error = 'The process stopped before the event was finished.'
      WHERE  status = 'processing'
        AND  (lease_expires_at < ${now} OR (lease_expires_at IS NULL AND processing_started_at < ${new Date(now.getTime() - LEASE_MS)}))
    `;
    if (count > 0) this.logger.warn(`Recovered ${count} domain event(s) of a stopped process`);
  }
}
