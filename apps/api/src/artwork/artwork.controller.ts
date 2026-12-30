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
import { ArtworkService, ArtworksQuery } from './artwork.service';
import { IIIF_PRESENTATION, LD_JSON, europeanaEdm, iiifManifest, linkedArt } from './museum-formats';

@ApiTags('artworks')
@Controller('artworks')
export class ArtworkController {
  constructor(private readonly artworkService: ArtworkService) {}

  @Get()
  @ApiOperation({ summary: 'List artworks (public, non-deleted)' })
  list(@Query() query: ArtworksQuery) {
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
  store(@CurrentUser() user: AuthenticatedUser, @Body() body: { title: string; slug: string; medium?: string; description?: string; year_created?: number; dimensions?: string }) {
    return this.artworkService.createArtwork(user.id, body);
  }

  @Patch(':artwork')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Update artwork' })
  update(@Param('artwork') artwork: string, @CurrentUser() user: AuthenticatedUser, @Body() body: { title?: string; description?: string; dimensions?: string; year_created?: number }) {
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
  createEvidence(@Param('artwork') artwork: string, @CurrentUser() user: AuthenticatedUser, @Body() body: { type: string; issuer?: string; notes?: string }) {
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
  createSdgClaim(@Param('artwork') artwork: string, @CurrentUser() user: AuthenticatedUser, @Body() body: { sdg_number: number; rationale: string }) {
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
  updateRights(@Param('artwork') artwork: string, @CurrentUser() user: AuthenticatedUser, @Body() body: { rights_statement?: string; license_url?: string }) {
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
  createRevision(@Param('artwork') artwork: string, @CurrentUser() user: AuthenticatedUser, @Body() body: { title: string; medium?: string; description?: string; reason?: string }) {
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
  showSdgClaim(@Param('artwork') artwork: string, @Param('claim') claim: string, @CurrentUser() user: AuthenticatedUser | null) {
    return this.artworkService.getSdgClaim(artwork, claim, user);
  }

  @Post(':artwork/sdg-claims/:claim/review')
  @HttpCode(200)
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Review (approve/reject) an SDG claim' })
  reviewSdgClaim(@Param('artwork') artwork: string, @Param('claim') claim: string, @CurrentUser() user: AuthenticatedUser, @Body() body: { approved: boolean; notes?: string }) {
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
  @ApiOperation({ summary: 'Get presigned URL for artwork image upload' })
  presignImage(@Param('artwork') artwork: string, @CurrentUser() user: AuthenticatedUser, @Body() body: { filename: string; content_type: string }) {
    return this.artworkService.presignImage(artwork, user.id, body);
  }

  @Post(':artwork/images/confirm')
  @HttpCode(200)
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Confirm artwork image upload' })
  confirmImage(@Param('artwork') artwork: string, @CurrentUser() user: AuthenticatedUser, @Body() body: { key: string }) {
    return this.artworkService.confirmImage(artwork, user.id, body);
  }

  @Post(':artwork/images/derivatives')
  @HttpCode(200)
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Generate image derivatives for artwork' })
  generateDerivatives(@Param('artwork') artwork: string, @CurrentUser() user: AuthenticatedUser) {
    return this.artworkService.generateDerivatives(artwork, user.id, user.role);
  }

  @Post(':artwork/images/approve')
  @HttpCode(200)
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Approve and activate artwork image (admin/operator only)' })
  approveImage(
    @Param('artwork') artwork: string,
    @CurrentUser() user: AuthenticatedUser,
    @Body() body: { approved_key: string },
  ) {
    return this.artworkService.approveImage(artwork, user.role, body);
  }

  @Get(':artwork/images/url')
  @UseGuards(OptionalJwtAuthGuard)
  @ApiOperation({ summary: 'Get presigned GET URL for approved artwork image' })
  getImageUrl(@Param('artwork') artwork: string, @CurrentUser() user: AuthenticatedUser | null) {
    return this.artworkService.getImageUrl(artwork, user);
  }
}
