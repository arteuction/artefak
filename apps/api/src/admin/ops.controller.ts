import { Body, Controller, Get, Post, Param, Query, ParseIntPipe, UseGuards, HttpCode } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { RolesGuard } from '../auth/roles.guard';
import { Roles } from '../auth/roles.decorator';
import { OpsService } from './ops.service';

@ApiTags('ops')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('admin') // Laravel: can:admin, operators are excluded
@Controller('ops')
export class OpsController {
  constructor(private readonly ops: OpsService) {}

  @Get('summary') @ApiOperation({ summary: 'Operations summary' }) summary() { return this.ops.summary(); }
  @Get('alerts') @ApiOperation({ summary: 'What needs a person now' }) alerts() { return this.ops.alerts(); }
  @Get('pending-events') @ApiOperation({ summary: 'Pending events' }) pendingEvents(@Query() query: Record<string, string>) { return this.ops.pendingDomainEvents(query); }
  @Get('failed-outbox') @ApiOperation({ summary: 'Failed outbox items' }) failedOutbox(@Query() query: Record<string, string>) { return this.ops.failedOutbox(query); }
  @Get('failed-reversals') @ApiOperation({ summary: 'Transfer reversals that gave up' }) failedReversals(@Query() query: Record<string, string>) { return this.ops.failedReversals(query); }
  @Get('open-reserves') @ApiOperation({ summary: 'Open reserves' }) openReserves(@Query() query: Record<string, string>) { return this.ops.openReserves(query); }
  @Get('active-consignments') @ApiOperation({ summary: 'Active consignments (ops)' }) activeConsignments(@Query() query: Record<string, string>) { return this.ops.activeConsignments(query); }
  @Get(['fiscal-year', 'fiscal-year/:year']) @ApiOperation({ summary: 'Fiscal year summary' }) fiscalYear(@Query() query: Record<string, string>, @Param('year') year?: string) { return this.ops.fiscalYear(year, query); }
  @Get(['zkpo-report', 'zkpo-report/:year']) @ApiOperation({ summary: 'ZKPO report' }) zkpoReport(@Param('year') year?: string) { return this.ops.zkpoReport(year); }
  @Get('consumer-lag') @ApiOperation({ summary: 'Consumer lag' }) consumerLag() { return this.ops.consumerLag(); }
  @Post('transfer-outbox/:id/retry') @HttpCode(200) @ApiOperation({ summary: 'Retry transfer outbox item' })
  retryTransfer(@Param('id', ParseIntPipe) id: number, @Body() body?: { no_transfer_at_stripe?: unknown }) { return this.ops.retryTransfer(id, body?.no_transfer_at_stripe === true); }
  @Post('transfer-reversals/:id/retry') @HttpCode(200) @ApiOperation({ summary: 'Try a failed transfer reversal again' })
  retryReversal(@Param('id', ParseIntPipe) id: number) { return this.ops.retryReversal(id); }
  @Post('domain-events/:id/retry') @HttpCode(200) @ApiOperation({ summary: 'Try a failed event again' })
  retryDomainEvent(@Param('id', ParseIntPipe) id: number) { return this.ops.retryDomainEvent(id); }
}
