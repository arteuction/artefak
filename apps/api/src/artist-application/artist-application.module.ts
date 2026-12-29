import { Module } from '@nestjs/common';
import { ArtistApplicationController } from './artist-application.controller';
import { ArtistApplicationService } from './artist-application.service';

@Module({
  controllers: [ArtistApplicationController],
  providers: [ArtistApplicationService],
})
export class ArtistApplicationModule {}
