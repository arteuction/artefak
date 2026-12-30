import { Controller, Get, Post, Patch, Param, Query, Body, UseGuards, HttpCode } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { RolesGuard } from '../auth/roles.guard';
import { Roles } from '../auth/roles.decorator';
import { VenueService } from './venue.service';

@ApiTags('venues')
@Controller('venues')
export class VenueController {
  constructor(private readonly venueService: VenueService) {}

  @Get()
  @ApiOperation({ summary: 'List venues; filter: type' })
  list(@Query() query: Record<string, unknown>) {
    return this.venueService.listVenues(query);
  }

  @Get('map')
  @ApiOperation({ summary: 'Get venue map pins' })
  map() {
    return this.venueService.getVenueMap();
  }

  @Get(':venue')
  @ApiOperation({ summary: 'Get venue by ID or slug' })
  getOne(@Param('venue') venue: string) {
    return this.venueService.showVenue(venue);
  }

  @Post()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('admin', 'operator')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Create a venue: name, geo_locality_id, type, address, phone, email, website, description, latitude, longitude, is_active' })
  create(@Body() dto: Record<string, unknown>) {
    return this.venueService.createVenue(dto);
  }

  @Patch(':venue')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('admin', 'operator')
  @ApiBearerAuth()
  @HttpCode(200)
  @ApiOperation({ summary: 'Change a venue: the fields of a new one, except its town and type' })
  update(@Param('venue') venue: string, @Body() dto: Record<string, unknown>) {
    return this.venueService.updateVenue(venue, dto);
  }
}
