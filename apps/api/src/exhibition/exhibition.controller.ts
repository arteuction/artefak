import { Controller, Get, Post, Patch, Put, Param, Query, Body, UseGuards, HttpCode } from '@nestjs/common';
import { ApiBearerAuth, ApiTags, ApiOperation } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { CurrentUser } from '../auth/current-user.decorator';
import type { AuthenticatedUser } from '../auth/auth.types';
import { ExhibitionService } from './exhibition.service';

@ApiTags('exhibitions')
@Controller('exhibitions')
export class ExhibitionController {
  constructor(private readonly exhibitionService: ExhibitionService) {}

  @Get()
  @ApiOperation({ summary: 'List exhibitions; filter: venue_id' })
  list(@Query() query: Record<string, unknown>) {
    return this.exhibitionService.listExhibitions(query);
  }

  @Get(':exhibition')
  @ApiOperation({ summary: 'Get exhibition by ID or slug' })
  getOne(@Param('exhibition') exhibition: string) {
    return this.exhibitionService.getExhibition(exhibition);
  }

  @Post()
  @HttpCode(201)
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Create an exhibition: title, venue_id, starts_at, ends_at, description, is_active (false unless sent)' })
  create(@CurrentUser() user: AuthenticatedUser, @Body() dto: Record<string, unknown>) {
    return this.exhibitionService.createExhibition(user, dto);
  }

  @Patch(':exhibition')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Update exhibition' })
  update(@Param('exhibition') exhibition: string, @CurrentUser() user: AuthenticatedUser, @Body() dto: Record<string, unknown>) {
    return this.exhibitionService.updateExhibition(exhibition, user, dto);
  }

  @Put(':exhibition/sdg-tags')
  @HttpCode(200)
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Set SDG tags for exhibition' })
  tagSdgs(@Param('exhibition') exhibition: string, @CurrentUser() user: AuthenticatedUser, @Body() dto: Record<string, unknown>) {
    return this.exhibitionService.tagSdgs(exhibition, user, dto);
  }
}
