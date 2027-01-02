import { Module } from '@nestjs/common';
import { BidConcurrencyService } from './bid-concurrency.service';
import { AuctionService } from './auction.service';
import { AuctionController } from './auction.controller';
import { AuctionFulfillmentService } from './auction-fulfillment.service';
import { BidPaymentService } from './bid-payment.service';
import { BidController } from './bid.controller';
import { AuctionItemsController } from './auction-items.controller';
import { GatewayModule } from '../realtime/gateway.module';
import { CloseAuctionItemService } from './close-auction-item.service';

@Module({
  imports: [GatewayModule],
  controllers: [AuctionController, BidController, AuctionItemsController],
  providers: [AuctionService, BidPaymentService, AuctionFulfillmentService, BidConcurrencyService, CloseAuctionItemService],
  exports: [AuctionService, BidConcurrencyService, CloseAuctionItemService],
})
export class AuctionModule {}
