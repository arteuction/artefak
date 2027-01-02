import { Controller, Get, Post, Param, Body, ParseIntPipe, UseGuards, HttpCode } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { CurrentUser } from '../auth/current-user.decorator';
import type { AuthenticatedUser } from '../auth/auth.types';
import { ReserveService, type CounterOfferDto } from './reserve.service';

@ApiTags('reserves')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('reserves')
export class ReserveController {
  constructor(private readonly reserveService: ReserveService) {}

  @Get(':reserve')
  @ApiOperation({ summary: 'Get reserve by ID (consignor or staff)' })
  getOne(@Param('reserve', ParseIntPipe) reserve: number, @CurrentUser() user: AuthenticatedUser) {
    return this.reserveService.getReserve(reserve, user);
  }

  @Post(':reserve/waive')
  @HttpCode(200)
  @ApiOperation({ summary: 'Waive reserve (sell at highest bid)' })
  waive(@Param('reserve', ParseIntPipe) reserve: number, @CurrentUser() user: AuthenticatedUser, @Body() body?: { notes?: string }) {
    return this.reserveService.waive(reserve, user, body?.notes);
  }

  @Post(':reserve/decline')
  @HttpCode(200)
  @ApiOperation({ summary: 'Decline the highest bid (keep the lot)' })
  decline(@Param('reserve', ParseIntPipe) reserve: number, @CurrentUser() user: AuthenticatedUser) {
    return this.reserveService.decline(reserve, user);
  }

  @Post(':reserve/counter-offer')
  @HttpCode(200)
  @ApiOperation({ summary: 'Make counter-offer after reserve not met' })
  counterOffer(@Param('reserve', ParseIntPipe) reserve: number, @CurrentUser() user: AuthenticatedUser, @Body() body: CounterOfferDto) {
    return this.reserveService.counterOffer(reserve, user, body);
  }
}
