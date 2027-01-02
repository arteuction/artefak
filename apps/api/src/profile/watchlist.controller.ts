import {
  Controller, Get, Post, Delete, Param, Body, ParseIntPipe,
  Query, UseGuards, Req, HttpCode,
} from '@nestjs/common';
import { ApiTags, ApiBearerAuth } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { ProfileService } from './profile.service';

@ApiTags('watchlist')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('watchlist')
export class WatchlistController {
  constructor(private readonly profile: ProfileService) {}

  /** GET /watchlist */
  @Get()
  async list(@Req() req: any, @Query() query: Record<string, unknown>) {
    return this.profile.getWatchlist(req.user.id, query);
  }

  /** POST /watchlist */
  @Post()
  async add(
    @Req() req: any,
    @Body() body: Record<string, unknown>,
  ) {
    return this.profile.addToWatchlist(req.user.id, body);
  }

  /** DELETE /watchlist/:type/:id — by what is watched, as in Laravel */
  @Delete(':type/:id')
  @HttpCode(204)
  async unwatch(@Req() req: any, @Param('type') type: string, @Param('id', ParseIntPipe) id: number) {
    await this.profile.unwatch(req.user.id, type, id);
  }

  /** DELETE /watchlist/:id */
  @Delete(':id')
  async remove(@Req() req: any, @Param('id', ParseIntPipe) id: number) {
    return this.profile.removeFromWatchlist(req.user.id, id);
  }
}
