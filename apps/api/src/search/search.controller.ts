import { Controller, Get, Param, Query } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { ListQueryPipe } from '../common/list-query';
import { SearchService, type SearchQuery } from './search.service';

@ApiTags('search')
@Controller('search')
export class SearchController {
  constructor(private readonly searchService: SearchService) {}

  @Get('artworks')
  @ApiOperation({ summary: 'Search the listed artworks: q, medium, sdg, min_price, max_price (cents), sort (newest, price_asc, price_desc)' })
  searchArtworks(@Query(new ListQueryPipe()) query: SearchQuery) {
    return this.searchService.searchArtworks(query);
  }

  @Get('artworks/:artwork')
  @ApiOperation({ summary: 'A listed artwork, with its description for search engines (schema.org)' })
  showArtwork(@Param('artwork') artwork: string) {
    return this.searchService.getArtwork(artwork);
  }
}
