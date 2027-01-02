import { Body, Controller, Delete, Get, HttpCode, Param, ParseIntPipe, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { Roles } from '../auth/roles.decorator';
import { RolesGuard } from '../auth/roles.guard';
import { PlacesPanelService } from './places-panel.service';

type Json = Record<string, unknown>;

@ApiTags('admin')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('admin')
@Controller('admin')
export class PlacesPanelController {
  constructor(private readonly places: PlacesPanelService) {}

  @Get('galleries') @ApiOperation({ summary: 'All galleries, also inactive ones' })
  galleries(@Query() query: Json) { return this.places.galleries(query); }

  @Get('galleries/:id') @ApiOperation({ summary: 'A gallery with its staff' })
  gallery(@Param('id', ParseIntPipe) id: number) { return this.places.gallery(id); }

  @Get('venues') @ApiOperation({ summary: 'All venues, also closed ones' })
  venues(@Query() query: Json) { return this.places.venues(query); }

  @Get('venues/:id') @ApiOperation({ summary: 'A venue' })
  venue(@Param('id', ParseIntPipe) id: number) { return this.places.venue(id); }

  @Get('localities') @ApiOperation({ summary: 'Towns and villages whose name starts with q' })
  localities(@Query() query: Json) { return this.places.localities(query); }

  @Get('exhibitions') @ApiOperation({ summary: 'All exhibitions' })
  exhibitions(@Query() query: Json) { return this.places.exhibitions(query); }

  @Get('exhibitions/:id') @ApiOperation({ summary: 'An exhibition with its labels' })
  exhibition(@Param('id', ParseIntPipe) id: number) { return this.places.exhibition(id); }

  @Post('exhibitions/:id/labels') @HttpCode(201) @ApiOperation({ summary: 'Add a label with a QR code for an artwork' })
  addLabel(@Param('id', ParseIntPipe) id: number, @Body() body: Json) { return this.places.addLabel(id, body); }

  @Patch('labels/:id') @ApiOperation({ summary: 'Change a label' })
  updateLabel(@Param('id', ParseIntPipe) id: number, @Body() body: Json) { return this.places.updateLabel(id, body); }

  @Delete('labels/:id') @HttpCode(204) @ApiOperation({ summary: 'Remove a label' })
  removeLabel(@Param('id', ParseIntPipe) id: number) { return this.places.removeLabel(id); }

  @Get('labels/:id/code') @ApiOperation({ summary: 'The QR code of a label as SVG' })
  labelCode(@Param('id', ParseIntPipe) id: number) { return this.places.labelCode(id); }

  @Get('artmetro/routes') @ApiOperation({ summary: 'All walking routes with their stops' })
  routes(@Query() query: Json) { return this.places.routes(query); }

  @Get('artmetro/routes/:id') @ApiOperation({ summary: 'A walking route with its stops' })
  route(@Param('id', ParseIntPipe) id: number) { return this.places.route(id); }
}
