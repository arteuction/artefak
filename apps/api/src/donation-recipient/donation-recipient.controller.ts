import { Body, Controller, Get, HttpCode, Param, ParseIntPipe, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthenticatedUser } from '../auth/auth.types';
import { CurrentUser } from '../auth/current-user.decorator';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { OptionalJwtAuthGuard } from '../auth/optional-jwt-auth.guard';
import { Roles } from '../auth/roles.decorator';
import { RolesGuard } from '../auth/roles.guard';
import { DonationRecipientService } from './donation-recipient.service';

@ApiTags('donation-recipients')
@Controller('donation-recipients')
export class DonationRecipientController {
  constructor(private readonly donationRecipientService: DonationRecipientService) {}

  @Get()
  @UseGuards(OptionalJwtAuthGuard)
  @ApiOperation({ summary: 'Who can receive a donation. For staff all recipients; filter: status' })
  list(@Query() query: Record<string, unknown>, @CurrentUser() user: AuthenticatedUser | null) {
    return this.donationRecipientService.listRecipients(query, user);
  }

  @Get(':donationRecipient')
  @UseGuards(OptionalJwtAuthGuard)
  @ApiOperation({ summary: 'Get donation recipient by ID' })
  getOne(@Param('donationRecipient', ParseIntPipe) donationRecipient: number, @CurrentUser() user: AuthenticatedUser | null) {
    return this.donationRecipientService.getRecipient(donationRecipient, user);
  }

  @Post()
  @HttpCode(201)
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('admin', 'operator')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Create a recipient: name, eik, legal_type, eligibility_basis, deduction_bps, stripe_account_id, status' })
  store(@Body() body: Record<string, unknown>) {
    return this.donationRecipientService.createRecipient(body);
  }

  @Patch(':donationRecipient')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('admin', 'operator')
  @ApiBearerAuth()
  @HttpCode(200)
  @ApiOperation({ summary: 'Change a recipient: the fields of a new one, except eik' })
  update(@Param('donationRecipient', ParseIntPipe) id: number, @Body() body: Record<string, unknown>) {
    return this.donationRecipientService.updateRecipient(id, body);
  }
}
