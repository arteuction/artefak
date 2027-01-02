import { Controller, Get, Post, Patch, Param, Query, Body, UseGuards, Header, HttpCode, ParseIntPipe } from '@nestjs/common';
import { ApiOperation, ApiTags, ApiBearerAuth } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { OptionalJwtAuthGuard } from '../auth/optional-jwt-auth.guard';
import { RolesGuard } from '../auth/roles.guard';
import { Roles } from '../auth/roles.decorator';
import { CurrentUser } from '../auth/current-user.decorator';
import { AuthenticatedUser } from '../auth/auth.types';
import { notImplemented } from '../common/not-implemented';
import { qrSvg } from '../common/public-urls';
import { PerMinute } from '../common/rate-limit';
import { ArtworkImageService } from './artwork-image.service';
import { ArtworkService, ArtworksQuery } from './artwork.service';
import { IIIF_PRESENTATION, LD_JSON, europeanaEdm, iiifManifest, linkedArt } from './museum-formats';
import { ListQueryPipe } from '../common/list-query';

@ApiTags('artworks')
@Controller('artworks')
export class ArtworkController {
  constructor(
    private readonly artworkService: ArtworkService,
    private readonly images: ArtworkImageService,
  ) {}

  @Get()
  @ApiOperation({ summary: 'List artworks (public, non-deleted)' })
  list(@Query(ListQueryPipe) query: ArtworksQuery) {
    return this.artworkService.listArtworks(query);
  }

  @Get(':artwork')
  @UseGuards(OptionalJwtAuthGuard)
  @ApiOperation({ summary: 'Get artwork by ID or slug' })
  show(@Param('artwork') artwork: string, @CurrentUser() user: AuthenticatedUser | null) {
    return this.artworkService.showArtwork(artwork, user);
  }

  @Get(':artwork/lots')
  @UseGuards(OptionalJwtAuthGuard)
  @ApiOperation({ summary: 'List art lots for an artwork' })
  lots(@Param('artwork') artwork: string, @CurrentUser() user: AuthenticatedUser | null) {
    return this.artworkService.listArtLots(artwork, user);
  }

  @Post()
  @HttpCode(201)
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('artist', 'admin', 'operator')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Create artwork' })
  store(@CurrentUser() user: AuthenticatedUser, @Body() body: Record<string, unknown>) {
    return this.artworkService.createArtwork(user.id, body);
  }

  @Patch(':artwork')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Update artwork' })
  update(@Param('artwork') artwork: string, @CurrentUser() user: AuthenticatedUser, @Body() body: Record<string, unknown>) {
    return this.artworkService.updateArtwork(artwork, user.id, user.role, body);
  }

  @Post(':artwork/submit')
  @HttpCode(200)
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Submit artwork for review' })
  submit(@Param('artwork') artwork: string, @CurrentUser() user: AuthenticatedUser) {
    return this.artworkService.submitArtwork(artwork, user.id, user.role);
  }

  @Post(':artwork/archive')
  @HttpCode(200)
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Take the work off the website; the staff gives a reason' })
  archive(@Param('artwork') artwork: string, @CurrentUser() user: AuthenticatedUser, @Body() body: Record<string, unknown>) {
    return this.artworkService.archiveArtwork(artwork, user, body);
  }

  @Post(':artwork/restore')
  @HttpCode(200)
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Bring back a work that was taken off the website, as a draft' })
  restore(@Param('artwork') artwork: string, @CurrentUser() user: AuthenticatedUser) {
    return this.artworkService.restoreArtwork(artwork, user);
  }

  @Get(':artwork/evidence')
  @UseGuards(OptionalJwtAuthGuard)
  @ApiOperation({ summary: 'List evidence for artwork' })
  listEvidence(@Param('artwork') artwork: string, @CurrentUser() user: AuthenticatedUser | null) {
    return this.artworkService.listEvidence(artwork, user);
  }

  @Post(':artwork/evidence')
  @HttpCode(201)
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Submit evidence for artwork' })
  createEvidence(@Param('artwork') artwork: string, @CurrentUser() user: AuthenticatedUser, @Body() body: Record<string, unknown>) {
    return this.artworkService.createEvidence(artwork, user.id, user.role, body);
  }

  @Get(':artwork/sdg-claims')
  @UseGuards(OptionalJwtAuthGuard)
  @ApiOperation({ summary: 'List SDG claims for artwork' })
  listSdgClaims(@Param('artwork') artwork: string, @CurrentUser() user: AuthenticatedUser | null) {
    return this.artworkService.listSdgClaims(artwork, user);
  }

  @Post(':artwork/sdg-claims')
  @HttpCode(201)
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Create SDG claim for artwork' })
  createSdgClaim(@Param('artwork') artwork: string, @CurrentUser() user: AuthenticatedUser, @Body() body: Record<string, unknown>) {
    return this.artworkService.createSdgClaim(artwork, user.id, user.role, body);
  }

  @Get(':artwork/linked-art')
  @Header('Content-Type', LD_JSON)
  @Header('Access-Control-Allow-Origin', '*')
  @ApiOperation({ summary: 'Get Linked Art JSON-LD for artwork' })
  async linkedArt(@Param('artwork') artwork: string) { return linkedArt(await this.artworkService.getListed(artwork)); }

  @Get(':artwork/edm')
  @Header('Content-Type', LD_JSON)
  @Header('Access-Control-Allow-Origin', '*')
  @ApiOperation({ summary: 'Get Europeana EDM for artwork' })
  async edm(@Param('artwork') artwork: string) { return europeanaEdm(await this.artworkService.getListed(artwork)); }

  /** Laravel has two controllers for the same manifest. */
  @Get([':artwork/iiif/manifest', ':artwork/iiif/manifest2'])
  @Header('Content-Type', IIIF_PRESENTATION)
  @Header('Access-Control-Allow-Origin', '*')
  @ApiOperation({ summary: 'Get IIIF Presentation 3 manifest' })
  async iiifManifest(@Param('artwork') artwork: string) { return iiifManifest(await this.artworkService.getListed(artwork)); }

  // It describes a server that cuts and scales images. There is none, in Laravel either; the manifest links the image itself.
  @Get(':artwork/iiif/info.json')
  @ApiOperation({ summary: 'Not available: there is no IIIF image server' })
  iiifInfo(): never { return notImplemented('The IIIF image service'); }

  @Get(':artwork/rights')
  @UseGuards(OptionalJwtAuthGuard)
  @ApiOperation({ summary: 'Get rights statement for artwork' })
  getRights(@Param('artwork') artwork: string, @CurrentUser() user: AuthenticatedUser | null) { return this.artworkService.getRights(artwork, user); }

  @Patch(':artwork/rights')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Update rights statement for artwork' })
  updateRights(@Param('artwork') artwork: string, @CurrentUser() user: AuthenticatedUser, @Body() body: Record<string, unknown>) {
    return this.artworkService.updateRights(artwork, user.id, user.role, body);
  }

  @Get(':artwork/qr')
  @Header('Content-Type', 'image/svg+xml')
  @ApiOperation({ summary: 'Get QR code for artwork' })
  async qr(@Param('artwork') artwork: string) { return qrSvg(`/artworks/${(await this.artworkService.getListed(artwork)).slug}`); }

  @Get(':artwork/revisions')
  @UseGuards(OptionalJwtAuthGuard)
  @ApiOperation({ summary: 'List revisions for artwork' })
  listRevisions(@Param('artwork') artwork: string, @CurrentUser() user: AuthenticatedUser | null) { return this.artworkService.listRevisions(artwork, user); }

  @Post(':artwork/revisions')
  @HttpCode(201)
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Create revision for artwork' })
  createRevision(@Param('artwork') artwork: string, @CurrentUser() user: AuthenticatedUser, @Body() body: Record<string, unknown>) {
    return this.artworkService.createRevision(artwork, user.id, user.role, body);
  }

  @Post(':artwork/revisions/:revision/activate')
  @HttpCode(200)
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Activate a revision' })
  activateRevision(@Param('artwork') artwork: string, @Param('revision', ParseIntPipe) revision: number, @CurrentUser() user: AuthenticatedUser) {
    return this.artworkService.activateRevision(artwork, revision, user.id, user.role);
  }

  @Get(':artwork/sdg-claims/:claim')
  @UseGuards(OptionalJwtAuthGuard)
  @ApiOperation({ summary: 'Get a single SDG claim' })
  showSdgClaim(@Param('artwork') artwork: string, @Param('claim', ParseIntPipe) claim: number, @CurrentUser() user: AuthenticatedUser | null) {
    return this.artworkService.getSdgClaim(artwork, claim, user);
  }

  @Post(':artwork/sdg-claims/:claim/review')
  @HttpCode(200)
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Decide about an SDG claim: decision (approved or rejected), review_note' })
  reviewSdgClaim(@Param('artwork') artwork: string, @Param('claim', ParseIntPipe) claim: number, @CurrentUser() user: AuthenticatedUser, @Body() body: Record<string, unknown>) {
    return this.artworkService.reviewSdgClaim(artwork, claim, user.id, user.role, body);
  }

  @Get(':artwork/sales-history')
  @UseGuards(OptionalJwtAuthGuard)
  @ApiOperation({ summary: 'Get sales history for artwork' })
  salesHistory(@Param('artwork') artwork: string, @CurrentUser() user: AuthenticatedUser | null) {
    return this.artworkService.getSalesHistory(artwork, user);
  }

  @Post(':artwork/images/presign')
  @HttpCode(200)
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get an address to upload the image of an artwork' })
  presignImage(@Param('artwork') artwork: string, @CurrentUser() user: AuthenticatedUser, @Body() body: { content_type: string; size_bytes: number }) {
    return this.images.presign(artwork, user, body);
  }

  @Post(':artwork/images/confirm')
  @PerMinute(10)
  @HttpCode(200)
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Check the uploaded image and show it' })
  confirmImage(@Param('artwork') artwork: string, @CurrentUser() user: AuthenticatedUser, @Body() body: { key: string }) {
    return this.images.confirm(artwork, user, body);
  }

  @Post(':artwork/images/derivatives')
  @PerMinute(10)
  @HttpCode(200)
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Make the public copies of the image again' })
  generateDerivatives(@Param('artwork') artwork: string, @CurrentUser() user: AuthenticatedUser) {
    return this.images.makeCopies(artwork, user);
  }

  @Get(':artwork/images/url')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get an address of the original image (the artist and staff)' })
  getImageUrl(@Param('artwork') artwork: string, @CurrentUser() user: AuthenticatedUser) {
    return this.images.originalUrl(artwork, user);
  }
}
