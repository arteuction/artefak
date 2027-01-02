/**
 * Phase 0.3V — ArtLotService unit tests
 *
 * AL1  listArtLots default pagination
 * AL2  listArtLots with status filter
 * AL3  getArtLot by numeric id — found
 * AL4  getArtLot by numeric id — not found: throws NotFoundException
 *
 * The write methods are tested on MariaDB in art-lot/lots-consignments-disputes-db.spec.ts.
 */

import { jest } from '@jest/globals';
import { Test, TestingModule } from '@nestjs/testing';
import { NotFoundException } from '@nestjs/common';
import { ArtLotService } from './art-lot.service';
import { PrismaService } from '../prisma.service';

const STUB_LOT = {
  id: BigInt(1), slug: 'test-lot', sale_mode: 'auction', status: 'active',
  starting_bid_cents: BigInt(10000), buy_now_price_cents: null,
  currency: 'BGN', estimate_low_cents: null, estimate_high_cents: null,
  published_at: null, closed_at: null, created_at: new Date(),
  artwork_id: BigInt(1), gallery_id: null,
};

const fn = () => jest.fn() as any;
const mockPrisma = {
  art_lots: { findMany: fn(), findFirst: fn(), count: fn() },
  bid: { findMany: fn() },
  sell_now_offers: { findMany: fn() },
  $transaction: fn(),
};

describe('Phase 0.3V — ArtLotService', () => {
  let svc: ArtLotService;

  beforeAll(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [ArtLotService, { provide: PrismaService, useValue: mockPrisma }],
    }).compile();
    svc = module.get(ArtLotService);
  });

  beforeEach(() => { jest.resetAllMocks(); });

  it('AL1: listArtLots default pagination', async () => {
    mockPrisma.$transaction.mockResolvedValueOnce([[STUB_LOT], 1]);
    const result = await svc.listArtLots();
    expect(result.data).toHaveLength(1);
    expect(result.meta.current_page).toBe(1);
    expect(result.meta.per_page).toBe(20);
    expect(result.meta.total).toBe(1);
  });

  it('AL2: listArtLots with status filter', async () => {
    mockPrisma.$transaction.mockResolvedValueOnce([[], 0]);
    const result = await svc.listArtLots({ status: 'draft' });
    expect(result.data).toHaveLength(0);
  });

  it('AL3: getArtLot by numeric id — found', async () => {
    mockPrisma.art_lots.findFirst.mockResolvedValueOnce(STUB_LOT);
    const result = await svc.getArtLot('1');
    expect(result.id).toEqual(BigInt(1));
  });

  it('AL4: getArtLot by numeric id — not found: throws NotFoundException', async () => {
    mockPrisma.art_lots.findFirst.mockResolvedValueOnce(null);
    await expect(svc.getArtLot('999')).rejects.toThrow(NotFoundException);
  });

  it('AL11: getProvenance — found: returns empty provenance array', async () => {
    mockPrisma.art_lots.findFirst.mockResolvedValueOnce(STUB_LOT);
    const result = await svc.getProvenance('1');
    expect(Array.isArray(result)).toBe(true);
  });

  it('AL13: listSellNowOffers — admin: returns all offers', async () => {
    mockPrisma.art_lots.findFirst.mockResolvedValueOnce(STUB_LOT);
    mockPrisma.sell_now_offers.findMany.mockResolvedValueOnce([{ id: BigInt(1) }, { id: BigInt(2) }]);
    const result = await svc.listSellNowOffers('1', 10, 'admin');
    expect(result).toHaveLength(2);
  });

  it('AL14: listSellNowOffers — buyer: filters by buyer_id', async () => {
    mockPrisma.art_lots.findFirst.mockResolvedValueOnce(STUB_LOT);
    mockPrisma.sell_now_offers.findMany.mockResolvedValueOnce([{ id: BigInt(1) }]);
    const result = await svc.listSellNowOffers('1', 10, 'buyer');
    expect(mockPrisma.sell_now_offers.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ buyer_id: BigInt(10) }) })
    );
    expect(result).toHaveLength(1);
  });
});
