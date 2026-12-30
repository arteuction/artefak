/** Evidence, API clients, partners, domain events, and impact events of SDG claims. */
import { Controller, Get, Post, Delete, Param, ParseIntPipe, Body, Query, UseGuards, HttpCode } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { RolesGuard } from '../auth/roles.guard';
import { Roles } from '../auth/roles.decorator';
import { CurrentUser } from '../auth/current-user.decorator';
import type { AuthenticatedUser } from '../auth/auth.types';
import { notImplemented } from '../common/not-implemented';
import { ApiClientsService } from './api-clients.service';
import { BackOfficeService } from './back-office.service';

type Json = Record<string, any>;

@ApiTags('evidence')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('admin', 'operator')
@Controller('evidence')
export class EvidenceController {
  constructor(private readonly office: BackOfficeService) {}

  @Get() @ApiOperation({ summary: 'List evidence (admin)' }) index(@Query() query: Json) { return this.office.evidenceList(query); }
  @Get(':evidence') @ApiOperation({ summary: 'Get evidence' }) show(@Param('evidence', ParseIntPipe) id: number) { return this.office.evidence(id); }
  @Post(':evidence/verify') @HttpCode(200) @ApiOperation({ summary: 'Verify evidence' }) 
  verify(@Param('evidence', ParseIntPipe) id: number, @Body() body: Json, @CurrentUser() user: AuthenticatedUser) {
    return this.office.verifyEvidence(user.id, id, body);
  }
}

@ApiTags('api-clients')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('admin')
@Controller('api-clients')
export class ApiClientController {
  constructor(private readonly clients: ApiClientsService) {}

  @Get() @ApiOperation({ summary: 'List API clients' }) index(@Query() query: Json) { return this.clients.list(query); }
  @Post() @HttpCode(201) @ApiOperation({ summary: 'Create API client' }) 
  store(@CurrentUser() user: AuthenticatedUser, @Body() body: Json) { return this.clients.create(user.id, body); }
  @Delete(':apiClient') @HttpCode(204) @ApiOperation({ summary: 'Delete API client' }) 
  destroy(@CurrentUser() user: AuthenticatedUser, @Param('apiClient', ParseIntPipe) id: number) { return this.clients.revoke(user.id, id); }
}

@ApiTags('partners')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('admin')
@Controller('partners')
export class PartnerController {
  constructor(private readonly clients: ApiClientsService) {}

  @Post('onboard') @HttpCode(201) @ApiOperation({ summary: 'Onboard partner' }) 
  onboard(@CurrentUser() user: AuthenticatedUser, @Body() body: Json) { return this.clients.onboardPartner(user.id, body); }
}

@ApiTags('domain-events')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('admin')
@Controller('domain-events')
export class DomainEventController {
  constructor(private readonly office: BackOfficeService) {}

  @Get() @ApiOperation({ summary: 'List domain events (operator)' }) index(@Query() query: Json) { return this.office.domainEvents(query); }
}

@ApiTags('sdg-claims')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('sdg-claims')
export class SdgClaimImpactController {
  @Post(':claim/impact-events') @HttpCode(201) @ApiOperation({ summary: 'Record impact event against SDG claim' })
  store() { return notImplemented('Recording an impact event'); }
}

