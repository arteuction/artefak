import {
  Controller, Get, Post, Param, Query, Body, UseGuards, HttpCode,
  DefaultValuePipe, ParseIntPipe, Req,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { RolesGuard } from '../auth/roles.guard';
import { Roles } from '../auth/roles.decorator';
import { ImpactEventService } from './impact-event.service';

@ApiTags('impact-events')
@Controller('impact-events')
export class ImpactEventController {
  constructor(private readonly impactEventService: ImpactEventService) {}

  @Get()
  @ApiOperation({ summary: 'List impact events (public)' })
  list(
    @Query('page', new DefaultValuePipe(1), ParseIntPipe) page = 1,
    @Query('per_page', new DefaultValuePipe(20), ParseIntPipe) perPage = 20,
  ) {
    return this.impactEventService.listEvents(page, perPage);
  }

  @Get(':impactEvent')
  @ApiOperation({ summary: 'Get impact event by ID' })
  getOne(@Param('impactEvent', ParseIntPipe) impactEvent: number) {
    return this.impactEventService.getEvent(impactEvent);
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
    @Req() req: any,
    @Body() body: { type: string; url: string; description?: string },
  ) {
    return this.impactEventService.createEventEvidence(impactEvent, req.user.id, body);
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
