import { Module } from '@nestjs/common';
import { SellNowController } from './sell-now.controller';
import { SellNowService } from './sell-now.service';

@Module({
  controllers: [SellNowController],
  providers: [SellNowService],
  exports: [SellNowService],
})
export class SellNowModule {}
