import { Body, Controller, Get, HttpCode, Param, ParseIntPipe, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { AuthenticatedUser } from '../auth/auth.types';
import { CurrentUser } from '../auth/current-user.decorator';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { Roles } from '../auth/roles.decorator';
import { RolesGuard } from '../auth/roles.guard';
import { PanelService } from './panel.service';

type Json = Record<string, unknown>;

/** What the admin pages need beyond the routes of Laravel. Its own panel (Filament) also lets in only admins. */
@ApiTags('admin')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('admin')
@Controller('admin')
export class PanelController {
  constructor(private readonly panel: PanelService) {}

  @Get('artworks') @ApiOperation({ summary: 'All artworks, also drafts' })
  artworks(@Query() query: Json) { return this.panel.artworks(query); }

  @Get('artwork-evidence') @ApiOperation({ summary: 'Evidence of artworks' })
  artworkEvidence(@Query() query: Json) { return this.panel.artworkEvidence(query); }

  @Post('artwork-evidence/:id/review') @HttpCode(200) @ApiOperation({ summary: 'Verify or reject evidence of an artwork' })
  review(@CurrentUser() user: AuthenticatedUser, @Param('id', ParseIntPipe) id: number, @Body() body: Json) { return this.panel.reviewArtworkEvidence(user.id, id, body); }

  @Patch('artwork-evidence/:id') @ApiOperation({ summary: 'Show verified evidence to everybody, or hide it' })
  show(@CurrentUser() user: AuthenticatedUser, @Param('id', ParseIntPipe) id: number, @Body() body: Json) { return this.panel.showArtworkEvidence(user.id, id, body); }

  @Get('lots') @ApiOperation({ summary: 'All lots, also those that are not announced' })
  lots(@Query() query: Json) { return this.panel.lots(query); }

  @Get('auctions') @ApiOperation({ summary: 'All auctions, also drafts' })
  auctions(@Query() query: Json) { return this.panel.auctions(query); }

  @Get('deliveries') @ApiOperation({ summary: 'Lots sold in an auction, with the address of the winner' })
  deliveries(@Query() query: Json) { return this.panel.deliveries(query); }

  @Get('direct-sales') @ApiOperation({ summary: 'Works sold at a fixed price or by an offer' })
  directSales(@Query() query: Json) { return this.panel.directSales(query); }

  @Get('books') @ApiOperation({ summary: 'All books, also drafts' })
  books(@Query() query: Json) { return this.panel.books(query); }

  @Get('books/:book') @ApiOperation({ summary: 'A book with its authors, files and categories' })
  book(@Param('book', ParseIntPipe) id: number) { return this.panel.book(id); }

  @Get('book-reviews') @ApiOperation({ summary: 'Reviews of books, also those that wait' })
  bookReviews(@Query() query: Json) { return this.panel.bookReviews(query); }

  @Get('book-entitlements') @ApiOperation({ summary: 'Who can read which book' })
  bookEntitlements(@Query() query: Json) { return this.panel.bookEntitlements(query); }

  @Get('book-categories') @ApiOperation({ summary: 'All categories of books, also hidden ones' })
  bookCategories() { return this.panel.bookCategories(); }

  @Get('consignments') @ApiOperation({ summary: 'All consignments' })
  consignments(@Query() query: Json) { return this.panel.consignments(query); }

  @Get('disputes') @ApiOperation({ summary: 'All disputes' })
  disputes(@Query() query: Json) { return this.panel.disputes(query); }
}
