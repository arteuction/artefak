/**
 * Phase 0.3V — OpsService unit tests
 *
 * OP1  summary — counts pending/failed events and open reserves via $transaction
 * OP2  pendingDomainEvents — queries domain_events where status=pending
 * OP3  failedOutbox — queries transfer_outbox where status=failed
 * OP4  openReserves — queries reserves where status = not_reached
 * OP5  retryTransfer — failed row: pending with a new key
 * OP6  retryTransfer — 404 when missing, 422 when not failed
 */

import { jest } from '@jest/globals';
import { Test, TestingModule } from '@nestjs/testing';
import { OpsService } from './ops.service';
import { PrismaService } from '../prisma.service';

const fn = () => jest.fn() as any;
const mockPrisma = {
  domain_events: { findMany: fn(), findFirst: fn(), count: fn(), update: fn() },
  transfer_outbox: { findMany: fn(), findUnique: fn(), updateMany: fn(), count: fn() },
  transfer_reversal_orders: { findUnique: fn(), updateMany: fn() },
  reserves: { findMany: fn(), count: fn() },
  consignments: { count: fn() },
  donor_fiscal_years: { findMany: fn() },
  $transaction: fn(),
};

describe('Phase 0.3V — OpsService', () => {
  let svc: OpsService;

  beforeAll(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [OpsService, { provide: PrismaService, useValue: mockPrisma }],
    }).compile();
    svc = module.get(OpsService);
  });

  beforeEach(() => { jest.clearAllMocks(); });

  it('OP1: summary — counts via $transaction', async () => {
    mockPrisma.$transaction.mockResolvedValueOnce([3, 1, 2, 5, [{ donor_id: 1n }]]);
    const result = await svc.summary();
    expect(mockPrisma.$transaction).toHaveBeenCalledTimes(1);
    expect(result.data.pending_domain_events).toBe(3);
    expect(result.data.failed_outbox).toBe(1);
    expect(result.data).toMatchObject({ open_reserves: 2, active_consignments: 5, fy_incomplete_donors: 1 });
  });

  it('OP2: pendingDomainEvents — queries domain_events status=pending', async () => {
    const row = { id: BigInt(1), event_type: 'ArtworkPublished', aggregate_type: 'artworks', aggregate_id: BigInt(1), status: 'pending', created_at: new Date(), next_attempt_at: null };
    mockPrisma.domain_events.findMany.mockResolvedValueOnce([row]);
    const result = await svc.pendingDomainEvents();
    expect(mockPrisma.domain_events.findMany).toHaveBeenCalledTimes(1);
    const arg = mockPrisma.domain_events.findMany.mock.calls[0][0] as any;
    expect(arg.where.status).toBe('pending');
    expect(result.data).toHaveLength(1);
    expect(result.meta.count).toBe(1);
  });

  it('OP3: failedOutbox — queries transfer_outbox status=failed', async () => {
    mockPrisma.transfer_outbox.findMany.mockResolvedValueOnce([]);
    const result = await svc.failedOutbox();
    const arg = mockPrisma.transfer_outbox.findMany.mock.calls[0][0] as any;
    expect(arg.where.status).toBe('failed');
    expect(result.data).toHaveLength(0);
  });

  it('OP4: openReserves — queries reserves where status = not_reached', async () => {
    const row = { id: BigInt(1), auction_item_id: BigInt(5), reserve_price_cents: BigInt(10000), highest_bid_cents: BigInt(8000), status: 'not_reached', created_at: new Date() };
    mockPrisma.reserves.findMany.mockResolvedValueOnce([row]);
    const result = await svc.openReserves();
    const arg = mockPrisma.reserves.findMany.mock.calls[0][0] as any;
    expect(arg.where.status).toBe('not_reached');
    expect(result.data).toHaveLength(1);
  });

  it('OP5: retryTransfer — failed row: pending again with a new idempotency key', async () => {
    mockPrisma.transfer_outbox.findUnique.mockResolvedValueOnce({ id: 1n, status: 'failed', attempt: 5, external_ref: 'to-1-1', stripe_idempotency_key: 'k' });
    mockPrisma.transfer_outbox.updateMany.mockResolvedValueOnce({ count: 1 });
    await svc.retryTransfer(1);
    const arg = mockPrisma.transfer_outbox.updateMany.mock.calls[0][0] as any;
    expect(arg.where).toEqual({ id: 1n, status: 'failed' });
    expect(arg.data).toMatchObject({ status: 'pending', stripe_idempotency_key: expect.stringMatching(/^k_retry_\d+$/) });
    expect(arg.data).not.toHaveProperty('external_ref');
  });

  it('OP5b: retryTransfer — a row tried without a mark needs a person who has looked in Stripe', async () => {
    const row = { id: 1n, status: 'failed', attempt: 5, external_ref: null, stripe_transfer_id: null, stripe_account_id: 'acct_1', amount_cents: 4500, currency: 'EUR', stripe_idempotency_key: 'k' };
    mockPrisma.transfer_outbox.findUnique.mockResolvedValue(row);
    mockPrisma.transfer_outbox.updateMany.mockClear().mockResolvedValueOnce({ count: 1 });
    await expect(svc.retryTransfer(1)).rejects.toThrow('a transfer of EUR 45.00 to acct_1');
    expect(mockPrisma.transfer_outbox.updateMany).not.toHaveBeenCalled();
    await svc.retryTransfer(1, true);
    expect((mockPrisma.transfer_outbox.updateMany.mock.calls[0][0] as any).data).toMatchObject({ status: 'pending', external_ref: expect.stringMatching(/^to-1-\d+$/) });
    mockPrisma.transfer_outbox.findUnique.mockReset();
  });

  it('OP6: retryTransfer — 404 when missing, 422 when not failed', async () => {
    mockPrisma.transfer_outbox.findUnique.mockResolvedValueOnce(null);
    await expect(svc.retryTransfer(999)).rejects.toThrow('not found');
    mockPrisma.transfer_outbox.findUnique.mockResolvedValueOnce({ id: 1n, status: 'dispatched', stripe_idempotency_key: 'k' });
    mockPrisma.transfer_outbox.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(svc.retryTransfer(1)).rejects.toThrow("only 'failed' rows");
  });

  it('OP7: retryReversal — only a failed one, with a new key each time', async () => {
    const orders = mockPrisma.transfer_reversal_orders;
    orders.findUnique.mockResolvedValueOnce(null);
    await expect(svc.retryReversal(9)).rejects.toThrow('not found');
    orders.findUnique.mockResolvedValueOnce({ id: 3n, status: 'failed', idempotency_key: 'rev_1_retry_1700000000' });
    orders.updateMany.mockResolvedValueOnce({ count: 1 });
    await svc.retryReversal(3);
    expect(orders.updateMany.mock.calls[0][0]).toMatchObject({ where: { id: 3n, status: 'failed' }, data: { status: 'pending', attempt: 0, idempotency_key: expect.stringMatching(/^rev_1_retry_\d{13}$/) } });
    orders.findUnique.mockResolvedValueOnce({ id: 3n, status: 'reversed', idempotency_key: 'k' });
    orders.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(svc.retryReversal(3)).rejects.toThrow("status 'reversed'");
  });
});
