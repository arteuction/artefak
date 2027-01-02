import { Controller, Get, Post, Patch, Delete, Param, Query, Body, UseGuards, HttpCode } from '@nestjs/common';
import { ApiOperation, ApiTags, ApiBearerAuth } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { OptionalJwtAuthGuard } from '../auth/optional-jwt-auth.guard';
import { CurrentUser } from '../auth/current-user.decorator';
import { AuthenticatedUser } from '../auth/auth.types';
import { CollectionService, CollectionsQuery } from './collection.service';
import { ListQueryPipe } from '../common/list-query';

@ApiTags('collections')
@Controller('collections')
export class CollectionController {
  constructor(private readonly collectionService: CollectionService) {}

  @Get()
  @ApiOperation({ summary: 'List the public collections of everybody. The own ones are under /me/collections' })
  list(@Query(ListQueryPipe) query: CollectionsQuery) {
    return this.collectionService.listPublicCollections(query);
  }

  @Get(':collection')
  @UseGuards(OptionalJwtAuthGuard)
  @ApiOperation({ summary: 'A collection with its artworks: a public one, an unlisted one by its slug, or an own one' })
  show(@Param('collection') collection: string, @CurrentUser() user: AuthenticatedUser | null) {
    return this.collectionService.getCollection(collection, user);
  }

  @Get(':collection/artworks')
  @UseGuards(OptionalJwtAuthGuard)
  @ApiOperation({ summary: 'The artworks of a collection' })
  artworks(@Param('collection') collection: string, @CurrentUser() user: AuthenticatedUser | null) {
    return this.collectionService.getCollectionArtworks(collection, user);
  }

  @Post()
  @HttpCode(201)
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Create a collection: title, description, visibility (private unless sent)' })
  store(@CurrentUser() user: AuthenticatedUser, @Body() body: Record<string, unknown>) {
    return this.collectionService.createCollection(user.id, body);
  }

  @Patch(':collection')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Update a collection' })
  update(@Param('collection') collection: string, @CurrentUser() user: AuthenticatedUser, @Body() body: Record<string, unknown>) {
    return this.collectionService.updateCollection(collection, user.id, body);
  }

  @Delete(':collection')
  @HttpCode(200)
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Delete a collection' })
  destroy(@Param('collection') collection: string, @CurrentUser() user: AuthenticatedUser) {
    return this.collectionService.deleteCollection(collection, user.id);
  }

  @Post(':collection/artworks')
  @HttpCode(201)
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Add an artwork: artwork_id, note' })
  addArtwork(@Param('collection') collection: string, @CurrentUser() user: AuthenticatedUser, @Body() body: Record<string, unknown>) {
    return this.collectionService.addArtwork(collection, user.id, body);
  }

  @Delete(':collection/artworks/:artwork')
  @HttpCode(200)
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Remove artwork from collection' })
  removeArtwork(@Param('collection') collection: string, @Param('artwork') artwork: string, @CurrentUser() user: AuthenticatedUser) {
    return this.collectionService.removeArtwork(collection, user.id, artwork);
  }
}
