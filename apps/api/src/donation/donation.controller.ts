import { Body, Controller, Get, HttpCode, Param, ParseIntPipe, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthenticatedUser } from '../auth/auth.types';
import { CurrentUser } from '../auth/current-user.decorator';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { DonationService } from './donation.service';

@ApiTags('donations')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('donations')
export class DonationController {
  constructor(private readonly donationService: DonationService) {}

  @Get()
  @ApiOperation({ summary: 'The donations of the caller, or all for an admin; filters: status, donation_recipient_id' })
  list(@CurrentUser() user: AuthenticatedUser, @Query() query: Record<string, unknown>) {
    return this.donationService.listDonations(user.id, user.role, query);
  }

  @Get(['tax-receipt', 'tax-receipt/:year']) // two addresses: this router does not know optional parameters
  @ApiOperation({ summary: 'The confirmed donations of a year, or of this year' })
  taxReceipt(@CurrentUser() user: AuthenticatedUser, @Param('year') year?: string) {
    return this.donationService.taxReceipt(user.id, year);
  }

  @Get(':donation')
  @ApiOperation({ summary: 'Get donation by ID' })
  getOne(@Param('donation', ParseIntPipe) donation: number, @CurrentUser() user: AuthenticatedUser) {
    return this.donationService.getDonation(donation, user.id, user.role);
  }

  @Post()
  @HttpCode(201)
  @ApiOperation({ summary: 'Make a donation: donation_recipient_id, donated_cents, impact_project_id, source' })
  store(@Body() body: Record<string, unknown>, @CurrentUser() user: AuthenticatedUser) {
    return this.donationService.createDonation(user.id, body);
  }
}
