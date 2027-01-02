import { Module } from '@nestjs/common';
import { PrismaService } from '../prisma.service';
import { CreateSettlement } from './create-settlement';
import { SettlementService } from './settlement.service';
import { WebhookHandlerService } from './webhook-handler.service';
import { RefundService } from './refund.service';
import { SettleSellNowService } from './settle-sell-now.service';
import { SettleAuctionService } from './settle-auction.service';
import { FinalizeBookPurchaseService } from './finalize-book-purchase.service';
import { ConnectedPayoutService } from './connected-payout.service';
import { StripeWebhookController } from './stripe-webhook.controller';

@Module({
  controllers: [StripeWebhookController],
  providers:   [
    PrismaService, CreateSettlement, SettlementService, WebhookHandlerService, RefundService,
    SettleSellNowService, SettleAuctionService, FinalizeBookPurchaseService, ConnectedPayoutService,
  ],
  exports:     [SettlementService, CreateSettlement, WebhookHandlerService, RefundService],
})
export class SettlementModule {}
