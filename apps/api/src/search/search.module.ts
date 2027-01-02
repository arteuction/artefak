import { Module } from '@nestjs/common';
import { ArtworkModule } from '../artwork/artwork.module';
import { SearchController } from './search.controller';
import { SearchService } from './search.service';

@Module({
  imports: [ArtworkModule],
  controllers: [SearchController],
  providers: [SearchService],
})
export class SearchModule {}
