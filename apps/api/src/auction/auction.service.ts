import { Injectable, NotFoundException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma.service';
import { imageCopies } from '../artwork/artwork-view';
import { oneOf } from '../common/input';
import { paged } from '../common/paged';
import { automaticBidding, nextBidCents } from './next-bid';

export interface AuctionsQuery {
  status?: string;
  page?: number;
  perPage?: number;
}

/** Where an auction takes place. */
const PLACE = { id: true, name: true, slug: true, address: true, geo_localities: { select: { name: true } } } satisfies Prisma.venuesSelect;
const place = (venue: Prisma.venuesGetPayload<{ select: typeof PLACE }> | null) =>
  venue && { id: venue.id, name: venue.name, slug: venue.slug, address: venue.address, city: venue.geo_localities.name };

const PUBLIC_STATUSES = ['published', 'live', 'closed', 'canceled'] as const;

@Injectable()
export class AuctionService {
  constructor(private readonly prisma: PrismaService) {}

  async listAuctions(query: AuctionsQuery = {}) {
    const { status, page = 1, perPage = 20 } = query;
    const skip = (page - 1) * perPage;

    // As in Laravel: the auctions that are announced or running, the next one first. Drafts are never listed.
    const where = { status: status ? oneOf(status, 'status', PUBLIC_STATUSES) : { in: ['published' as const, 'live' as const] } };

    const [data, total] = await this.prisma.$transaction([
      this.prisma.auction.findMany({
        where,
        orderBy: [{ starts_at: status === 'closed' || status === 'canceled' ? 'desc' : 'asc' }, { id: 'asc' }],
        skip,
        take: perPage,
        include: { venues: { select: PLACE } },
      }),
      this.prisma.auction.count({ where }),
    ]);

    return {
      data: data.map(({ venues, ...auction }) => ({ ...auction, venue: place(venues) })),
      meta: {
        current_page: page,
        last_page: Math.max(1, Math.ceil(total / perPage)),
        per_page: perPage,
        total,
      },
    };
  }

  async getAuction(idOrSlug: string) {
    // Accept numeric ID or slug
    const byId = /^\d+$/.test(idOrSlug)
      ? await this.prisma.auction.findUnique({ where: { id: Number(idOrSlug) } })
      : null;

    const auction = byId ?? await this.prisma.auction.findFirst({ where: { slug: idOrSlug } });

    if (!auction || auction.status === 'draft') throw new NotFoundException(`Auction "${idOrSlug}" not found`);
    return auction;
  }

  /** The auction room: the auction with its lots and their bids. */
  async showAuction(idOrSlug: string) {
    const auction = await this.getAuction(idOrSlug);
    const ruleset = auction.ruleset_id === null ? null : await this.prisma.auction_rulesets.findUnique({
      where: { id: auction.ruleset_id }, select: { proxy_bid_enabled: true, max_bid_policy: true, tie_policy: true },
    });
    const venue = auction.venue_id === null ? null : await this.prisma.venues.findUnique({ where: { id: auction.venue_id }, select: PLACE });
    return {
      ...auction, venue: place(venue), automatic_bidding: automaticBidding(ruleset),
      items: await this.publicItems({ auction_id: auction.id }, auction.currency),
    };
  }

  /** The lots on which the user has bid. Only the user sees the maximum. */
  async myBids(idOrSlug: string, userId: number) {
    const auction = await this.getAuction(idOrSlug);
    const bids = await this.prisma.bid.findMany({
      where: { user_id: BigInt(userId), auction_item: { auction_id: auction.id }, status: { in: ['accepted', 'outbid', 'won'] } },
      select: { auction_item_id: true, status: true, amount_cents: true, max_bids: { select: { ceiling_cents: true, status: true } } },
    });
    const lots = new Map<bigint, { auction_item_id: bigint; leading: boolean; amount_cents: bigint; maximum_cents: bigint | null }>();
    for (const { auction_item_id, status, amount_cents, max_bids: maximum } of bids) {
      const leading = status !== 'outbid'; const other = lots.get(auction_item_id);
      if (leading || !other || (!other.leading && amount_cents > other.amount_cents))
        lots.set(auction_item_id, { auction_item_id, leading, amount_cents, maximum_cents: leading && maximum?.status === 'active' ? maximum.ceiling_cents : null });
    }
    return { data: [...lots.values()] };
  }

  /** What everybody may see of a lot in an auction. The reserve price and the bidders stay secret. */
  private async publicItems(where: Prisma.AuctionItemWhereInput, currency: string) {
    const items = await this.prisma.auctionItem.findMany({
      where, orderBy: [{ lot_number: 'asc' }],
      select: {
        id: true, auction_id: true, lot_number: true, status: true, bid_increment_cents: true,
        auction: { select: { auction_rulesets: { select: { default_bid_increment_cents: true } } } },
        art_lots: { select: {
          id: true, artwork_id: true, starting_bid_cents: true, estimate_low_cents: true, estimate_high_cents: true,
          artworks: { select: { id: true, title: true, slug: true, medium: true, image_derivatives: true, status: true } },
        } },
      },
    });
    const bids = await this.prisma.bid.groupBy({
      by: ['auction_item_id', 'status'], where: { auction_item_id: { in: items.map((item) => item.id) }, status: { in: ['accepted', 'outbid', 'won'] } },
      _max: { amount_cents: true }, _count: true,
    });
    return items.map(({ art_lots: { artworks: { status, ...artwork }, ...lot }, auction, bid_increment_cents, ...item }) => {
      const own = bids.filter((bid) => bid.auction_item_id === item.id);
      const best = own.find((bid) => bid.status !== 'outbid')?._max.amount_cents ?? null;
      return {
        ...item, art_lot_id: lot.id, artwork_id: lot.artwork_id, currency,
        // The result of the auction stays, also for a work that was taken off the website.
        artwork: status === 'archived' ? { id: artwork.id, title: 'A work that is not on the website any more', slug: null, medium: null, image_derivatives: null }
          : { ...artwork, image_derivatives: imageCopies(artwork.image_derivatives) },
        estimate_low_cents: lot.estimate_low_cents, estimate_high_cents: lot.estimate_high_cents,
        starting_bid_cents: lot.starting_bid_cents, current_bid_cents: best, bid_count: own.reduce((sum, bid) => sum + bid._count, 0),
        next_bid_cents: nextBidCents(best, {
          startingBidCents: lot.starting_bid_cents, itemIncrementCents: bid_increment_cents,
          rulesetIncrementCents: auction.auction_rulesets?.default_bid_increment_cents ?? null,
        }),
      };
    });
  }

  async getAuctionItem(auctionIdOrSlug: string, itemId: number) {
    const auction = await this.getAuction(auctionIdOrSlug);

    const [item] = await this.publicItems({ id: BigInt(itemId), auction_id: auction.id }, auction.currency);
    if (!item) throw new NotFoundException(`Auction item ${itemId} not found`);
    return item;
  }

  async listBidsForItem(auctionIdOrSlug: string, itemId: number) {
    const auction = await this.getAuction(auctionIdOrSlug);

    const item = await this.prisma.auctionItem.findFirst({
      where: { id: itemId, auction_id: Number(auction.id) },
    });
    if (!item) throw new NotFoundException(`Auction item ${itemId} not found`);

    return this.prisma.bid.findMany({
      where: { auction_item_id: item.id, status: 'accepted' },
      select: {
        id: true, amount_cents: true, status: true, created_at: true, // not the type: others would learn of an automatic bid
      },
      orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
    });
  }

  /** While the lot is open somebody sees only their own bids, and all of them when it is decided. Never who made them. */
  async getBidHistory(itemId: number, userId: number, query: Record<string, unknown> = {}) {
    const item = await this.prisma.auctionItem.findFirst({ where: { id: BigInt(itemId), auction: { status: { not: 'draft' } } }, select: { id: true, status: true } });
    if (!item) throw new NotFoundException(`Auction item ${itemId} not found`);
    const undecided = item.status === 'open' || item.status === 'pending';
    return paged(this.prisma.bid, {
      where: { auction_item_id: item.id, ...(undecided && { user_id: BigInt(userId) }) },
      select: { id: true, auction_item_id: true, amount_cents: true, status: true, created_at: true }, orderBy: [{ amount_cents: 'desc' }, { id: 'desc' }],
    }, { per_page: 50, ...query });
  }

  async health(): Promise<{ status: string; db: string; timestamp: string }> {
    try {
      await this.prisma.$queryRaw`SELECT 1`;
      return { status: 'ok', db: 'connected', timestamp: new Date().toISOString() };
    } catch {
      return { status: 'degraded', db: 'disconnected', timestamp: new Date().toISOString() };
    }
  }
}
