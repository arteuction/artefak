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
@Controller('auctions/:auction/items/:item/bids')
export class BidController {
  constructor(private readonly bidService: BidPaymentService) {}

  /**
   * POST /api/v1/auctions/:auction/items/:item/bids
   * Mirrors Laravel PlaceBid action — requires authenticated buyer.
   *
   * Answers 402 with `code: confirmation_required` when the bank asks the bidder to confirm (3-D Secure).
   * The browser does that with `client_secret`, and sends the same bid again with `payment_intent_id`.
   */
  @Post()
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
    const amountCents = Number(body?.amount_cents);
    if (!Number.isSafeInteger(amountCents) || amountCents < 1) throw new BadRequestException('amount_cents must be a positive integer');
    const payment = cardPayment(body);

    try {
      const result = await this.bidService.placeBid({
        auction,
        auctionItemId,
        bidderId: user.id,
        amountCents,
        payment,
        ipAddress: req.ip,
      });

      return {
        bid_id: result.bidId.toString(),
        amount_cents: result.amountCents.toString(),
        status: result.status,
      };
    } catch (err) {
      if (err instanceof BidRejected) {
        throw new UnprocessableEntityException(err.message);
      }
      throw err;
    }
  }
}
