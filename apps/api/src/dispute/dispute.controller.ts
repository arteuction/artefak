import { Controller, Get, Post, Param, Body, Query, ParseIntPipe, UseGuards, HttpCode } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { CurrentUser } from '../auth/current-user.decorator';
import { AuthenticatedUser } from '../auth/auth.types';
import { DisputeService } from './dispute.service';

@ApiTags('disputes')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('disputes')
export class DisputeController {
  constructor(private readonly disputeService: DisputeService) {}

  @Get()
  @ApiOperation({ summary: 'List disputes (own, or all for admin/operator); filters: status, type' })
  list(@CurrentUser() user: AuthenticatedUser, @Query() query: Record<string, unknown>) {
    return this.disputeService.listDisputes(user.id, user.role, query);
  }

  @Get(':dispute')
  @ApiOperation({ summary: 'Get dispute by ID' })
  getOne(
    @Param('dispute', ParseIntPipe) dispute: number,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.disputeService.getDispute(dispute, user.id, user.role);
  }

  @Post()
  @HttpCode(201)
  @ApiOperation({ summary: 'Open a new dispute' })
  create(
    @CurrentUser() user: AuthenticatedUser,
    @Body() body: Record<string, unknown>,
  ) {
    return this.disputeService.createDispute(user.id, body);
  }

  @Post(':dispute/assign')
  @HttpCode(200)
  @ApiOperation({ summary: 'Assign dispute to a user (admin/operator)' })
  assign(
    @Param('dispute', ParseIntPipe) dispute: number,
    @CurrentUser() user: AuthenticatedUser,
    @Body() body: Record<string, unknown>,
  ) {
    return this.disputeService.assignDispute(dispute, user.role, body);
  }

  @Post(':dispute/resolve')
  @HttpCode(200)
  @ApiOperation({ summary: 'Resolve a dispute (admin/operator)' })
  resolve(
    @Param('dispute', ParseIntPipe) dispute: number,
    @CurrentUser() user: AuthenticatedUser,
    @Body() body: Record<string, unknown>,
  ) {
    return this.disputeService.resolveDispute(dispute, user.id, user.role, body);
  }

  @Post(':dispute/evidence')
  @HttpCode(201)
  @ApiOperation({ summary: 'Attach evidence/escalation to dispute (admin/operator)' })
  attachEvidence(
    @Param('dispute', ParseIntPipe) dispute: number,
    @CurrentUser() user: AuthenticatedUser,
    @Body() body: Record<string, unknown>,
  ) {
    return this.disputeService.attachEvidence(dispute, user.id, user.role, body);
  }
}
