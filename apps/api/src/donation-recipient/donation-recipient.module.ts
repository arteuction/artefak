import { Module } from '@nestjs/common';
import { DonationRecipientController } from './donation-recipient.controller';
import { DonationRecipientService } from './donation-recipient.service';

@Module({
  controllers: [DonationRecipientController],
  providers: [DonationRecipientService],
  exports: [DonationRecipientService],
})
export class DonationRecipientModule {}
