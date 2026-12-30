/**
 * Phase 0.3U â€” ProfileService unit tests
 *
 * PR1   getGalleryOffers    â€” stub always returns empty paged response
 * PR7   getMyArtworks       â€” delegates with correct pagination
 * PR8   getWonItems         â€” delegates with correct pagination
 * PR9   getUserBids         â€” delegates with correct pagination
 * PR10  removeFromWatchlist â€” entry not found: throws NotFoundException
 * PR11  removeFromWatchlist â€” entry found: deletes and returns { deleted: true }
 * PR12  getWatchlist        â€” returns watchlist entries
 * PR13  addToWatchlist      â€” upserts and returns entry
 * PR14  getUserCollections  â€” returns paged public collections
 * PR15  getUserConsignments â€” returns paged consignments
 */

import { jest } from '@jest/globals';
import { Test, TestingModule } from '@nestjs/testing';
import { NotFoundException } from '@nestjs/common';
import { ProfileService } from './profile.service';
import { PrismaService } from '../prisma.service';

const fn = () => jest.fn() as any;
const mockPrisma = {
  artworks: { findMany: fn(), count: fn(), findUnique: fn() },
  sell_now_offers: { findMany: fn(), count: fn() },
  art_lots: { findUnique: fn() },
  auctionItem: { findMany: fn(), count: fn() },
  bid: { findMany: fn(), count: fn() },
  watchlist: { deleteMany: fn(), upsert: fn(), findMany: fn() },
  collections: { findMany: fn(), count: fn() },
  consignments: { findMany: fn(), count: fn() },
  $transaction: fn(),
};

describe('Phase 0.3U â€” ProfileService', () => {
  let svc: ProfileService;

  beforeAll(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ProfileService,
        { provide: PrismaService, useValue: mockPrisma },
      ],
    }).compile();
    svc = module.get(ProfileService);
  });

  beforeEach(() => { jest.clearAllMocks(); });

  it('PR1: getGalleryOffers â€” returns empty paged response', async () => {
    mockPrisma.sell_now_offers.findMany.mockResolvedValueOnce([]);
    mockPrisma.sell_now_offers.count.mockResolvedValueOnce(0);
    const result = await svc.getGalleryOffers(1);
    expect(result.data).toEqual([]);
    expect(result.meta.total).toBe(0);
  });

  it('PR7: getMyArtworks â€” delegates with correct pagination', async () => {
    mockPrisma.$transaction.mockResolvedValueOnce([[], 0]);
    const result = await svc.getMyArtworks(1, 2, 5);
    expect(result.meta.current_page).toBe(2);
    expect(result.meta.per_page).toBe(5);
    expect(result.meta.total).toBe(0);
  });

  it('PR8: getWonItems â€” delegates with correct pagination', async () => {
    mockPrisma.auctionItem.findMany.mockResolvedValueOnce([]);
    mockPrisma.auctionItem.count.mockResolvedValueOnce(0);
    const result = await svc.getWonItems(1, 1, 10);
    expect(result.meta.current_page).toBe(1);
    expect(result.meta.per_page).toBe(10);
  });

  it('PR9: getUserBids â€” delegates with correct pagination', async () => {
    mockPrisma.$transaction.mockResolvedValueOnce([[], 0]);
    const result = await svc.getUserBids(1, 3, 15);
    expect(result.meta.current_page).toBe(3);
    expect(result.meta.per_page).toBe(15);
  });

  it('PR10: removeFromWatchlist â€” entry not found: throws NotFoundException', async () => {
    mockPrisma.watchlist.deleteMany.mockResolvedValueOnce({ count: 0 });
    await expect(svc.removeFromWatchlist(1, 999)).rejects.toThrow(NotFoundException);
  });

  it('PR11: removeFromWatchlist â€” entry found: deletes and returns { deleted: true }', async () => {
    mockPrisma.watchlist.deleteMany.mockResolvedValueOnce({ count: 1 });
    const result = await svc.removeFromWatchlist(1, 1);
    expect(result.deleted).toBe(true);
    expect(mockPrisma.watchlist.deleteMany).toHaveBeenCalled();
  });

  it('PR12: getWatchlist — returns watchlist entries', async () => {
    mockPrisma.watchlist.findMany.mockResolvedValueOnce([{ id: BigInt(1), subject_type: 'artwork', subject_id: BigInt(5) }]);
    const result = await svc.getWatchlist(10);
    expect(result).toHaveLength(1);
    expect(result[0].subject_type).toBe('artwork');
  });

  it('PR13: addToWatchlist — upserts and returns entry', async () => {
    const entry = { id: BigInt(2), subject_type: 'art_lot', subject_id: BigInt(3), created_at: new Date() };
    mockPrisma.art_lots.findUnique.mockResolvedValueOnce({ id: BigInt(5) });
    mockPrisma.watchlist.upsert.mockResolvedValueOnce(entry);
    const result = await svc.addToWatchlist(10, 'art_lot', 3);
    expect(result.subject_type).toBe('art_lot');
    expect(mockPrisma.watchlist.upsert).toHaveBeenCalled();
  });

  it('PR14: getUserCollections — returns paged public collections', async () => {
    mockPrisma.$transaction.mockResolvedValueOnce([[{ id: BigInt(1), title: 'My Coll', visibility: 'public', _count: { collection_artworks: 2 } }], 1]);
    const result = await svc.getUserCollections(10);
    expect(result.data).toHaveLength(1);
    expect(result.meta.total).toBe(1);
  });

  it('PR15: getUserConsignments — returns paged consignments', async () => {
    mockPrisma.$transaction.mockResolvedValueOnce([[{ id: BigInt(1), status: 'active' }], 1]);
    const result = await svc.getUserConsignments(10);
    expect(result.data).toHaveLength(1);
    expect(result.meta.current_page).toBe(1);
  });
});
