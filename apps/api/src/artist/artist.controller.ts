import { Controller, Get, Param, Query, ParseIntPipe, DefaultValuePipe } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { ArtistService, ArtistsQuery } from './artist.service';
import { ListQueryPipe } from '../common/list-query';

@ApiTags('artists')
@Controller('artists')
export class ArtistController {
  constructor(private readonly artistService: ArtistService) {}

  @Get()
  @ApiOperation({ summary: 'List approved artists' })
  list(@Query(ListQueryPipe) query: ArtistsQuery) {
    return this.artistService.listArtists(query);
  }

  @Get(':artist')
  @ApiOperation({ summary: 'Page of an artist: profile, works for sale and last sales' })
  show(@Param('artist') artist: string, @Query('page', new DefaultValuePipe(1), ParseIntPipe) page = 1) {
    return this.artistService.showArtist(artist, page);
  }

  @Get(':artist/artworks')
  @ApiOperation({ summary: "List an artist's artworks" })
  artworks(
    @Param('artist') artist: string,
    @Query('page', new DefaultValuePipe(1), ParseIntPipe) page = 1,
    @Query('per_page', new DefaultValuePipe(20), ParseIntPipe) perPage = 20,
  ) {
    return this.artistService.getArtistArtworks(artist, page, perPage);
  }
}
