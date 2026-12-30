import { Module } from '@nestjs/common';
import { ArtworkController } from './artwork.controller';
import { ArtworkImageService } from './artwork-image.service';
import { ArtworkService } from './artwork.service';

@Module({
  controllers: [ArtworkController],
  providers: [ArtworkService, ArtworkImageService],
  exports: [ArtworkService],
})
export class ArtworkModule {}
