import { Module } from '@nestjs/common';
import { ScheduleModule } from '@nestjs/schedule';
import { SchedulerService } from './scheduler.service';
import { readOnly } from '../common/read-only';
import { AuctionModule } from '../auction/auction.module';
import { GatewayModule } from '../realtime/gateway.module';
import { DomainEventsService } from './domain-events.service';
import { EventMailsService } from './event-mails.service';
import { NightlyReconciliationService } from './nightly-reconciliation.service';
import { OperationalAlertsService } from './operational-alerts.service';

// Without ScheduleModule the @Cron jobs never register. SCHEDULER_ENABLED=false keeps a NestJS
// instance from running crons against a shared DB while Laravel still owns those domains.
export const schedulerImports = (env: NodeJS.ProcessEnv = process.env) =>
  env.SCHEDULER_ENABLED === 'false' || readOnly(env) ? [] : [ScheduleModule.forRoot()];

@Module({
  imports:   [...schedulerImports(), AuctionModule, GatewayModule],
  providers: [SchedulerService, OperationalAlertsService, DomainEventsService, EventMailsService, NightlyReconciliationService],
  exports:   [SchedulerService],
})
export class SchedulerModule {}
