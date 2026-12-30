import { Controller, Get, Post, Param, Query, Body, UseGuards, HttpCode, ParseIntPipe } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { AuthenticatedUser } from '../auth/auth.types';
import { CurrentUser } from '../auth/current-user.decorator';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { OptionalJwtAuthGuard } from '../auth/optional-jwt-auth.guard';
import { RolesGuard } from '../auth/roles.guard';
import { Roles } from '../auth/roles.decorator';
import { ImpactEventService } from './impact-event.service';

@ApiTags('impact-events')
@Controller('impact-events')
export class ImpactEventController {
  constructor(private readonly impactEventService: ImpactEventService) {}

  @Get()
  @ApiOperation({ summary: 'List impact events (public); filters: sdg_number, metric, art_lot_id' })
  list(@Query() query: Record<string, unknown>) {
    return this.impactEventService.listEvents(query);
  }

  @Get(':impactEvent')
  @UseGuards(OptionalJwtAuthGuard)
  @ApiOperation({ summary: 'An impact event by ID. Staff also see its note and what it is based on' })
  getOne(@Param('impactEvent', ParseIntPipe) impactEvent: number, @CurrentUser() user: AuthenticatedUser | null) {
    return this.impactEventService.getEvent(impactEvent, user);
  }

  @Get(':impactEvent/evidence')
  @ApiOperation({ summary: 'List evidence for impact event' })
  listEvidence(@Param('impactEvent', ParseIntPipe) impactEvent: number) {
    return this.impactEventService.getEventEvidence(impactEvent);
  }

  @Post(':impactEvent/evidence')
  @HttpCode(201)
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('admin')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Attach evidence to impact event' })
  createEvidence(
    @Param('impactEvent', ParseIntPipe) impactEvent: number,
    @CurrentUser() user: AuthenticatedUser,
    @Body() body: Record<string, unknown>,
  ) {
    return this.impactEventService.createEventEvidence(impactEvent, user.id, body);
  }
}

@ApiTags('sdg-claims')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('admin', 'operator')
@Controller('sdg-claims')
export class SdgClaimImpactController {
  constructor(private readonly impactEventService: ImpactEventService) {}

  @Post(':claim/impact-events')
  @HttpCode(201)
  @ApiOperation({ summary: 'Record impact event against SDG claim' })
  store(@Param('claim', ParseIntPipe) claim: number, @Body() body: Record<string, unknown>) {
    return this.impactEventService.record(claim, body);
  }
}
