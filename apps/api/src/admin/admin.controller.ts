import { Controller, Get, Post, Patch, Delete, Param, Body, Query, UseGuards, HttpCode, ParseIntPipe, DefaultValuePipe } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { RolesGuard } from '../auth/roles.guard';
import { Roles } from '../auth/roles.decorator';
import { CurrentUser } from '../auth/current-user.decorator';
import type { AuthenticatedUser } from '../auth/auth.types';
import { notImplemented } from '../common/not-implemented';
import { AdminService } from './admin.service';
import { ArtmetroAdminService } from './artmetro-admin.service';
import { BackOfficeService } from './back-office.service';

type Json = Record<string, any>;

@ApiTags('admin')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('admin', 'operator')
@Controller('admin')
export class AdminController {
  constructor(
    private readonly adminService: AdminService,
    private readonly office: BackOfficeService,
    private readonly artmetro: ArtmetroAdminService,
  ) {}

  // ── Audit log ────────────────────────────────────────────────────────────────

  @Get('audit-log')
  @ApiOperation({ summary: 'List admin audit log' })
  auditLog(@Query() query: Json) { return this.office.auditLog(query); }

  @Get('audit-log/:id')
  @ApiOperation({ summary: 'Get audit log entry' })
  auditLogEntry(@Param('id', ParseIntPipe) id: number) { return this.office.auditEntry(id); }

  // ── Settlements ──────────────────────────────────────────────────────────────

  @Get('settlements')
  @ApiOperation({ summary: 'List settlements' })
  settlements(
    @Query('page', new DefaultValuePipe(1), ParseIntPipe) page = 1,
    @Query('per_page', new DefaultValuePipe(20), ParseIntPipe) perPage = 20,
  ) {
    return this.adminService.listSettlements(page, perPage);
  }

  @Get('settlements/:id')
  @ApiOperation({ summary: 'Get settlement' })
  settlement(@Param('id', ParseIntPipe) id: number) {
    return this.adminService.getSettlement(id);
  }

  @Get('settlements/:id/statement')
  @ApiOperation({ summary: 'Get settlement statement' })
  statement() { return notImplemented('The PDF statement'); }

  // ── Reconciliation ───────────────────────────────────────────────────────────

  @Get('reconciliation-runs') @ApiOperation({ summary: 'List reconciliation runs' })
  reconRuns(@Query() query: Json) { return this.office.reconciliationRuns(query); }

  @Get('reconciliation-runs/:id') @ApiOperation({ summary: 'Get reconciliation run' })
  reconRun(@Param('id', ParseIntPipe) id: number) { return this.office.reconciliationRun(id); }

  @Post('reconciliation-runs') @HttpCode(201) @ApiOperation({ summary: 'Compare our totals of a period with those of Stripe' })
  createReconRun(@CurrentUser() user: AuthenticatedUser, @Body() body: Json) { return this.office.reconcile(user.id, body); }

  @Get('reconciliation-mismatches') @ApiOperation({ summary: 'List mismatches' })
  mismatches(@Query() query: Json) { return this.office.mismatches(query); }

  @Get('reconciliation-mismatches/:id') @ApiOperation({ summary: 'Get mismatch' })
  mismatch(@Param('id', ParseIntPipe) id: number) { return this.office.mismatch(id); }

  @Patch('reconciliation-mismatches/:id') @ApiOperation({ summary: 'Update mismatch' })
  updateMismatch(@Param('id', ParseIntPipe) id: number, @Body() body: Json) { return this.office.updateMismatch(id, body); }

  // ── ArtMetro ─────────────────────────────────────────────────────────────────

  @Post('artmetro/routes') @HttpCode(201) @ApiOperation({ summary: 'Create artmetro route' })
  createRoute(@Body() body: Json) { return this.artmetro.createRoute(body); }

  @Patch('artmetro/routes/:route') @ApiOperation({ summary: 'Update artmetro route' })
  updateRoute(@Param('route', ParseIntPipe) id: number, @Body() body: Json) { return this.artmetro.updateRoute(id, body); }

  @Patch('artmetro/routes/:route/publish') @ApiOperation({ summary: 'Toggle artmetro route publish' })
  toggleRoute(@Param('route', ParseIntPipe) id: number) { return this.artmetro.togglePublish(id); }

  @Post('artmetro/routes/:route/stops') @HttpCode(201) @ApiOperation({ summary: 'Add stop to artmetro route' })
  addStop(@Param('route', ParseIntPipe) id: number, @Body() body: Json) { return this.artmetro.addStop(id, body); }

  @Delete('artmetro/routes/:route/stops/:stop') @HttpCode(204) @ApiOperation({ summary: 'Remove stop from artmetro route' })
  removeStop(@Param('route', ParseIntPipe) id: number, @Param('stop', ParseIntPipe) stopId: number) { return this.artmetro.removeStop(id, stopId); }

  // ── Users ────────────────────────────────────────────────────────────────────

  @Get('users')
  @ApiOperation({ summary: 'List users' })
  users(
    @Query('page', new DefaultValuePipe(1), ParseIntPipe) page = 1,
    @Query('per_page', new DefaultValuePipe(20), ParseIntPipe) perPage = 20,
  ) {
    return this.adminService.listUsers(page, perPage);
  }

  @Get('users/:user')
  @ApiOperation({ summary: 'Get user' })
  user(@Param('user', ParseIntPipe) userId: number) {
    return this.adminService.getUser(userId);
  }

  @Patch('users/:user')
  @ApiOperation({ summary: 'Update user' })
  updateUser(
    @Param('user', ParseIntPipe) userId: number,
    @Body() body: { role?: string; name?: string },
    @CurrentUser() actor: AuthenticatedUser,
  ) {
    return this.adminService.updateUser(userId, body, actor);
  }

  // ── Ledger & refunds ──────────────────────────────────────────────────────────

  @Get('ledger')
  @ApiOperation({ summary: 'List ledger entries' })
  ledger(
    @Query('page', new DefaultValuePipe(1), ParseIntPipe) page = 1,
    @Query('per_page', new DefaultValuePipe(20), ParseIntPipe) perPage = 20,
  ) {
    return this.adminService.listLedger(page, perPage);
  }

  @Get('refunds')
  @ApiOperation({ summary: 'List refunds' })
  refunds(
    @Query('page', new DefaultValuePipe(1), ParseIntPipe) page = 1,
    @Query('per_page', new DefaultValuePipe(20), ParseIntPipe) perPage = 20,
  ) {
    return this.adminService.listRefunds(page, perPage);
  }

  // ── Split profiles ───────────────────────────────────────────────────────────

  @Get('split-profiles') @ApiOperation({ summary: 'List split profiles' })
  splitProfiles(@Query() query: Json) { return this.office.splitProfiles(query); }

  @Post('split-profiles') @HttpCode(201) @ApiOperation({ summary: 'Create split profile version' })
  createSplitProfile(@CurrentUser() user: AuthenticatedUser, @Body() body: Json) { return this.office.createSplitProfile(user.id, body); }

  @Patch('split-profiles/:id/deprecate') @ApiOperation({ summary: 'Deprecate split profile' })
  deprecateSplitProfile(@CurrentUser() user: AuthenticatedUser, @Param('id', ParseIntPipe) id: number) { return this.office.deprecateSplitProfile(user.id, id); }

  // ── Settlement lines ──────────────────────────────────────────────────────────

  @Get('settlement-lines')
  @ApiOperation({ summary: 'List settlement lines' })
  settlementLines(
    @Query('page', new DefaultValuePipe(1), ParseIntPipe) page = 1,
    @Query('per_page', new DefaultValuePipe(20), ParseIntPipe) perPage = 20,
  ) {
    return this.adminService.listSettlementLines(page, perPage);
  }

  @Post('settlement-lines/:id/disburse')
  @HttpCode(200)
  @ApiOperation({ summary: 'Disburse settlement line' })
  disburse(@Param('id', ParseIntPipe) id: number) {
    return this.adminService.disburseSettlementLine(id);
  }

  // ── Books / book categories (not implemented yet) ──────────────────────────────────────────

  @Post('books') @HttpCode(201) @ApiOperation({ summary: 'Create book (admin)' }) createBook() { return notImplemented('Managing the library'); }
  @Patch('books/:book') @ApiOperation({ summary: 'Update book (admin)' }) updateBook() { return notImplemented('Managing the library'); }
  @Post('book-categories') @HttpCode(201) @ApiOperation({ summary: 'Create book category (admin)' }) createBookCategory() { return notImplemented('Managing the library'); }
  @Patch('book-categories/:category') @ApiOperation({ summary: 'Update book category' }) updateBookCategory() { return notImplemented('Managing the library'); }
  @Delete('book-categories/:category') @HttpCode(200) @ApiOperation({ summary: 'Delete book category' }) deleteBookCategory() { return notImplemented('Managing the library'); }
  @Get('books/:book/reviews/pending') @ApiOperation({ summary: 'List pending book reviews' }) pendingReviews() { return notImplemented('Managing the library'); }
  @Patch('books/:book/reviews/:review/approve') @ApiOperation({ summary: 'Approve book review' }) approveReview() { return notImplemented('Managing the library'); }
  @Delete('books/:book/reviews/:review') @HttpCode(200) @ApiOperation({ summary: 'Delete book review' }) deleteReview() { return notImplemented('Managing the library'); }

  // ── Rulesets ─────────────────────────────────────────────────────────────────

  @Get('rulesets') @ApiOperation({ summary: 'List rulesets' })
  rulesets() { return this.office.rulesets(); }

  @Get('rulesets/:ruleset') @ApiOperation({ summary: 'Get ruleset' })
  ruleset(@Param('ruleset', ParseIntPipe) id: number) { return this.office.ruleset(id); }

  @Post('rulesets') @HttpCode(201) @ApiOperation({ summary: 'Create ruleset' })
  createRuleset(@Body() body: Json) { return this.office.createRuleset(body); }

  @Patch('rulesets/:ruleset') @ApiOperation({ summary: 'Update ruleset' })
  updateRuleset(@Param('ruleset', ParseIntPipe) id: number, @Body() body: Json) { return this.office.updateRuleset(id, body); }

  // ── Transfer outbox ───────────────────────────────────────────────────────────

  @Get('transfer-outbox')
  @ApiOperation({ summary: 'List transfer outbox' })
  transferOutbox(
    @Query('page', new DefaultValuePipe(1), ParseIntPipe) page = 1,
    @Query('per_page', new DefaultValuePipe(20), ParseIntPipe) perPage = 20,
  ) {
    return this.adminService.listTransferOutbox(page, perPage);
  }

  @Get('transfer-outbox/:id')
  @ApiOperation({ summary: 'Get transfer outbox item' })
  transferOutboxItem(@Param('id', ParseIntPipe) id: number) {
    return this.adminService.getTransferOutboxItem(id);
  }

  // ── Connected payouts ────────────────────────────────────────────────────────

  @Get('connected-payouts') @ApiOperation({ summary: 'List connected payouts' })
  connectedPayouts(@Query() query: Json) { return this.office.connectedPayouts(query); }

  @Get('connected-payouts/:id') @ApiOperation({ summary: 'Get connected payout' })
  connectedPayout(@Param('id', ParseIntPipe) id: number) { return this.office.connectedPayout(id); }

  // ── Auctions admin ────────────────────────────────────────────────────────────

  @Post('auctions')
  @HttpCode(201)
  @ApiOperation({ summary: 'Create auction (admin)' })
  createAuction(@Body() body: { title: string; slug: string; starts_at: string; ends_at: string; ruleset_id?: number }) {
    return this.adminService.createAuction(body);
  }

  @Patch('auctions/:auction')
  @ApiOperation({ summary: 'Update auction (admin)' })
  updateAuction(
    @Param('auction', ParseIntPipe) auctionId: number,
    @Body() body: { title?: string; starts_at?: string; ends_at?: string },
  ) {
    return this.adminService.updateAuction(auctionId, body);
  }

  @Post('auctions/:auction/items')
  @HttpCode(201)
  @ApiOperation({ summary: 'Add item (art lot) to auction' })
  addAuctionItem(
    @Param('auction', ParseIntPipe) auctionId: number,
    @Body() body: { art_lot_id: number; lot_number: number; bid_increment_cents?: number },
  ) {
    return this.adminService.addAuctionItem(auctionId, body);
  }

  @Delete('auctions/:auction/items/:item')
  @HttpCode(200)
  @ApiOperation({ summary: 'Remove item from auction (pending only)' })
  removeAuctionItem(
    @Param('auction', ParseIntPipe) auctionId: number,
    @Param('item', ParseIntPipe) itemId: number,
  ) {
    return this.adminService.removeAuctionItem(auctionId, itemId);
  }

  @Post('auctions/:auction/publish')
  @HttpCode(200)
  @ApiOperation({ summary: 'Publish auction' })
  publishAuction(@Param('auction', ParseIntPipe) auctionId: number) {
    return this.adminService.publishAuction(auctionId);
  }

  @Post('auctions/:auction/open')
  @HttpCode(200)
  @ApiOperation({ summary: 'Open auction' })
  openAuction(@Param('auction', ParseIntPipe) auctionId: number) {
    return this.adminService.openAuction(auctionId);
  }

  @Post('auctions/:auction/close')
  @HttpCode(200)
  @ApiOperation({ summary: 'Close auction' })
  closeAuction(@Param('auction', ParseIntPipe) auctionId: number) {
    return this.adminService.closeAuction(auctionId);
  }
}
