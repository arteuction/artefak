import { PerMinute } from '../common/rate-limit';
import {
  Controller,
  Post,
  Param,
  Body,
  Req,
  UseGuards,
  HttpCode,
  HttpStatus,
  BadRequestException,
  UnprocessableEntityException,
  ParseIntPipe,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Request } from 'express';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { CurrentUser } from '../auth/current-user.decorator';
import { AuthenticatedUser } from '../auth/auth.types';
import { BidRejected } from './bid-concurrency.service';
import { BidPaymentService } from './bid-payment.service';
import { cardPayment } from './payment-method';

@ApiTags('auctions')
@ApiBearerAuth()
@Controller('auctions/:auction/items/:item')
export class BidController {
  constructor(private readonly bidService: BidPaymentService) {}

  /**
   * POST /api/v1/auctions/:auction/items/:item/bids
   * Mirrors Laravel PlaceBid action — requires authenticated buyer.
   *
   * Answers 402 with `code: confirmation_required` when the bank asks the bidder to confirm (3-D Secure).
   * The browser does that with `client_secret`, and sends the same bid again with `payment_intent_id`.
   */
  @Post('bids')
  @PerMinute(30)
  @HttpCode(HttpStatus.CREATED)
  @UseGuards(JwtAuthGuard)
  async store(
    @Param('auction') auction: string,
    @Param('item', ParseIntPipe) auctionItemId: number,
    @Body() body: { amount_cents?: unknown; payment_method_id?: unknown; payment_intent_id?: unknown },
    @Req() req: Request,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.place({ auction, auctionItemId, bidderId: user.id, amountCents: cents(body?.amount_cents, 'amount_cents'), payment: cardPayment(body), ipAddress: req.ip });
  }

  /**
   * POST /api/v1/auctions/:auction/items/:item/max-bid
   * We bid for the user up to `ceiling_cents`, only as much as it takes to lead. Others never see the maximum.
   * The payment works as for a single bid.
   */
  @Post('max-bid')
  @PerMinute(30)
  @HttpCode(HttpStatus.CREATED)
  @UseGuards(JwtAuthGuard)
  @ApiOperation({ summary: 'Give a maximum for automatic bids' })
  async storeMaximum(
    @Param('auction') auction: string,
    @Param('item', ParseIntPipe) auctionItemId: number,
    @Body() body: { ceiling_cents?: unknown; payment_method_id?: unknown; payment_intent_id?: unknown },
    @Req() req: Request,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    const amountCents = cents(body?.ceiling_cents, 'ceiling_cents');
    const placed = await this.place({ auction, auctionItemId, bidderId: user.id, amountCents, automatic: true, payment: cardPayment(body), ipAddress: req.ip });
    return { ...placed, ceiling_cents: String(amountCents) };
  }

  private async place(bid: Parameters<BidPaymentService['placeBid']>[0]) {
    try {
      const { bidId, amountCents, status } = await this.bidService.placeBid(bid);
      return { bid_id: bidId.toString(), amount_cents: amountCents.toString(), status };
    } catch (err) {
      if (err instanceof BidRejected) throw new UnprocessableEntityException(err.message);
      throw err;
    }
  }
}

function cents(value: unknown, field: string): number {
  const amount = Number(value);
  if (!Number.isSafeInteger(amount) || amount < 1) throw new BadRequestException(`${field} must be a positive integer`);
  return amount;
}
