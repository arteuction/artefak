import { Module } from '@nestjs/common';
import { ReserveController } from './reserve.controller';
import { AuctionModule } from '../auction/auction.module';
import { ReserveService } from './reserve.service';

@Module({
  imports: [AuctionModule],
  controllers: [ReserveController],
  providers: [ReserveService],
  exports: [ReserveService],
})
export class ReserveModule {}
