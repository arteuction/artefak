import { Body, Controller, Delete, Get, HttpCode, Param, ParseIntPipe, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { AuthenticatedUser } from '../auth/auth.types';
import { CurrentUser } from '../auth/current-user.decorator';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { Roles } from '../auth/roles.decorator';
import { RolesGuard } from '../auth/roles.guard';
import { AuctionAdminService } from './auction-admin.service';

type Json = Record<string, unknown>;

@ApiTags('admin')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('admin', 'operator')
@Controller('admin/auctions')
export class AuctionAdminController {
  constructor(private readonly auctions: AuctionAdminService) {}

  @Post() @HttpCode(201) @ApiOperation({ summary: 'Create an auction as a draft' })
  create(@Body() body: Json) { return this.auctions.create(body); }

  @Get(':auction') @ApiOperation({ summary: 'An auction with its lots, reserve prices and bids' })
  show(@Param('auction', ParseIntPipe) id: number) { return this.auctions.show(id); }

  @Patch(':auction') @ApiOperation({ summary: 'Change an auction before it starts' })
  update(@Param('auction', ParseIntPipe) id: number, @Body() body: Json) { return this.auctions.update(id, body); }

  @Get(':auction/available-lots') @ApiOperation({ summary: 'Lots that can join the auction' })
  availableLots(@Param('auction', ParseIntPipe) id: number, @Query() query: Json) { return this.auctions.availableLots(id, query); }

  @Post(':auction/items') @HttpCode(201) @ApiOperation({ summary: 'Add a lot' })
  addItem(@Param('auction', ParseIntPipe) id: number, @Body() body: Json, @CurrentUser() user: AuthenticatedUser) { return this.auctions.addItem(id, body, user.id); }

  @Delete(':auction/items/:item') @HttpCode(204) @ApiOperation({ summary: 'Remove a lot before the start' })
  removeItem(@Param('auction', ParseIntPipe) id: number, @Param('item', ParseIntPipe) item: number) { return this.auctions.removeItem(id, item); }

  @Post(':auction/publish') @HttpCode(200) @ApiOperation({ summary: 'Announce the auction' })
  publish(@Param('auction', ParseIntPipe) id: number) { return this.auctions.publish(id); }

  @Post(':auction/open') @HttpCode(200) @ApiOperation({ summary: 'Start the bidding' })
  open(@Param('auction', ParseIntPipe) id: number) { return this.auctions.open(id); }

  @Post(':auction/close') @HttpCode(200) @ApiOperation({ summary: 'Close the open lots and the auction' })
  close(@Param('auction', ParseIntPipe) id: number) { return this.auctions.close(id); }
}
