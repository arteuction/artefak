import {
  Controller, Get, Post, Param, Body, Query,
  DefaultValuePipe, ParseIntPipe, UseGuards, HttpCode,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { CurrentUser } from '../auth/current-user.decorator';
import { AuthenticatedUser } from '../auth/auth.types';
import { ConsignmentService } from './consignment.service';
import type { ConsignmentInput, ConsignmentLotInput } from './consignment.service';

@ApiTags('consignments')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('consignments')
export class ConsignmentController {
  constructor(private readonly consignmentService: ConsignmentService) {}

  @Get()
  @ApiOperation({ summary: 'List consignments (own, or all for admin/operator)' })
  list(
    @CurrentUser() user: AuthenticatedUser,
    @Query('page', new DefaultValuePipe(1), ParseIntPipe) page = 1,
    @Query('per_page', new DefaultValuePipe(20), ParseIntPipe) perPage = 20,
    @Query('status') status?: string,
  ) {
    return this.consignmentService.listConsignments(user.id, user.role, page, perPage, status);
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
  @HttpCode(201)
  @ApiOperation({ summary: 'Create a consignment' })
  create(
    @CurrentUser() user: AuthenticatedUser,
    @Body() body: ConsignmentInput,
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
    @Body() body: { reason: string },
  ) {
    return this.consignmentService.requestChanges(id, user, body?.reason);
  }

  @Post(':consignment/create-lot')
  @HttpCode(201)
  @ApiOperation({ summary: 'Create art lot from consignment' })
  createLot(
    @Param('consignment', ParseIntPipe) id: number,
    @CurrentUser() user: AuthenticatedUser,
    @Body() body: ConsignmentLotInput,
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
