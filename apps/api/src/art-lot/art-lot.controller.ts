import {
  Controller, Get, Header, Post, Patch, Param, Query, Body, UseGuards, HttpCode,
  DefaultValuePipe, ParseIntPipe,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { OptionalJwtAuthGuard } from '../auth/optional-jwt-auth.guard';
import { CurrentUser } from '../auth/current-user.decorator';
import { AuthenticatedUser } from '../auth/auth.types';
import { ArtLotService } from './art-lot.service';
import type { LotInput } from './art-lot.service';
import type { LotPrices } from './lot-rules';

@ApiTags('art-lots')
@Controller('art-lots')
export class ArtLotController {
  constructor(private readonly artLotService: ArtLotService) {}

  @Get()
  @ApiOperation({ summary: 'List art lots' })
  list(
    @Query('status') status?: string,
    @Query('sale_mode') saleMode?: string,
    @Query('gallery_id', new ParseIntPipe({ optional: true })) galleryId?: number,
    @Query('page', new DefaultValuePipe(1), ParseIntPipe) page = 1,
    @Query('per_page', new DefaultValuePipe(20), ParseIntPipe) perPage = 20,
  ) {
    return this.artLotService.listArtLots({ status, saleMode, galleryId, page, perPage });
  }

  @Get(':artLot')
  @UseGuards(OptionalJwtAuthGuard)
  @ApiOperation({ summary: 'Get art lot by ID or slug' })
  getOne(@Param('artLot') artLot: string, @CurrentUser() user: AuthenticatedUser | null) {
    return this.artLotService.getPublicArtLot(artLot, user);
  }

  @Get(':artLot/bids')
  @UseGuards(OptionalJwtAuthGuard)
  @ApiOperation({ summary: 'List accepted bids for art lot' })
  getBids(@Param('artLot') artLot: string, @CurrentUser() user: AuthenticatedUser | null) {
    return this.artLotService.listBids(artLot, user);
  }

  @Get(':artLot/provenance')
  @UseGuards(OptionalJwtAuthGuard)
  @Header('Content-Type', 'application/ld+json')
  @ApiOperation({ summary: 'Get provenance chain for art lot' })
  getProvenance(@Param('artLot') artLot: string, @CurrentUser() user: AuthenticatedUser | null) {
    return this.artLotService.getProvenance(artLot, user);
  }

  @Get(':artLot/sell-now-offers')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'List sell-now offers for art lot' })
  getSellNowOffers(@Param('artLot') artLot: string, @CurrentUser() user: AuthenticatedUser) {
    return this.artLotService.listSellNowOffers(artLot, user.id, user.role);
  }

  @Post()
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Create art lot' })
  create(@Body() dto: LotInput, @CurrentUser() user: AuthenticatedUser) {
    return this.artLotService.createArtLot(user, dto);
  }

  @Patch(':artLot')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @HttpCode(200)
  @ApiOperation({ summary: 'Update art lot' })
  update(@Param('artLot') artLot: string, @Body() dto: LotPrices & { sale_mode?: string }, @CurrentUser() user: AuthenticatedUser) {
    return this.artLotService.updateArtLot(artLot, user, dto);
  }

  @Post(':artLot/transitions/:transition')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @HttpCode(200)
  @ApiOperation({ summary: 'Trigger art lot state transition' })
  transition(@Param('artLot') artLot: string, @Param('transition') transition: string, @CurrentUser() user: AuthenticatedUser) {
    return this.artLotService.transition(artLot, transition, user);
  }

}
