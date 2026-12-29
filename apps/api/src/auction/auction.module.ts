import { Module } from '@nestjs/common';
import { BidConcurrencyService } from './bid-concurrency.service';
import { AuctionService } from './auction.service';
import { AuctionController } from './auction.controller';
import { BidController } from './bid.controller';
import { AuctionItemsController } from './auction-items.controller';
import { PrismaService } from '../prisma.service';
import { StripeService } from '../stripe/stripe.service';
import { GatewayModule } from '../realtime/gateway.module';
import { CloseAuctionItemService } from './close-auction-item.service';

@Module({
  imports: [GatewayModule],
  controllers: [AuctionController, BidController, AuctionItemsController],
  providers: [AuctionService, BidConcurrencyService, CloseAuctionItemService, PrismaService, StripeService],
  exports: [AuctionService, BidConcurrencyService, CloseAuctionItemService],
})
export class AuctionModule {}
