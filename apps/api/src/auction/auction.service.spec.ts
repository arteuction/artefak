/**
 * Phase 0.3V — AuctionService unit tests
 *
 * AU1  listAuctions default pagination
 * AU2  listAuctions with status filter
 * AU3  getAuction by numeric id — found
 * AU4  getAuction by slug — found
 * AU5  getAuction — not found: throws NotFoundException
 * AU6  health — db connected: returns status ok
 * AU7  getAuctionItem — found
 * AU8  getAuctionItem — item not found: throws NotFoundException
 * AU9  listBidsForItem — returns bids
 * AU13 health — db error: returns status degraded
 * AU19 listBidsForItem — item not found: throws NotFoundException
 */

import { jest } from '@jest/globals';
import { Test, TestingModule } from '@nestjs/testing';
import { NotFoundException } from '@nestjs/common';
import { AuctionService } from './auction.service';
import { PrismaService } from '../prisma.service';

const STUB_AUCTION = {
  id: 1, title: 'Spring Auction', slug: 'spring-auction', status: 'active',
  starts_at: new Date(), ends_at: new Date(), created_at: new Date(),
  ruleset_id: null, venue_id: null,
};

const STUB_ITEM = {
  id: BigInt(1), auction_id: BigInt(1), lot_number: 1, status: 'open', bid_increment_cents: BigInt(700), auction: { auction_rulesets: null },
  art_lots: { id: BigInt(3), artwork_id: BigInt(4), starting_bid_cents: BigInt(5000), estimate_low_cents: null, estimate_high_cents: null, artworks: { id: BigInt(4), title: 'Sea', image_derivatives: null } },
};

const fn = () => jest.fn() as any;
const mockPrisma = {
  auction: { findMany: fn(), findUnique: fn(), findFirst: fn(), count: fn() },
  auctionItem: { findFirst: fn(), findMany: fn(), update: fn() },
  bid: { findMany: fn(), groupBy: fn() },
  $transaction: fn(),
  $queryRaw: fn(),
};

describe('Phase 0.3V — AuctionService', () => {
  let svc: AuctionService;

  beforeAll(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AuctionService,
        { provide: PrismaService, useValue: mockPrisma },
      ],
    }).compile();
    svc = module.get(AuctionService);
  });

  beforeEach(() => { jest.resetAllMocks(); });

  it('AU1: listAuctions default pagination', async () => {
    mockPrisma.$transaction.mockResolvedValueOnce([[STUB_AUCTION], 1]);
    const result = await svc.listAuctions();
    expect(result.data).toHaveLength(1);
    expect(result.meta.total).toBe(1);
  });

  it('AU2: listAuctions with status filter', async () => {
    mockPrisma.$transaction.mockResolvedValueOnce([[], 0]);
    const result = await svc.listAuctions({ status: 'closed' });
    expect(result.meta.total).toBe(0);
  });

  it('AU3: getAuction by numeric id — found', async () => {
    mockPrisma.auction.findUnique.mockResolvedValueOnce(STUB_AUCTION);
    const result = await svc.getAuction('1');
    expect(result.id).toBe(1);
  });

  it('AU4: getAuction by slug — found', async () => {
    // non-numeric: byId=null (no DB call), findFirst by slug
    mockPrisma.auction.findFirst.mockResolvedValueOnce(STUB_AUCTION);
    const result = await svc.getAuction('spring-auction');
    expect(result.slug).toBe('spring-auction');
  });

  it('AU5: getAuction — not found: throws NotFoundException', async () => {
    mockPrisma.auction.findFirst.mockResolvedValueOnce(null);
    await expect(svc.getAuction('missing')).rejects.toThrow(NotFoundException);
  });

  it('AU6: health — db connected: returns status ok', async () => {
    mockPrisma.$queryRaw.mockResolvedValueOnce([{ '1': 1 }]);
    const result = await svc.health();
    expect(result.status).toBe('ok');
    expect(result.db).toBe('connected');
  });

  it('AU7: getAuctionItem — found, with the bids and the next minimum', async () => {
    mockPrisma.auction.findUnique.mockResolvedValueOnce(STUB_AUCTION);
    mockPrisma.auctionItem.findMany.mockResolvedValueOnce([STUB_ITEM]);
    mockPrisma.bid.groupBy.mockResolvedValueOnce([
      { auction_item_id: BigInt(1), status: 'outbid', _max: { amount_cents: BigInt(9000) }, _count: 2 },
      { auction_item_id: BigInt(1), status: 'accepted', _max: { amount_cents: BigInt(8000) }, _count: 1 },
    ]);
    expect(await svc.getAuctionItem('1', 1)).toMatchObject({ id: BigInt(1), current_bid_cents: BigInt(8000), bid_count: 3, next_bid_cents: BigInt(8700) });
  });

  it('AU8: getAuctionItem — item not found: throws NotFoundException', async () => {
    mockPrisma.auction.findUnique.mockResolvedValueOnce(STUB_AUCTION);
    mockPrisma.auctionItem.findMany.mockResolvedValueOnce([]);
    mockPrisma.bid.groupBy.mockResolvedValueOnce([]);
    await expect(svc.getAuctionItem('1', 99)).rejects.toThrow(NotFoundException);
  });

  it('AU9: listBidsForItem — returns bids', async () => {
    mockPrisma.auction.findUnique.mockResolvedValueOnce(STUB_AUCTION);
    mockPrisma.auctionItem.findFirst.mockResolvedValueOnce({ id: BigInt(1), auction_id: 1 });
    mockPrisma.bid.findMany.mockResolvedValueOnce([{ id: BigInt(1), amount_cents: BigInt(5000) }]);
    const result = await svc.listBidsForItem('1', 1);
    expect(result).toHaveLength(1);
  });

  it('AU13: health — db error: returns status degraded', async () => {
    mockPrisma.$queryRaw.mockRejectedValueOnce(new Error('Connection refused'));
    const result = await svc.health();
    expect(result.status).toBe('degraded');
    expect(result.db).toBe('disconnected');
  });

  it('AU19: listBidsForItem — item not found: throws NotFoundException', async () => {
    mockPrisma.auction.findUnique.mockResolvedValueOnce(STUB_AUCTION);
    mockPrisma.auctionItem.findFirst.mockResolvedValueOnce(null);
    await expect(svc.listBidsForItem('1', 999)).rejects.toThrow(NotFoundException);
  });

});
