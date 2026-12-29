/**
 * Stub controller for miscellaneous routes not covered by other modules.
 * Covers: /evidence, /api-clients, /partners, /domain-events, /sdg-claims/:claim/impact-events
 */
import { Controller, Get, Post, Delete, Param, Body, UseGuards, HttpCode } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { RolesGuard } from '../auth/roles.guard';
import { Roles } from '../auth/roles.decorator';

const empty = () => ({ data: [] });
const stub = (extra?: object) => ({ status: 'ok', ...extra });

@ApiTags('evidence')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('admin', 'operator')
@Controller('evidence')
export class EvidenceController {
  @Get() @ApiOperation({ summary: 'List evidence (admin)' }) index() { return empty(); }
  @Get(':evidence') @ApiOperation({ summary: 'Get evidence' }) show() { return stub(); }
  @Post(':evidence/verify') @HttpCode(200) @ApiOperation({ summary: 'Verify evidence' }) verify() { return stub({ verified: true }); }
}

@ApiTags('api-clients')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('admin')
@Controller('api-clients')
export class ApiClientController {
  @Get() @ApiOperation({ summary: 'List API clients' }) index() { return empty(); }
  @Post() @HttpCode(201) @ApiOperation({ summary: 'Create API client' }) store() { return stub(); }
  @Delete(':apiClient') @HttpCode(200) @ApiOperation({ summary: 'Delete API client' }) destroy() { return stub({ deleted: true }); }
}

@ApiTags('partners')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('admin')
@Controller('partners')
export class PartnerController {
  @Post('onboard') @HttpCode(201) @ApiOperation({ summary: 'Onboard partner' }) onboard(@Body() _body: Record<string, unknown>) { return stub({ onboarded: true }); }
}

@ApiTags('domain-events')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('admin')
@Controller('domain-events')
export class DomainEventController {
  @Get() @ApiOperation({ summary: 'List domain events (operator)' }) index() { return empty(); }
}

@ApiTags('sdg-claims')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('sdg-claims')
export class SdgClaimImpactController {
  @Post(':claim/impact-events') @HttpCode(201) @ApiOperation({ summary: 'Record impact event against SDG claim' })
  store(@Param('claim') _claim: string, @Body() _body: Record<string, unknown>) { return stub({ recorded: true }); }
}

