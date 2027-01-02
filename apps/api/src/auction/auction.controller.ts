import { Controller, Get, Param, Query, ParseIntPipe, DefaultValuePipe, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiQuery, ApiTags, ApiBearerAuth } from '@nestjs/swagger';
import { AuthenticatedUser } from '../auth/auth.types';
import { CurrentUser } from '../auth/current-user.decorator';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { AuctionService } from './auction.service';

@ApiTags('auctions')
@Controller('auctions')
export class AuctionController {
  constructor(private readonly auctionService: AuctionService) {}

  /** GET /api/v1/auctions — public list, mirrors V1AuctionController#index */
  @Get()
  @ApiOperation({ summary: 'List auctions' })
  @ApiQuery({ name: 'status', required: false, type: String })
  @ApiQuery({ name: 'page', required: false, type: Number })
  @ApiQuery({ name: 'per_page', required: false, type: Number })
  async index(
    @Query('status') status?: string,
    @Query('page', new DefaultValuePipe(1), ParseIntPipe) page = 1,
    @Query('per_page', new DefaultValuePipe(20), ParseIntPipe) perPage = 20,
  ) {
    return this.auctionService.listAuctions({ status, page, perPage });
  }

  /** GET /api/v1/auctions/:auction — by numeric ID or slug */
  @Get(':auction')
  @ApiOperation({ summary: 'Show an auction by ID or slug' })
  async show(@Param('auction') auction: string) {
    return this.auctionService.showAuction(auction);
  }

  /** GET /api/v1/auctions/:auction/items/:item */
  @Get(':auction/items/:item')
  @ApiOperation({ summary: 'Show a specific auction item' })
  async item(
    @Param('auction') auction: string,
    @Param('item', ParseIntPipe) item: number,
  ) {
    return this.auctionService.getAuctionItem(auction, item);
  }

  /** GET /api/v1/auctions/:auction/items/:item/bids — accepted bid history */
  @Get(':auction/items/:item/bids')
  @ApiOperation({ summary: 'List accepted bids for an auction item' })
  async bids(
    @Param('auction') auction: string,
    @Param('item', ParseIntPipe) item: number,
  ) {
    return this.auctionService.listBidsForItem(auction, item);
  }

  /** GET /api/v1/auctions/:auction/my-bids — on which lots the user leads, and with which maximum */
  @Get(':auction/my-bids')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'The lots of an auction on which the user has bid' })
  async myBids(@Param('auction') auction: string, @CurrentUser() user: AuthenticatedUser) {
    return this.auctionService.myBids(auction, user.id);
  }
}
