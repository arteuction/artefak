import { Body, Controller, Get, Param, Post, Query, ParseIntPipe, UseGuards } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { Roles } from '../auth/roles.decorator';
import { RolesGuard } from '../auth/roles.guard';
import { CurrentUser } from '../auth/current-user.decorator';
import { AuthenticatedUser } from '../auth/auth.types';
import { OwnershipTransferService } from './ownership-transfer.service';

@ApiTags('ownership-transfers')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('ownership-transfers')
export class OwnershipTransferController {
  constructor(private readonly ownershipTransferService: OwnershipTransferService) {}

  @Get()
  @ApiOperation({ summary: 'The transfers from and to the caller, or all for an admin; filters: art_lot_id, channel' })
  list(@CurrentUser() user: AuthenticatedUser, @Query() query: Record<string, unknown>) {
    return this.ownershipTransferService.listTransfers(user.id, user.role, query);
  }

  @Get(':ownershipTransfer')
  @ApiOperation({ summary: 'Get ownership transfer by ID' })
  getOne(
    @Param('ownershipTransfer', ParseIntPipe) ownershipTransfer: number,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.ownershipTransferService.getTransfer(ownershipTransfer, user.id, user.role);
  }

  @Post(':ownershipTransfer/return')
  @UseGuards(RolesGuard)
  @Roles('admin', 'operator')
  @ApiOperation({ summary: 'The buyer sent the work back after a refund; the seller owns it again' })
  returnWork(@Param('ownershipTransfer', ParseIntPipe) ownershipTransfer: number, @CurrentUser() user: AuthenticatedUser, @Body() body: Record<string, unknown>) {
    return this.ownershipTransferService.returnWork(ownershipTransfer, user.id, body);
  }
}
