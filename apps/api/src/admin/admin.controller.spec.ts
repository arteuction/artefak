/**
 * Phase 0.3U — AdminController tests
 *
 * AD3   GET    /admin/settlements                           — 200
 * AD4   GET    /admin/settlements/:id                       — 200
 * AD17  GET    /admin/users                                 — 200
 * AD18  GET    /admin/users/:user                           — 200
 * AD19  PATCH  /admin/users/:user                           — 200
 * AD20  GET    /admin/ledger                                — 200
 * AD21  GET    /admin/refunds                               — 200
 * AD25  GET    /admin/settlement-lines                      — 200
 * AD26  POST   /admin/settlement-lines/:id/disburse         — 200
 * AD39  GET    /admin/transfer-outbox                       — 200
 * AD40  GET    /admin/transfer-outbox/:id                   — 200
 * AD43  POST   /admin/auctions                              — 201
 * AD44  PATCH  /admin/auctions/:auction                     — 200
 * AD45  POST   /admin/auctions/:auction/items               — 201
 * AD46  DELETE /admin/auctions/:auction/items/:item         — 200
 * AD47  POST   /admin/auctions/:auction/publish             — 200
 * AD48  POST   /admin/auctions/:auction/open                — 200
 * AD49  POST   /admin/auctions/:auction/close               — 200
 */

import { jest } from '@jest/globals';
import { Test, TestingModule } from '@nestjs/testing';
import { NestFastifyApplication, FastifyAdapter } from '@nestjs/platform-fastify';
import { INestApplication } from '@nestjs/common';
import { AdminController } from './admin.controller';
import { AdminService } from './admin.service';
import { ArtmetroAdminService } from './artmetro-admin.service';
import { BackOfficeService } from './back-office.service';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { RolesGuard } from '../auth/roles.guard';

const token = 'Bearer test';
const mockJwtGuard = { canActivate: (ctx: any) => { ctx.switchToHttp().getRequest().user = { id: 7, role: 'admin' }; return true; } };
const mockRolesGuard = { canActivate: () => true };

const paged = (data: unknown[] = []) => ({ data, meta: { total: 0, current_page: 1, last_page: 1, per_page: 20 } });

const STUB_AUCTION = { id: 1, title: 'Test Auction', slug: 'test-auction', status: 'draft', starts_at: '2027-01-01T00:00:00Z', ends_at: '2027-01-07T00:00:00Z' };
const STUB_ITEM = { id: 10, auction_id: 1, art_lot_id: 5, lot_number: 1, status: 'pending' };
const STUB_SETTLEMENT = { id: 1, status: 'pending', total_cents: 100000, currency: 'EUR' };
const STUB_USER = { id: 1, email: 'user@example.com', role: 'buyer', status: 'active' };

const mockAdminService = {
  listSettlements: jest.fn() as any,
  getSettlement: jest.fn() as any,
  settlementStatement: jest.fn() as any,
  listUsers: jest.fn() as any,
  getUser: jest.fn() as any,
  updateUser: jest.fn() as any,
  listLedger: jest.fn() as any,
  listRefunds: jest.fn() as any,
  listSettlementLines: jest.fn() as any,
  disburseSettlementLine: jest.fn() as any,
  listTransferOutbox: jest.fn() as any,
  getTransferOutboxItem: jest.fn() as any,
  createAuction: jest.fn() as any,
  updateAuction: jest.fn() as any,
  addAuctionItem: jest.fn() as any,
  removeAuctionItem: jest.fn() as any,
  publishAuction: jest.fn() as any,
  openAuction: jest.fn() as any,
  closeAuction: jest.fn() as any,
};

/** Answers any method with its name and arguments, so a test sees which one a route calls. */
const recorder = new Proxy({}, {
  get: (_target, name) => (typeof name !== 'string' || name === 'then' || name.startsWith('on') || name.startsWith('before'))
    ? undefined : (...args: unknown[]) => ({ method: name, args }),
});

describe('Phase 0.3U — AdminController', () => {
  let app: INestApplication;

  beforeAll(async () => {
    mockAdminService.listSettlements.mockResolvedValue(paged());
    mockAdminService.getSettlement.mockResolvedValue(STUB_SETTLEMENT);
    mockAdminService.listUsers.mockResolvedValue(paged());
    mockAdminService.getUser.mockResolvedValue(STUB_USER);
    mockAdminService.updateUser.mockResolvedValue({ ...STUB_USER, role: 'operator' });
    mockAdminService.listLedger.mockResolvedValue(paged());
    mockAdminService.listRefunds.mockResolvedValue(paged());
    mockAdminService.listSettlementLines.mockResolvedValue(paged());
    mockAdminService.disburseSettlementLine.mockResolvedValue({ id: 1, status: 'disbursed' });
    mockAdminService.listTransferOutbox.mockResolvedValue(paged());
    mockAdminService.getTransferOutboxItem.mockResolvedValue({ id: 1, status: 'pending' });
    mockAdminService.createAuction.mockResolvedValue(STUB_AUCTION);
    mockAdminService.updateAuction.mockResolvedValue({ ...STUB_AUCTION, title: 'Updated' });
    mockAdminService.addAuctionItem.mockResolvedValue(STUB_ITEM);
    mockAdminService.removeAuctionItem.mockResolvedValue({ deleted: true });
    mockAdminService.publishAuction.mockResolvedValue({ ...STUB_AUCTION, status: 'published' });
    mockAdminService.openAuction.mockResolvedValue({ ...STUB_AUCTION, status: 'live' });
    mockAdminService.closeAuction.mockResolvedValue({ ...STUB_AUCTION, status: 'closed' });

    const module: TestingModule = await Test.createTestingModule({
      controllers: [AdminController],
      providers: [
        { provide: AdminService, useValue: mockAdminService },
        { provide: BackOfficeService, useValue: recorder }, { provide: ArtmetroAdminService, useValue: recorder },
      ],
    })
      .overrideGuard(JwtAuthGuard).useValue(mockJwtGuard)
      .overrideGuard(RolesGuard).useValue(mockRolesGuard)
      .compile();

    app = module.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
    app.setGlobalPrefix('api/v1');
    await app.init();
    await (app as NestFastifyApplication).getHttpAdapter().getInstance().ready();
  });

  afterAll(async () => { await app.close(); });

  const inject = (method: string, url: string, payload?: object) =>
    (app as NestFastifyApplication).inject({ method, url: `/api/v1/admin/${url}`, headers: { authorization: token }, payload });

  // ── Audit log ─────────────────────────────────────────────────────────────────
  // ── Settlements ───────────────────────────────────────────────────────────────
  it('AD3: GET /admin/settlements returns 200', async () => {
    const res = await inject('GET', 'settlements');
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.payload)).toHaveProperty('data');
  });
  it('AD4: GET /admin/settlements/:id returns 200', async () => {
    const res = await inject('GET', 'settlements/1');
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.payload)).toHaveProperty('status');
  });
  // ── Reconciliation ────────────────────────────────────────────────────────────
  // ── Artmetro ──────────────────────────────────────────────────────────────────
  // ── Users ─────────────────────────────────────────────────────────────────────
  it('AD17: GET /admin/users returns 200', async () => {
    const res = await inject('GET', 'users');
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.payload)).toHaveProperty('data');
  });
  it('AD18: GET /admin/users/:user returns 200', async () => {
    const res = await inject('GET', 'users/1');
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.payload)).toHaveProperty('email');
  });
  it('AD19: PATCH /admin/users/:user returns 200', async () => {
    const res = await inject('PATCH', 'users/1', { role: 'operator' });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.payload)).toHaveProperty('role');
  });

  // ── Ledger & Finance ──────────────────────────────────────────────────────────
  it('AD20: GET /admin/ledger returns 200', async () => {
    const res = await inject('GET', 'ledger');
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.payload)).toHaveProperty('data');
  });
  it('AD21: GET /admin/refunds returns 200', async () => {
    const res = await inject('GET', 'refunds');
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.payload)).toHaveProperty('data');
  });
  it('AD25: GET /admin/settlement-lines returns 200', async () => {
    const res = await inject('GET', 'settlement-lines');
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.payload)).toHaveProperty('data');
  });
  it('AD26: POST /admin/settlement-lines/:id/disburse returns 200', async () => {
    const res = await inject('POST', 'settlement-lines/1/disburse', {});
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.payload)).toHaveProperty('status', 'disbursed');
  });

  // ── Books ─────────────────────────────────────────────────────────────────────
  // ── Rulesets ──────────────────────────────────────────────────────────────────
  // ── Transfer Outbox ───────────────────────────────────────────────────────────
  it('AD39: GET /admin/transfer-outbox returns 200', async () => {
    const res = await inject('GET', 'transfer-outbox');
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.payload)).toHaveProperty('data');
  });
  it('AD40: GET /admin/transfer-outbox/:id returns 200', async () => {
    const res = await inject('GET', 'transfer-outbox/1');
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.payload)).toHaveProperty('status');
  });

  // ── Connected Payouts ─────────────────────────────────────────────────────────
  // ── Auctions ──────────────────────────────────────────────────────────────────
  it('AD43: POST /admin/auctions returns 201', async () => {
    const res = await inject('POST', 'auctions', { title: 'Test', slug: 'test', starts_at: '2027-01-01T00:00:00Z', ends_at: '2027-01-07T00:00:00Z' });
    expect(res.statusCode).toBe(201);
    expect(JSON.parse(res.payload)).toHaveProperty('status', 'draft');
  });
  it('AD44: PATCH /admin/auctions/:auction returns 200', async () => {
    const res = await inject('PATCH', 'auctions/1', { title: 'Updated' });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.payload)).toHaveProperty('title', 'Updated');
  });
  it('AD45: POST /admin/auctions/:auction/items returns 201', async () => {
    const res = await inject('POST', 'auctions/1/items', { art_lot_id: 5, lot_number: 1 });
    expect(res.statusCode).toBe(201);
    expect(JSON.parse(res.payload)).toHaveProperty('auction_id', 1);
  });
  it('AD46: DELETE /admin/auctions/:auction/items/:item returns 200', async () => {
    const res = await inject('DELETE', 'auctions/1/items/10');
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.payload)).toHaveProperty('deleted', true);
  });
  it('AD47: POST /admin/auctions/:auction/publish returns 200', async () => {
    const res = await inject('POST', 'auctions/1/publish', {});
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.payload)).toHaveProperty('status', 'published');
  });
  it('AD48: POST /admin/auctions/:auction/open returns 200', async () => {
    const res = await inject('POST', 'auctions/1/open', {});
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.payload)).toHaveProperty('status', 'live');
  });
  it('AD49: POST /admin/auctions/:auction/close returns 200', async () => {
    const res = await inject('POST', 'auctions/1/close', {});
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.payload)).toHaveProperty('status', 'closed');
  });

  it.each([
    ['GET', 'audit-log?action=x', 'auditLog', [{ action: 'x' }]],
    ['GET', 'audit-log/3', 'auditEntry', [3]],
    ['GET', 'reconciliation-runs', 'reconciliationRuns', [{}]],
    ['GET', 'reconciliation-runs/3', 'reconciliationRun', [3]],
    ['POST', 'reconciliation-runs', 'reconcile', [7, { a: 1 }]],
    ['GET', 'reconciliation-mismatches', 'mismatches', [{}]],
    ['GET', 'reconciliation-mismatches/3', 'mismatch', [3]],
    ['PATCH', 'reconciliation-mismatches/3', 'updateMismatch', [3, { a: 1 }]],
    ['POST', 'artmetro/routes', 'createRoute', [{ a: 1 }]],
    ['PATCH', 'artmetro/routes/3', 'updateRoute', [3, { a: 1 }]],
    ['PATCH', 'artmetro/routes/3/publish', 'togglePublish', [3]],
    ['POST', 'artmetro/routes/3/stops', 'addStop', [3, { a: 1 }]],
    ['GET', 'split-profiles', 'splitProfiles', [{}]],
    ['POST', 'split-profiles', 'createSplitProfile', [7, { a: 1 }]],
    ['PATCH', 'split-profiles/3/deprecate', 'deprecateSplitProfile', [7, 3]],
    ['GET', 'rulesets', 'rulesets', []],
    ['GET', 'rulesets/3', 'ruleset', [3]],
    ['POST', 'rulesets', 'createRuleset', [{ a: 1 }]],
    ['PATCH', 'rulesets/3', 'updateRuleset', [3, { a: 1 }]],
    ['GET', 'connected-payouts', 'connectedPayouts', [{}]],
    ['GET', 'connected-payouts/3', 'connectedPayout', [3]],
  ])('%s %s calls %s', async (method, url, name, args) => {
    const res = await inject(method, url, method === 'GET' ? undefined : { a: 1 });
    expect(res.statusCode).toBe(method === 'POST' ? 201 : 200);
    expect(res.json()).toEqual({ method: name, args });
  });

  it('removing a stop answers 204', async () => {
    expect((await inject('DELETE', 'artmetro/routes/3/stops/4')).statusCode).toBe(204);
  });

  it('GET settlements/7/statement downloads a PDF that nobody may keep', async () => {
    mockAdminService.settlementStatement.mockResolvedValueOnce({ name: 'settlement-pi_1".pdf', pdf: Buffer.from('%PDF-1.3') });
    const res = await inject('GET', 'settlements/7/statement');
    expect([res.statusCode, res.headers['content-type'], res.headers['cache-control'], res.headers['content-disposition'], res.payload])
      .toEqual([200, 'application/pdf', 'private, no-store', 'attachment; filename="settlement-pi_1_.pdf"', '%PDF-1.3']);
    expect(mockAdminService.settlementStatement).toHaveBeenCalledWith(7);
  });
});
