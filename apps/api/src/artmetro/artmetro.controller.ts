/** Laravel serves these outside /api/v1, as /api/artifacts/… and /api/routes/…. `laravelUrl` in configure-app.ts maps those here. */
import { PerMinute } from '../common/rate-limit';
import { Body, Controller, Get, HttpCode, Param, ParseIntPipe, Patch, Post, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { AuthenticatedUser } from '../auth/auth.types';
import { CurrentUser } from '../auth/current-user.decorator';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { OptionalJwtAuthGuard } from '../auth/optional-jwt-auth.guard';
import { ArtmetroService } from './artmetro.service';

type Json = Record<string, any>;

@ApiTags('artmetro')
@Controller('artmetro')
export class ArtmetroController {
  constructor(private readonly artmetro: ArtmetroService) {}

  @Get('artifacts/:qrToken') @ApiOperation({ summary: 'Get artifact info by QR token' })
  artifact(@Param('qrToken') qrToken: string) { return this.artmetro.artifact(qrToken); }

  @Post('artifacts/:qrToken/scans') @PerMinute(30) @HttpCode(201) @UseGuards(OptionalJwtAuthGuard) @ApiOperation({ summary: 'Record QR scan' })
  scan(@Param('qrToken') qrToken: string, @CurrentUser() user: AuthenticatedUser | null, @Req() req: { ip?: string; headers: Record<string, string | undefined> }, @Body() body?: Json) {
    return this.artmetro.recordScan(qrToken, {
      userId: user?.id ?? null, ip: req.ip, userAgent: req.headers['user-agent'], referrer: req.headers['referer'],
      language: req.headers['accept-language']?.split(/[,;]/)[0].trim(),
    }, body);
  }

  @Post('artifacts/:artifact/visit') @PerMinute(60) @HttpCode(202) @UseGuards(OptionalJwtAuthGuard) @ApiOperation({ summary: 'Record artifact visit' })
  visit(@Param('artifact', ParseIntPipe) id: number, @CurrentUser() user: AuthenticatedUser | null, @Body() body?: Json) {
    return this.artmetro.recordVisit(id, user?.id ?? null, body);
  }

  @Patch('artifacts/:artifact/lot') @UseGuards(JwtAuthGuard) @ApiBearerAuth() @ApiOperation({ summary: 'Link lot to artifact' })
  linkLot(@Param('artifact', ParseIntPipe) id: number, @CurrentUser() user: AuthenticatedUser, @Body() body: Json) { return this.artmetro.linkLot(id, user, body); }

  @Get('routes') @ApiOperation({ summary: 'List published ArtMetro routes' })
  routes() { return this.artmetro.routes(); }

  @Get('routes/:route') @ApiOperation({ summary: 'Get ArtMetro route details' })
  route(@Param('route', ParseIntPipe) id: number) { return this.artmetro.route(id); }
}
