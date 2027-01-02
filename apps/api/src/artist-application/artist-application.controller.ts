import { Controller, Get, Post, Param, Body, Query, ParseIntPipe, UseGuards, HttpCode } from '@nestjs/common';
import { ApiTags, ApiBearerAuth, ApiOperation } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { RolesGuard } from '../auth/roles.guard';
import { Roles } from '../auth/roles.decorator';
import { CurrentUser } from '../auth/current-user.decorator';
import { AuthenticatedUser } from '../auth/auth.types';
import { ArtistApplicationService } from './artist-application.service';

/** `note` as in Laravel. `review_note` was the name here before. */
interface Decision { note?: unknown; review_note?: unknown }

@ApiTags('artist-applications')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('artist-applications')
export class ArtistApplicationController {
  constructor(private readonly artistApplicationService: ArtistApplicationService) {}

  @Get()
  @ApiOperation({ summary: 'List artist applications (admin: all; user: own)' })
  list(@CurrentUser() user: AuthenticatedUser, @Query() query: Record<string, unknown>) {
    return this.artistApplicationService.listApplications(user, query);
  }

  @Get(':application')
  @ApiOperation({ summary: 'Get one artist application' })
  show(@CurrentUser() user: AuthenticatedUser, @Param('application', ParseIntPipe) id: number) {
    return this.artistApplicationService.getApplication(id, user);
  }

  @Post()
  @HttpCode(201)
  @ApiOperation({ summary: 'Submit artist application' })
  store(@CurrentUser() user: AuthenticatedUser, @Body() body: Record<string, unknown>) {
    return this.artistApplicationService.createApplication(user.id, body);
  }

  @Post(':application/approve')
  @UseGuards(RolesGuard)
  @Roles('admin', 'operator')
  @HttpCode(200)
  @ApiOperation({ summary: 'Approve artist application (admin)' })
  approve(@CurrentUser() user: AuthenticatedUser, @Param('application', ParseIntPipe) id: number, @Body() body?: Decision) {
    return this.artistApplicationService.reviewApplication(id, user, 'approved', body?.note ?? body?.review_note);
  }

  @Post(':application/reject')
  @UseGuards(RolesGuard)
  @Roles('admin', 'operator')
  @HttpCode(200)
  @ApiOperation({ summary: 'Reject artist application (admin)' })
  reject(@CurrentUser() user: AuthenticatedUser, @Param('application', ParseIntPipe) id: number, @Body() body?: Decision) {
    return this.artistApplicationService.reviewApplication(id, user, 'rejected', body?.note ?? body?.review_note);
  }
}
