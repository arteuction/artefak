import { Controller, Get, Param, ParseIntPipe, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthenticatedUser } from '../auth/auth.types';
import { CurrentUser } from '../auth/current-user.decorator';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { PayoutService } from './payout.service';

@ApiTags('payouts')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('payouts')
export class PayoutController {
  constructor(private readonly payoutService: PayoutService) {}

  @Get('artist')
  @ApiOperation({ summary: 'What the caller earned with works and books: sums for each currency, and the lines with the work or book' })
  artistPayouts(@CurrentUser() user: AuthenticatedUser, @Query() query: Record<string, unknown>) {
    return this.payoutService.artistPayouts(user.id, query);
  }

  @Get('gallery/:gallery')
  @ApiOperation({ summary: 'What a gallery earned, for its owner and finance staff' })
  galleryPayouts(@Param('gallery', ParseIntPipe) galleryId: number, @CurrentUser() user: AuthenticatedUser, @Query() query: Record<string, unknown>) {
    return this.payoutService.galleryPayouts(galleryId, user.id, query);
  }
}
