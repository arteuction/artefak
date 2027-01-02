/**
 * Phase 0.3V — DisputeService unit tests
 *
 * DS1  listDisputes — admin sees all
 * DS2  listDisputes — buyer scoped to opened_by
 * DS3  getDispute — found, owner: returns it
 * DS4  getDispute — not found: throws NotFoundException
 * DS5  getDispute — found, different user: throws ForbiddenException
 *
 * The write methods are tested on MariaDB in art-lot/lots-consignments-disputes-db.spec.ts.
 */

import { jest } from '@jest/globals';
import { Test, TestingModule } from '@nestjs/testing';
import { NotFoundException, ForbiddenException } from '@nestjs/common';
import { DisputeService } from './dispute.service';
import { PrismaService } from '../prisma.service';

const STUB = {
  id: BigInt(1), type: 'non_delivery', status: 'open',
  description: 'Item not received', opened_by: BigInt(10),
  art_lot_id: null, auction_item_id: null, sell_now_offer_id: null,
  assigned_to: null, resolved_at: null, created_at: new Date(),
};

const fn = () => jest.fn() as any;
const mockPrisma = {
  disputes: { findMany: fn(), findFirst: fn(), count: fn(), create: fn(), update: fn() },
  dispute_evidence: { findMany: fn() },
  $transaction: fn(),
};

describe('Phase 0.3V — DisputeService', () => {
  let svc: DisputeService;

  beforeAll(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [DisputeService, { provide: PrismaService, useValue: mockPrisma }],
    }).compile();
    svc = module.get(DisputeService);
  });

  beforeEach(() => { jest.resetAllMocks(); });

  it('DS1: listDisputes — admin sees all', async () => {
    mockPrisma.$transaction.mockResolvedValueOnce([[STUB], 1]);
    const result = await svc.listDisputes(1, 'admin');
    expect(result.data).toHaveLength(1);
  });

  it('DS2: listDisputes — buyer scoped to own', async () => {
    mockPrisma.$transaction.mockResolvedValueOnce([[], 0]);
    const result = await svc.listDisputes(99, 'buyer');
    expect(result.meta.total).toBe(0);
  });

  it('DS3: getDispute — owner: returns it', async () => {
    mockPrisma.disputes.findFirst.mockResolvedValueOnce(STUB);
    const result = await svc.getDispute(1, 10, 'buyer');
    expect(result.id).toEqual(BigInt(1));
  });

  it('DS4: getDispute — not found: throws NotFoundException', async () => {
    mockPrisma.disputes.findFirst.mockResolvedValueOnce(null);
    await expect(svc.getDispute(999, 1, 'buyer')).rejects.toThrow(NotFoundException);
  });

  it('DS5: getDispute — different user: throws ForbiddenException', async () => {
    mockPrisma.disputes.findFirst.mockResolvedValueOnce(STUB); // opened_by=10
    await expect(svc.getDispute(1, 99, 'buyer')).rejects.toThrow(ForbiddenException);
  });

});
