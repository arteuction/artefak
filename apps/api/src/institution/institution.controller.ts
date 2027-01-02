import { Body, Controller, Get, HttpCode, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { Roles } from '../auth/roles.decorator';
import { RolesGuard } from '../auth/roles.guard';
import { InstitutionService } from './institution.service';

@ApiTags('institutions')
@Controller('institutions')
export class InstitutionController {
  constructor(private readonly institutionService: InstitutionService) {}

  @Get()
  @ApiOperation({ summary: 'List active institutions; filters: type, country_code' })
  list(@Query() query: Record<string, unknown>) {
    return this.institutionService.listInstitutions(query);
  }

  @Get(':institution')
  @ApiOperation({ summary: 'One institution and its artworks' })
  show(@Param('institution') id: string) {
    return this.institutionService.getInstitution(id);
  }

  @Post()
  @HttpCode(201)
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('admin')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Create an institution: name, type, country_code, website_url, api_endpoint, europeana_provider_id, contact_email' })
  store(@Body() body: Record<string, unknown>) {
    return this.institutionService.createInstitution(body);
  }

  @Patch(':institution')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('admin')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Change an institution: the fields of a new one, and is_active' })
  update(@Param('institution') id: string, @Body() body: Record<string, unknown>) {
    return this.institutionService.updateInstitution(id, body);
  }

  @Post(':institution/artworks')
  @HttpCode(201)
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('admin')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Link an artwork: artwork_id, relationship, start_date, end_date, notes' })
  attachArtwork(@Param('institution') id: string, @Body() body: Record<string, unknown>) {
    return this.institutionService.attachArtwork(id, body);
  }
}
