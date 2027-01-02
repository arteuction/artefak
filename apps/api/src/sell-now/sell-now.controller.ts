import { PerMinute } from '../common/rate-limit';
import {
  Controller, Get, Post, Param, Query, Body,
  UseGuards, ParseIntPipe, DefaultValuePipe, HttpCode, NotImplementedException,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { RolesGuard } from '../auth/roles.guard';
import { Roles } from '../auth/roles.decorator';
import { CurrentUser } from '../auth/current-user.decorator';
import { AuthenticatedUser } from '../auth/auth.types';
import type { ShippingAddressDto } from '../common/shipping-address';
import { SellNowService, CreateSellNowOfferDto } from './sell-now.service';
import { UnpaidSaleService } from './unpaid-sale.service';

@ApiTags('sell-now')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller()
export class SellNowController {
  constructor(private readonly sellNowService: SellNowService, private readonly unpaidSales: UnpaidSaleService) {}

  /** POST /api/v1/art-lots/:id/sell-now-offers — submit a buy-now offer */
  @Post('art-lots/:id/sell-now-offers')
  @HttpCode(201)
  @ApiOperation({ summary: 'Submit a sell-now (buy-now) offer for an art lot' })
  createOffer(
    @Param('id', ParseIntPipe) artLotId: number,
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: CreateSellNowOfferDto,
  ) {
    return this.sellNowService.createOffer(artLotId, user.id, dto);
  }

  /** GET /api/v1/me/sell-now-offers — list authenticated user's offers */
  @Get('me/sell-now-offers')
  @ApiOperation({ summary: "List authenticated user's sell-now offers" })
  listOffers(
    @CurrentUser() user: AuthenticatedUser,
    @Query('page', new DefaultValuePipe(1), ParseIntPipe) page = 1,
    @Query('per_page', new DefaultValuePipe(20), ParseIntPipe) perPage = 20,
  ) {
    return this.sellNowService.listUserOffers(user.id, page, perPage);
  }

  /** GET /api/v1/me/sell-now-offers/:id — single offer detail */
  @Get('me/sell-now-offers/:id')
  @ApiOperation({ summary: 'Get a specific sell-now offer (must be owned by authenticated user)' })
  getOffer(
    @Param('id', ParseIntPipe) offerId: number,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.sellNowService.getOffer(offerId, user.id);
  }

  @Post('sell-now-offers/:id/counter')
  @HttpCode(200)
  @ApiOperation({ summary: 'Counter a sell-now offer' })
  counter(
    @Param('id', ParseIntPipe) offerId: number,
    @CurrentUser() user: AuthenticatedUser,
    @Body() body: { counter_price_cents: number },
  ) {
    return this.sellNowService.counterOffer(offerId, user, body.counter_price_cents);
  }

  @Post('sell-now-offers/:id/accept')
  @HttpCode(200)
  @ApiOperation({ summary: 'Accept a sell-now offer' })
  accept(
    @Param('id', ParseIntPipe) offerId: number,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.sellNowService.acceptOffer(offerId, user);
  }

  @Post('sell-now-offers/:id/reject')
  @HttpCode(200)
  @ApiOperation({ summary: 'Reject a sell-now offer' })
  reject(
    @Param('id', ParseIntPipe) offerId: number,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.sellNowService.rejectOffer(offerId, user);
  }

  @Post('sell-now-offers/:id/checkout-session')
  @PerMinute(10)
  @HttpCode(200)
  @ApiOperation({ summary: 'Create Stripe checkout session for sell-now offer' })
  checkoutSession(
    @Param('id', ParseIntPipe) offerId: number,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.sellNowService.checkoutSession(offerId, user.id);
  }

  @Post('art-lots/:id/purchase-now')
  @HttpCode(201)
  @ApiOperation({ summary: 'Buy an art lot at its fixed price' })
  purchaseNow(@Param('id', ParseIntPipe) artLotId: number, @CurrentUser() user: AuthenticatedUser) {
    return this.sellNowService.purchaseAtFixedPrice(artLotId, user.id);
  }

  @Post('art-lots/:id/end-unpaid-sale')
  @HttpCode(200)
  @UseGuards(RolesGuard)
  @Roles('admin', 'operator')
  @ApiOperation({ summary: 'End a sale that nobody paid, so that the work can be sold again' })
  endUnpaidSale(@Param('id', ParseIntPipe) artLotId: number, @CurrentUser() user: AuthenticatedUser) {
    return this.unpaidSales.end(artLotId, user.id);
  }

  // Stripe's webhook marks an offer as paid and settles it. Without a payment there is nothing to settle.
  @Post('sell-now-offers/:id/confirm-payment')
  @UseGuards(RolesGuard)
  @Roles('admin', 'operator')
  @ApiOperation({ summary: 'Not available: Stripe confirms payments' })
  confirmPayment(@Param('id', ParseIntPipe) _offerId: number): never {
    throw new NotImplementedException('Payments are confirmed by Stripe.');
  }

  @Post('sell-now-offers/:id/shipping-address')
  @HttpCode(200)
  @ApiOperation({ summary: 'The buyer gives the shipping address of a paid work' })
  shippingAddress(@Param('id', ParseIntPipe) offerId: number, @CurrentUser() user: AuthenticatedUser, @Body() body: ShippingAddressDto) {
    return this.sellNowService.saveAddress(offerId, user.id, body);
  }

  // Staff only, until it is decided who else may do the next three (L5).
  @Post('sell-now-offers/:id/ship')
  @HttpCode(200)
  @UseGuards(RolesGuard)
  @Roles('admin', 'operator')
  @ApiOperation({ summary: 'Record the shipment of a work that was sold directly' })
  ship(@Param('id', ParseIntPipe) offerId: number, @Body() body: { carrier?: string; tracking_number?: string }) {
    return this.sellNowService.ship(offerId, body);
  }

  @Post('sell-now-offers/:id/confirm-delivery')
  @HttpCode(200)
  @UseGuards(RolesGuard)
  @Roles('admin', 'operator')
  @ApiOperation({ summary: 'Confirm delivery for sell-now offer' })
  confirmDelivery(@Param('id', ParseIntPipe) offerId: number) {
    return this.sellNowService.confirmDelivery(offerId);
  }

  @Post('sell-now-offers/:id/close')
  @HttpCode(200)
  @UseGuards(RolesGuard)
  @Roles('admin', 'operator')
  @ApiOperation({ summary: 'Close a delivered sale and record the new owner' })
  close(@Param('id', ParseIntPipe) offerId: number, @Body() body?: { notes?: string }) {
    return this.sellNowService.closeSale(offerId, body?.notes);
  }
}
