import { Injectable, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import type { Auction, Prisma } from '@prisma/client';
import { randomBytes } from 'node:crypto';
import { CloseAuctionItemService } from '../auction/close-auction-item.service';
import { FOR_SALE } from '../art-lot/mark-lot-sold';
import { logged, loggedCreate } from '../common/activity-log';
import { moment, oneOf, optionalText, optionalWhole, text, whole } from '../common/input';
import { containing, paged, searchText } from '../common/paged';
import { slugify } from '../library/book-content.service';
import { PrismaService } from '../prisma.service';
import { appendDomainEvent } from '../settlement/append-domain-event';

type Json = Record<string, unknown>;
type Tx = Prisma.TransactionClient;
const refuse = (message: string): never => { throw new UnprocessableEntityException(message); };

/** Lots that an auction can take: only these can be sold when it closes. */
const AUCTION_MODES = ['auction', 'hybrid'] as const;
/** A bid below the reserve waits for the seller. Until then the lot may still be sold to that bidder. */
const UNDECIDED = { status: 'reserve_not_met', reserves: { is: { status: { in: ['not_reached', 'counter_offered'] } } } } satisfies Prisma.AuctionItemWhereInput;
const person = { select: { id: true, name: true } } as const;

/** Creates and runs auctions: draft → published → live → closed. A person takes each step; only bidding ends by itself. */
@Injectable()
export class AuctionAdminService {
  constructor(private readonly prisma: PrismaService, private readonly closeItem: CloseAuctionItemService) {}

  /** The auction with its lots, their reserve prices and highest bids. Not for visitors. */
  async show(auctionId: number) {
    const auction = await this.prisma.auction.findUnique({
      where: { id: BigInt(auctionId) },
      include: {
        auction_rulesets: { select: { id: true, name: true, reserve_enabled: true, default_bid_increment_cents: true } },
        items: {
          orderBy: { lot_number: 'asc' },
          select: {
            id: true, lot_number: true, status: true, bid_increment_cents: true,
            art_lots: { select: {
              id: true, status: true, starting_bid_cents: true, reserve_price_cents: true, estimate_low_cents: true, estimate_high_cents: true,
              artworks: { select: { id: true, title: true, slug: true, users: person } },
            } },
            bids: { where: { status: { in: ['accepted', 'won'] } }, orderBy: [{ amount_cents: 'desc' }, { id: 'asc' }], take: 1, select: { amount_cents: true } },
            _count: { select: { bids: true } },
          },
        },
      },
    });
    if (!auction) throw new NotFoundException(`Auction ${auctionId} not found`);
    const { auction_rulesets: ruleset, items, ...rest } = auction;
    return { data: { ...rest, ruleset, items: items.map(({ art_lots: { artworks: { users: artist, ...artwork }, ...lot }, bids, _count, ...item }) => ({
      ...item, lot, artwork: { ...artwork, artist }, highest_bid_cents: bids[0]?.amount_cents ?? null, bids: _count.bids,
    })) } };
  }

  /** Lots that can join this auction. */
  async availableLots(auctionId: number, query: Json) {
    const auction = await this.prisma.auction.findUnique({ where: { id: BigInt(auctionId) }, select: { id: true, currency: true } });
    if (!auction) throw new NotFoundException(`Auction ${auctionId} not found`);
    const q = searchText(query);
    const page = await paged(this.prisma.art_lots, {
      where: {
        status: { in: [...FOR_SALE] }, sale_mode: { in: [...AUCTION_MODES] }, currency: auction.currency,
        auction_items: { none: { OR: [{ auction_id: auction.id }, { status: { in: ['pending', 'open'] } }] } },
        ...(q && { artworks: { OR: [{ title: containing(q) }, { users: { name: containing(q) } }] } }),
      } satisfies Prisma.art_lotsWhereInput,
      orderBy: { id: 'desc' },
      select: {
        id: true, status: true, sale_mode: true, starting_bid_cents: true, reserve_price_cents: true,
        artworks: { select: { id: true, title: true, slug: true, users: person } },
        auction_items: { where: UNDECIDED, select: { auction: { select: { id: true, title: true } }, reserves: { select: { highest_bid_cents: true } } } },
      },
    }, query);
    return { ...page, data: page.data.map(({ artworks: { users: artist, ...artwork }, auction_items: [undecided], ...lot }) => ({
      ...lot, artwork: { ...artwork, artist },
      undecided: undecided ? { auction: undecided.auction, highest_bid_cents: undecided.reserves!.highest_bid_cents } : null,
    })) };
  }

  async create(dto: Json) {
    const title = text(dto?.title, 'title', 255);
    const fields = { ...await this.checked(dto), title, starts_at: moment(dto.starts_at, 'starts_at'), ends_at: moment(dto.ends_at, 'ends_at') };
    if (fields.ends_at <= fields.starts_at) refuse('ends_at must be after starts_at.');
    const now = new Date();
    return { data: await loggedCreate(this.prisma, 'auction', (tx) => tx.auction.create({
      data: { ...fields, slug: `${slugify(title).slice(0, 200) || 'auction'}-${randomBytes(4).toString('hex')}`, status: 'draft', created_at: now, updated_at: now },
    })) };
  }

  /** Before the auction starts. `status` publishes it or takes it back, as in Laravel. */
  async update(auctionId: number, dto: Json = {}) {
    const fields = await this.checked(dto);
    return { data: await this.withAuction(auctionId, ['draft', 'published'], 'change', async (tx, auction) => {
      const next = {
        ...fields,
        starts_at: dto.starts_at === undefined ? auction.starts_at : moment(dto.starts_at, 'starts_at'),
        ends_at:   dto.ends_at === undefined ? auction.ends_at : moment(dto.ends_at, 'ends_at'),
        status:    dto.status === undefined ? auction.status : oneOf(dto.status, 'status', ['draft', 'published']),
      };
      if (next.ends_at <= next.starts_at) refuse('ends_at must be after starts_at.');
      if (next.currency && next.currency !== auction.currency && await tx.auctionItem.count({ where: { auction_id: auction.id } }))
        refuse('The currency cannot change once the auction has lots.');
      if (next.status === 'published') await this.assertReady(tx, auction.id, next.ends_at);
      return tx.auction.update({ where: { id: auction.id }, data: next });
    }) };
  }

  /** draft → published. Visitors see it, but cannot bid yet. */
  async publish(auctionId: number) {
    return { data: await this.withAuction(auctionId, ['draft'], 'publish', async (tx, auction) => {
      await this.assertReady(tx, auction.id, auction.ends_at);
      return tx.auction.update({ where: { id: auction.id }, data: { status: 'published' } });
    }) };
  }

  /** published → live. Every waiting lot takes bids from now on. */
  async open(auctionId: number) {
    return { data: await this.withAuction(auctionId, ['published'], 'open', async (tx, auction) => {
      await this.assertReady(tx, auction.id, auction.ends_at);
      await tx.auctionItem.updateMany({ where: { auction_id: auction.id, status: 'pending' }, data: { status: 'open' } });
      return tx.auction.update({ where: { id: auction.id }, data: { status: 'live' } });
    }) };
  }

  /** live → closed. Closes every open lot first, so each one gets its winner. */
  async close(auctionId: number) {
    const auction = await this.prisma.auction.findUnique({ where: { id: BigInt(auctionId) }, select: { id: true, status: true } });
    if (!auction) throw new NotFoundException(`Auction ${auctionId} not found`);
    if (auction.status === 'live')
      for (const { id } of await this.prisma.auctionItem.findMany({ where: { auction_id: auction.id, status: 'open' }, select: { id: true } })) await this.closeItem.execute(id);
    return { data: await this.withAuction(auctionId, ['live'], 'close', (tx, { id }) => tx.auction.update({ where: { id }, data: { status: 'closed' } })) };
  }

  /** Without `lot_number` the lot gets the next one. `decline_bid` ends an undecided bid from an earlier auction. */
  async addItem(auctionId: number, dto: Json, actorId: number) {
    const lotId = BigInt(whole(dto?.art_lot_id, 'art_lot_id', 1));
    const wanted = optionalWhole(dto.lot_number, 'lot_number', 1, 65_535);
    const step = optionalWhole(dto.bid_increment_cents, 'bid_increment_cents', 100);
    return { data: await this.withAuction(auctionId, ['draft', 'published'], 'add lots to', async (tx, auction) => {
      if (await tx.auctionItem.count({ where: { auction_id: auction.id, art_lot_id: lotId } })) refuse('This lot is already in the auction.');
      if (wanted !== null && await tx.auctionItem.count({ where: { auction_id: auction.id, lot_number: wanted } })) refuse(`The number ${wanted} is taken.`);

      // The same order of locks as when a lot is sold: its auction items, then the lot.
      await tx.$queryRaw`SELECT id FROM auction_items WHERE art_lot_id = ${lotId} ORDER BY id FOR UPDATE`;
      await tx.$queryRaw`SELECT id FROM art_lots WHERE id = ${lotId} FOR UPDATE`;
      const lot = await tx.art_lots.findUnique({ where: { id: lotId } });
      if (!lot) return refuse(`The lot ${lotId} does not exist.`);
      if (!(FOR_SALE as readonly string[]).includes(lot.status)) refuse(`A lot with status '${lot.status}' cannot be sold in an auction. It must be catalogued first.`);
      if (!(AUCTION_MODES as readonly string[]).includes(lot.sale_mode)) refuse(`This lot is not for an auction (${lot.sale_mode}).`);
      if (lot.currency !== auction.currency) refuse(`The prices of this lot are in ${lot.currency}, the auction is in ${auction.currency}.`);
      const other = await tx.auctionItem.findFirst({ where: { art_lot_id: lotId, status: { in: ['pending', 'open'] } }, select: { auction: { select: { title: true } } } });
      if (other) refuse(`This lot is already in the auction "${other.auction.title}".`);
      await this.declineUndecided(tx, lotId, dto.decline_bid === true, actorId);

      const { _max } = await tx.auctionItem.aggregate({ where: { auction_id: auction.id }, _max: { lot_number: true } });
      const now = new Date();
      return tx.auctionItem.create({
        data: {
          auction_id: auction.id, art_lot_id: lotId, lot_number: wanted ?? (_max.lot_number ?? 0) + 1,
          bid_increment_cents: step === null ? null : BigInt(step), status: 'pending', created_at: now, updated_at: now,
        },
        select: { id: true, auction_id: true, art_lot_id: true, lot_number: true, bid_increment_cents: true, status: true },
      });
    }) };
  }

  async removeItem(auctionId: number, itemId: number): Promise<void> {
    await this.withAuction(auctionId, ['draft', 'published'], 'remove lots from', async (tx, auction) => {
      const { count } = await tx.auctionItem.deleteMany({ where: { id: BigInt(itemId), auction_id: auction.id, status: 'pending' } });
      if (count > 0) {
        if (auction.status === 'published' && !(await tx.auctionItem.count({ where: { auction_id: auction.id, status: 'pending' } })))
          refuse('A published auction needs at least one lot. Take the auction back first.');
        return;
      }
      const item = await tx.auctionItem.findFirst({ where: { id: BigInt(itemId), auction_id: auction.id }, select: { status: true } });
      if (!item) throw new NotFoundException(`Auction item ${itemId} not found in auction ${auctionId}`);
      refuse(`Cannot remove a lot with status '${item.status}'.`);
    });
  }

  /** The fields that are free to choose. Only those that were sent. */
  private async checked(dto: Json) {
    const id = async (field: 'venue_id' | 'ruleset_id', exists: (id: bigint) => Promise<unknown>) => {
      if (dto[field] === undefined) return undefined;
      const value = optionalWhole(dto[field], field, 1);
      if (value !== null && !(await exists(BigInt(value)))) refuse(`${field} ${value} does not exist.`);
      return value === null ? null : BigInt(value);
    };
    if (dto.currency != null && !/^[A-Z]{3}$/.test(String(dto.currency))) refuse('currency must have three letters.');
    return {
      title:       dto.title === undefined ? undefined : text(dto.title, 'title', 255),
      description: dto.description === undefined ? undefined : optionalText(dto.description, 'description', 5000),
      currency:    dto.currency == null ? undefined : String(dto.currency),
      venue_id:    await id('venue_id', (value) => this.prisma.venues.findUnique({ where: { id: value }, select: { id: true } })),
      ruleset_id:  await id('ruleset_id', (value) => this.prisma.auction_rulesets.findUnique({ where: { id: value }, select: { id: true } })),
    };
  }

  /** Somebody may have bought a lot, or the end may have passed, since it was prepared. */
  private async assertReady(tx: Tx, auctionId: bigint, end: Date): Promise<void> {
    if (end <= new Date()) refuse('The end of this auction has passed already. Change it first.');
    const items = await tx.auctionItem.findMany({ where: { auction_id: auctionId, status: 'pending' }, select: { lot_number: true, art_lots: { select: { status: true } } } });
    if (items.length === 0) refuse('Auction must have at least one pending item before publishing.');
    const gone = items.filter(({ art_lots }) => !(FOR_SALE as readonly string[]).includes(art_lots.status));
    if (gone.length > 0) refuse(`These lots can no longer be sold, remove them first: ${gone.map(({ lot_number, art_lots }) => `${lot_number} (${art_lots.status})`).join(', ')}.`);
  }

  /** Otherwise the seller could accept that bid while somebody else wins the same lot here. */
  private async declineUndecided(tx: Tx, lotId: bigint, confirmed: boolean, actorId: number): Promise<void> {
    for (const { reserves, auction } of await tx.auctionItem.findMany({ where: { art_lot_id: lotId, ...UNDECIDED }, select: { reserves: true, auction: { select: { title: true } } } })) {
      if (!confirmed) refuse(`The highest bid for this lot in "${auction.title}" is still waiting for the seller. Decline it to use the lot here.`);
      const now = new Date();
      await tx.reserves.update({ where: { id: reserves!.id }, data: { status: 'declined', decided_by: BigInt(actorId), decided_at: now, updated_at: now } });
      await appendDomainEvent(tx, {
        aggregateType: 'Reserve', aggregateId: reserves!.id, eventType: 'reserve.declined',
        payload: { auction_item_id: Number(reserves!.auction_item_id), decided_by: actorId }, idempotencyKey: `reserve.declined:${reserves!.id}`,
      });
    }
  }

  /** Runs `work` with the auction locked, if it has one of `statuses`. The lots are locked first, as for a bid. */
  private withAuction<T>(auctionId: number, statuses: Auction['status'][], action: string, work: (tx: Tx, auction: Auction) => Promise<T>): Promise<T> {
    const id = BigInt(auctionId);
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM auction_items WHERE auction_id = ${id} ORDER BY id FOR UPDATE`;
      await tx.$queryRaw`SELECT id FROM auctions WHERE id = ${id} FOR UPDATE`;
      const auction = await tx.auction.findUnique({ where: { id } });
      if (!auction) throw new NotFoundException(`Auction ${auctionId} not found`);
      if (!statuses.includes(auction.status)) refuse(`Auction must be in [${statuses.join(', ')}] to ${action}. Current status: [${auction.status}].`);
      return logged(tx, 'auction', id, () => work(tx, auction));
    }, { isolationLevel: 'ReadCommitted' });
  }
}
