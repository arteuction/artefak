import { PerMinute } from '../common/rate-limit';
import { Controller, Get, Post, Body, Param, ParseIntPipe, UseGuards, HttpCode } from '@nestjs/common';
import { ApiTags, ApiBearerAuth, ApiOperation } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { CurrentUser } from '../auth/current-user.decorator';
import { AuthenticatedUser } from '../auth/auth.types';
import { AuctionService } from './auction.service';
import { AuctionFulfillmentService, type ShippingAddressDto } from './auction-fulfillment.service';
import { BidPaymentService } from './bid-payment.service';
import { cardPayment } from './payment-method';
import { RolesGuard } from '../auth/roles.guard';
import { Roles } from '../auth/roles.decorator';

@ApiTags('auction-items')
@Controller('auction-items')
export class AuctionItemsController {
  constructor(
    private readonly auctionService: AuctionService,
    private readonly payments: BidPaymentService,
    private readonly fulfillment: AuctionFulfillmentService,
  ) {}

  @Get(':item/bid-history')
  @ApiOperation({ summary: 'Full bid history for auction item (public)' })
  bidHistory(@Param('item', ParseIntPipe) itemId: number) {
    return this.auctionService.getBidHistory(itemId);
  }

  @Post(':item/re-authorize')
  @HttpCode(200)
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'The winner authorizes the payment again after it expired' })
  reAuthorize(@Param('item', ParseIntPipe) itemId: number, @Body() body: { payment_method_id?: unknown; payment_intent_id?: unknown }, @CurrentUser() user: AuthenticatedUser) {
    return this.payments.reAuthorize(itemId, user.id, cardPayment(body));
  }

  /** Not in Laravel, where nothing collects the address and so no item can be shipped (L14). */
  @Post(':item/shipping-address')
  @HttpCode(200)
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'The winner gives the shipping address of a paid item' })
  shippingAddress(@Param('item', ParseIntPipe) itemId: number, @Body() body: ShippingAddressDto, @CurrentUser() user: AuthenticatedUser) {
    return this.fulfillment.saveAddress(itemId, user.id, body);
  }

  // Staff only, until it is decided who else may do the next two (L5).
  @Post(':item/ship')
  @HttpCode(200)
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('admin', 'operator')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Record the shipment of an auction item' })
  ship(@Param('item', ParseIntPipe) itemId: number, @Body() body: { carrier?: string; tracking_number?: string; notes?: string }) {
    return this.fulfillment.ship(itemId, body);
  }

  @Post(':item/confirm-delivery')
  @HttpCode(200)
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('admin', 'operator')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Confirm delivery and record the new owner' })
  confirmDelivery(@Param('item', ParseIntPipe) itemId: number, @Body() body?: { notes?: string }) {
    return this.fulfillment.confirmDelivery(itemId, body);
  }

  /**
   * POST /api/v1/auction-items/:item/checkout-session
   * Creates a Stripe checkout URL for the auction winner to complete payment.
   * Only callable by the winner; item must be in 'won' status.
   */
  @Post(':item/checkout-session')
  @PerMinute(10)
  @HttpCode(201)
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Create Stripe checkout session for auction item winner' })
  checkoutSession(
    @Param('item', ParseIntPipe) itemId: number,
    @Body() body: { success_url: string; cancel_url: string },
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.auctionService.createCheckoutSession(itemId, user.id, body);
  }
}
