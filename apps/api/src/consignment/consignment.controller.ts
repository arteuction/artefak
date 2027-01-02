import { Controller, Get, Post, Param, Body, Query, ParseIntPipe, UseGuards, HttpCode } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { PerMinute } from '../common/rate-limit';
import { CurrentUser } from '../auth/current-user.decorator';
import { AuthenticatedUser } from '../auth/auth.types';
import { ConsignmentService } from './consignment.service';

@ApiTags('consignments')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('consignments')
export class ConsignmentController {
  constructor(private readonly consignmentService: ConsignmentService) {}

  @Get()
  @ApiOperation({ summary: 'List consignments (own, those of a gallery for its staff, or all for admin/operator) and the steps that the caller may take; filter: status' })
  list(@CurrentUser() user: AuthenticatedUser, @Query() query: Record<string, unknown>) {
    return this.consignmentService.listConsignments(user.id, user.role, query);
  }

  @Get(':consignment')
  @ApiOperation({ summary: 'Get consignment by ID' })
  getOne(
    @Param('consignment', ParseIntPipe) consignment: number,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.consignmentService.getConsignment(consignment, user.id, user.role);
  }

  @Post()
  @PerMinute(20)
  @HttpCode(201)
  @ApiOperation({ summary: 'Create a consignment' })
  create(
    @CurrentUser() user: AuthenticatedUser,
    @Body() body: Record<string, unknown>,
  ) {
    return this.consignmentService.createConsignment(user, body);
  }

  @Post(':consignment/activate')
  @HttpCode(200)
  @ApiOperation({ summary: 'Activate consignment' })
  activate(@Param('consignment', ParseIntPipe) id: number, @CurrentUser() user: AuthenticatedUser) {
    return this.consignmentService.activate(id, user);
  }

  @Post(':consignment/approve')
  @HttpCode(200)
  @ApiOperation({ summary: 'Approve consignment' })
  approve(@Param('consignment', ParseIntPipe) id: number, @CurrentUser() user: AuthenticatedUser) {
    return this.consignmentService.approve(id, user);
  }

  @Post(':consignment/request-changes')
  @HttpCode(200)
  @ApiOperation({ summary: 'Request changes on consignment' })
  requestChanges(
    @Param('consignment', ParseIntPipe) id: number,
    @CurrentUser() user: AuthenticatedUser,
    @Body() body: Record<string, unknown>,
  ) {
    return this.consignmentService.requestChanges(id, user, body);
  }

  @Post(':consignment/create-lot')
  @HttpCode(201)
  @ApiOperation({ summary: 'Create art lot from consignment' })
  createLot(
    @Param('consignment', ParseIntPipe) id: number,
    @CurrentUser() user: AuthenticatedUser,
    @Body() body: Record<string, unknown>,
  ) {
    return this.consignmentService.createLot(id, user, body);
  }

  @Post(':consignment/terminate')
  @HttpCode(200)
  @ApiOperation({ summary: 'Terminate consignment' })
  terminate(@Param('consignment', ParseIntPipe) id: number, @CurrentUser() user: AuthenticatedUser) {
    return this.consignmentService.terminate(id, user);
  }
}
