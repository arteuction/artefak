import { Module } from '@nestjs/common';
import { SellNowController } from './sell-now.controller';
import { SellNowService } from './sell-now.service';
import { UnpaidSaleService } from './unpaid-sale.service';

@Module({
  controllers: [SellNowController],
  providers: [SellNowService, UnpaidSaleService],
  exports: [SellNowService],
})
export class SellNowModule {}
