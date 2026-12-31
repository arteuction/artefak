import { Controller, Get, Header, Post, Patch, Param, Query, Body, UseGuards, HttpCode } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { OptionalJwtAuthGuard } from '../auth/optional-jwt-auth.guard';
import { CurrentUser } from '../auth/current-user.decorator';
import { AuthenticatedUser } from '../auth/auth.types';
import { ArtLotService } from './art-lot.service';

@ApiTags('art-lots')
@Controller('art-lots')
export class ArtLotController {
  constructor(private readonly artLotService: ArtLotService) {}

  @Get()
  @ApiOperation({ summary: 'List art lots; filters: status, sale_mode, gallery_id' })
  list(@Query() query: Record<string, unknown>) {
    return this.artLotService.listArtLots(query);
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
  getSellNowOffers(@Param('artLot') artLot: string, @CurrentUser() user: AuthenticatedUser, @Query() query: Record<string, unknown>) {
    return this.artLotService.listSellNowOffers(artLot, user.id, user.role, query);
  }

  @Post()
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Create art lot' })
  create(@Body() dto: Record<string, unknown>, @CurrentUser() user: AuthenticatedUser) {
    return this.artLotService.createArtLot(user, dto);
  }

  @Patch(':artLot')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @HttpCode(200)
  @ApiOperation({ summary: 'Update art lot' })
  update(@Param('artLot') artLot: string, @Body() dto: Record<string, unknown>, @CurrentUser() user: AuthenticatedUser) {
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
