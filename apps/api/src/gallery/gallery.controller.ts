import { Controller, Get, Post, Patch, Delete, Param, Query, Body, UseGuards, HttpCode, ParseIntPipe } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { RolesGuard } from '../auth/roles.guard';
import { Roles } from '../auth/roles.decorator';
import { PerMinute } from '../common/rate-limit';
import { CurrentUser } from '../auth/current-user.decorator';
import { AuthenticatedUser } from '../auth/auth.types';
import { GalleryService } from './gallery.service';

@ApiTags('galleries')
@Controller('galleries')
export class GalleryController {
  constructor(private readonly galleryService: GalleryService) {}

  @Get()
  @ApiOperation({ summary: 'List active galleries; filters: status, type' })
  list(@Query() query: Record<string, unknown>) {
    return this.galleryService.listGalleries(query);
  }

  @Get(':gallery')
  @ApiOperation({ summary: 'Get gallery by ID or slug' })
  show(@Param('gallery') gallery: string) {
    return this.galleryService.getGallery(gallery);
  }

  @Get(':gallery/lots')
  @ApiOperation({ summary: 'List art lots for a gallery' })
  lots(@Param('gallery') gallery: string) {
    return this.galleryService.listGalleryLots(gallery);
  }

  @Get(':gallery/profile')
  @ApiOperation({ summary: 'The page of a gallery: venue, staff, lots and exhibitions' })
  profile(@Param('gallery') gallery: string) {
    return this.galleryService.getGalleryProfile(gallery);
  }

  @Get(':gallery/staff')
  @ApiOperation({ summary: 'List gallery staff' })
  staff(@Param('gallery') gallery: string) {
    return this.galleryService.listStaff(gallery);
  }

  @Post()
  @HttpCode(201)
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('admin', 'operator')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Create a gallery' })
  create(@Body() dto: Record<string, unknown>) {
    return this.galleryService.createGallery(dto);
  }

  @Patch(':gallery')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Update a gallery' })
  update(
    @Param('gallery') gallery: string,
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: Record<string, unknown>,
  ) {
    return this.galleryService.updateGallery(gallery, user.id, user.role, dto);
  }

  @Post(':gallery/staff')
  @PerMinute(20)
  @HttpCode(201)
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Add staff to gallery' })
  addStaff(
    @Param('gallery') gallery: string,
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: Record<string, unknown>,
  ) {
    return this.galleryService.addStaff(gallery, user.id, user.role, dto);
  }

  @Post(':gallery/staff/accept')
  @HttpCode(200)
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Agree to the own role in the gallery' })
  acceptRole(@Param('gallery') gallery: string, @CurrentUser() user: AuthenticatedUser) {
    return this.galleryService.acceptRole(gallery, user.id);
  }

  @Patch(':gallery/staff/:staffMember')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Update gallery staff member' })
  updateStaff(
    @Param('gallery') gallery: string,
    @Param('staffMember', ParseIntPipe) staffId: number,
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: Record<string, unknown>,
  ) {
    return this.galleryService.updateStaff(gallery, staffId, user.id, user.role, dto);
  }

  @Delete(':gallery/staff/:user')
  @HttpCode(200)
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Remove staff from gallery' })
  removeStaff(
    @Param('gallery') gallery: string,
    @Param('user', ParseIntPipe) staffUserId: number,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.galleryService.removeStaff(gallery, staffUserId, user.id, user.role);
  }
}

@ApiTags('galleries')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('me/galleries')
export class MyGalleriesController {
  constructor(private readonly galleryService: GalleryService) {}

  @Get()
  @ApiOperation({ summary: 'The galleries at which the signed-in person has a role' })
  list(@CurrentUser() user: AuthenticatedUser) {
    return this.galleryService.myGalleries(user.id);
  }
}
