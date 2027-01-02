import { Controller, Get, Res } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import { AuctionService } from './auction/auction.service';

@ApiTags('health')
@Controller('health')
export class HealthController {
  constructor(private readonly auctionService: AuctionService) {}

  /** Monitors and the check of the container look only at the status code. APP_VERSION names the build. */
  @Get()
  @SkipThrottle()
  @ApiOperation({ summary: 'Health check: 503 when the database does not answer' })
  async check(@Res({ passthrough: true }) reply: { status(code: number): unknown }) {
    const health = await this.auctionService.health();
    if (health.status !== 'ok') reply.status(503);
    return { ...health, version: process.env.APP_VERSION ?? '1.0.0' };
  }
}
