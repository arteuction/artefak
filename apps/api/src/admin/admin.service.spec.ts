/**
 * Phase 0.6 — AdminService unit tests
 *
 * AS1  listSettlements — returns paged result
 * AS2  getSettlement — not found: throws NotFoundException
 * AS3  listUsers — returns paged result
 * AS6  disburseSettlementLine — not found: throws NotFoundException
 * AS7  disburseSettlementLine — not pending, or no pending transfer: 422
 * AS8  listLedger — returns paged result
 * AS16 getSettlement — found: returns settlement with lines
 * AS17 listRefunds — returns paged result
 * AS18 getUser — found: returns user
 * AS19 getUser — not found: throws NotFoundException
 * AS21 listTransferOutbox — returns paged result
 * AS22 getTransferOutboxItem — found: returns item
 * AS23 getTransferOutboxItem — not found: throws NotFoundException
 * AS28 listSettlementLines — returns paged result
 * AS29 disburseSettlementLine — releases the pending transfer
 */

import { jest } from '@jest/globals';
import { Test, TestingModule } from '@nestjs/testing';
import { NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { AdminService } from './admin.service';
import { PrismaService } from '../prisma.service';
import { BidGateway } from '../realtime/bid.gateway';

const fn = () => jest.fn() as any;

const mockPrisma = {
  settlements: { findMany: fn(), count: fn(), findUnique: fn() },
  ledger_entries: { findMany: fn(), count: fn() },
  refunds: { findMany: fn(), count: fn() },
  user: { findMany: fn(), count: fn(), findUnique: fn(), update: fn() },
  transfer_outbox: { findMany: fn(), count: fn(), findUnique: fn(), findFirst: fn(), updateMany: fn(), groupBy: fn() },
  settlement_lines: { findMany: fn(), count: fn(), findUnique: fn(), update: fn() },
  admin_audit_log: { findMany: fn(), count: fn() },
  payment_disputes: { count: jest.fn(async () => 0), findMany: jest.fn(async () => []) } as any,
  activity_log: { create: fn() }, $queryRaw: fn(),
  $transaction: fn(),
};

describe('Phase 0.6 — AdminService', () => {
  let svc: AdminService;

  beforeAll(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AdminService,
        { provide: BidGateway, useValue: { disconnectUser: async () => undefined } },
        { provide: PrismaService, useValue: mockPrisma },
      ],
    }).compile();
    svc = module.get(AdminService);
  });

  beforeEach(() => {
    jest.clearAllMocks();
    // A write and its entry in the activity log share a transaction.
    mockPrisma.$transaction.mockImplementation(async (work: any) => work(mockPrisma));
    mockPrisma.$queryRaw.mockResolvedValue([]);
  });

  it('AS1: listSettlements — returns paged result', async () => {
    mockPrisma.settlements.findMany.mockResolvedValueOnce([]);
    mockPrisma.settlements.count.mockResolvedValueOnce(0);
    const result = await svc.listSettlements();
    expect(result).toHaveProperty('data');
    expect(result.meta.total).toBe(0);
  });

  it('AS2: getSettlement — not found: throws NotFoundException', async () => {
    mockPrisma.settlements.findUnique.mockResolvedValueOnce(null);
    await expect(svc.getSettlement(999)).rejects.toThrow(NotFoundException);
  });

  it('AS3: listUsers — returns paged result', async () => {
    mockPrisma.user.findMany.mockResolvedValueOnce([]);
    mockPrisma.user.count.mockResolvedValueOnce(0);
    expect(await svc.listUsers()).toEqual({ data: [], meta: { current_page: 1, last_page: 1, per_page: 25, total: 0 } });
  });

  it('AS6: disburseSettlementLine — not found: throws NotFoundException', async () => {
    mockPrisma.settlement_lines.findUnique.mockResolvedValueOnce(null);
    await expect(svc.disburseSettlementLine(999)).rejects.toThrow(NotFoundException);
  });

  it('AS7: disburseSettlementLine — only a pending line with a pending transfer', async () => {
    mockPrisma.settlement_lines.findUnique.mockResolvedValueOnce({ id: 1n, status: 'transferred' });
    await expect(svc.disburseSettlementLine(1)).rejects.toThrow(UnprocessableEntityException);
    mockPrisma.settlement_lines.findUnique.mockResolvedValueOnce({ id: 1n, status: 'pending', settlements: { stripe_payment_intent_id: 'pi_1' } });
    mockPrisma.transfer_outbox.findFirst.mockResolvedValueOnce(null);
    await expect(svc.disburseSettlementLine(1)).rejects.toThrow(UnprocessableEntityException);
  });

  it('AS8: listLedger — returns paged result', async () => {
    mockPrisma.ledger_entries.findMany.mockResolvedValueOnce([]);
    mockPrisma.ledger_entries.count.mockResolvedValueOnce(0);
    mockPrisma.$queryRaw.mockResolvedValueOnce([]);
    const result = await svc.listLedger();
    expect(result.data).toEqual([]);
  });

  it('AS16: getSettlement — found: returns settlement with lines', async () => {
    const stub = { id: BigInt(1), status: 'completed', settlement_lines: [] };
    mockPrisma.settlements.findUnique.mockResolvedValueOnce(stub);
    const result = await svc.getSettlement(1);
    expect((result as any).id).toEqual(BigInt(1));
  });

  it('AS17: listRefunds — returns paged result', async () => {
    mockPrisma.refunds.findMany.mockResolvedValueOnce([]);
    mockPrisma.refunds.count.mockResolvedValueOnce(0);
    const result = await svc.listRefunds();
    expect(result.data).toEqual([]);
    expect(result.meta.total).toBe(0);
  });

  it('AS18: getUser — found: returns user', async () => {
    mockPrisma.user.findUnique.mockResolvedValueOnce({ id: BigInt(5), email: 'u@test.com', name: 'Test', role: 'buyer', email_verified_at: null, created_at: new Date(), updated_at: new Date() });
    const result = await svc.getUser(5);
    expect((result as any).email).toBe('u@test.com');
  });

  it('AS19: getUser — not found: throws NotFoundException', async () => {
    mockPrisma.user.findUnique.mockResolvedValueOnce(null);
    await expect(svc.getUser(999)).rejects.toThrow(NotFoundException);
  });

  it('AS21: listTransferOutbox — returns paged result', async () => {
    mockPrisma.transfer_outbox.findMany.mockResolvedValueOnce([{ id: BigInt(1) }]);
    mockPrisma.transfer_outbox.count.mockResolvedValueOnce(1);
    mockPrisma.transfer_outbox.groupBy.mockResolvedValueOnce([{ status: 'failed', _count: 1, _sum: { amount_cents: 5 } }]);
    const result = await svc.listTransferOutbox();
    expect(result.data).toHaveLength(1);
    expect(result.meta.total).toBe(1);
    expect(result.summary).toEqual({ failed: { cnt: 1, total_cents: 5 } });
  });

  it('AS22: getTransferOutboxItem — found: returns item', async () => {
    mockPrisma.transfer_outbox.findUnique.mockResolvedValueOnce({ id: 3n, status: 'pending', settlement_lines: { id: 7n, settlement_id: 9n } });
    expect(await svc.getTransferOutboxItem(3)).toEqual({ id: 3n, status: 'pending', settlement_line: { id: 7n, settlement_id: 9n } });
  });

  it('AS23: getTransferOutboxItem — not found: throws NotFoundException', async () => {
    mockPrisma.transfer_outbox.findUnique.mockResolvedValueOnce(null);
    await expect(svc.getTransferOutboxItem(999)).rejects.toThrow(NotFoundException);
  });

  it('AS28: listSettlementLines — returns paged result', async () => {
    mockPrisma.settlement_lines.findMany.mockResolvedValueOnce([{ id: 1n, amount_cents: 4500 }]);
    mockPrisma.settlement_lines.count.mockResolvedValueOnce(1);
    const result = await svc.listSettlementLines();
    expect(result.data).toHaveLength(1);
    expect(result.meta.total).toBe(1);
  });

  it('AS29: disburseSettlementLine — releases the transfer and leaves the line to the cron', async () => {
    mockPrisma.settlement_lines.findUnique.mockResolvedValueOnce({ id: 2n, status: 'pending', settlements: { stripe_payment_intent_id: 'pi_2' } });
    mockPrisma.transfer_outbox.findFirst.mockResolvedValueOnce({ id: 9n });
    mockPrisma.transfer_outbox.updateMany.mockResolvedValueOnce({ count: 1 });
    expect(await svc.disburseSettlementLine(2)).toEqual({ message: 'Transfer queued.', outbox_id: 9, line_id: 2 });
    expect(mockPrisma.settlement_lines.update).not.toHaveBeenCalled();
  });

});
