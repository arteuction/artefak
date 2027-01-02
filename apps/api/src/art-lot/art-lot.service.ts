import { ForbiddenException, Injectable, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { logged, loggedCreate } from '../common/activity-log';
import type { art_lots, Prisma } from '@prisma/client';
import type { AuthenticatedUser } from '../auth/auth.types';
import { PrismaService } from '../prisma.service';
import { provenanceGraph } from './provenance-graph';
import { appendDomainEvent } from '../settlement/append-domain-event';
import { PUBLIC_LOT_STATUSES, assertNotForSale, assertSaleMode, currentOwnerId, isStaffRole, lotPrices, sellsLot, worksAtGallery, type LotPrices } from './lot-rules';
import { listAgain, rejectOpenOffers } from './mark-lot-sold';
import { UNDECIDED } from '../auction/undecided-bids';

export interface LotInput extends LotPrices {
  artwork_id: number; sale_mode?: string; currency?: string; gallery_id?: number | null;
}

/** What visitors see in the list, as in Laravel. */
const LISTED = ['active', 'catalogued', 'scheduled'];

/** Port of Laravel TransitionArtLot. New here is `withdraw`: the seller takes the lot back. */
const TRANSITIONS: Record<string, { from: string[]; to: string; event: string }> = {
  submit:    { from: ['draft'],        to: 'submitted',    event: 'art_lot.submitted' },
  verify:    { from: ['submitted'],    to: 'verification', event: 'art_lot.verification_started' },
  approve:   { from: ['verification'], to: 'approved',     event: 'art_lot.approved' },
  catalogue: { from: ['approved'],     to: 'catalogued',   event: 'art_lot.catalogued' },
  schedule:  { from: ['catalogued'],   to: 'scheduled',    event: 'art_lot.scheduled' },
  activate:  { from: ['scheduled', 'catalogued', 'approved'], to: 'active', event: 'art_lot.activated' },
  withdraw:  { from: ['draft', 'submitted', 'verification', 'approved', 'catalogued', 'scheduled', 'active'], to: 'archived', event: 'art_lot.withdrawn' },
};

@Injectable()
export class ArtLotService {
  constructor(private readonly prisma: PrismaService) {}

  async listArtLots(query: { status?: string; saleMode?: string; galleryId?: number; page?: number; perPage?: number } = {}) {
    const { status, page = 1, perPage = 20 } = query;
    const skip = (page - 1) * perPage;
    const where: Record<string, unknown> = { status: { in: status ? LISTED.filter((s) => s === status) : LISTED } };
    if (query.saleMode) where['sale_mode'] = query.saleMode;
    if (query.galleryId) where['gallery_id'] = BigInt(query.galleryId);

    const [data, total] = await this.prisma.$transaction([
      this.prisma.art_lots.findMany({
        where,
        select: {
          id: true, sale_mode: true, status: true,
          starting_bid_cents: true, buy_now_price_cents: true,
          currency: true, estimate_low_cents: true, estimate_high_cents: true,
          published_at: true, closed_at: true, created_at: true,
          artworks: { select: { id: true, title: true, slug: true } },
          galleries: { select: { id: true, name: true, slug: true } },
        },
        orderBy: [{ created_at: 'desc' }],
        skip,
        take: perPage,
      }),
      this.prisma.art_lots.count({ where }),
    ]);

    return {
      data,
      meta: {
        current_page: page,
        last_page: Math.max(1, Math.ceil(Number(total) / perPage)),
        per_page: perPage,
        total: Number(total),
      },
    };
  }

  async getArtLot(id: string) {
    const lot = /^\d+$/.test(id) ? await this.prisma.art_lots.findFirst({ where: { id: BigInt(id) } }) : null;
    if (!lot) throw new NotFoundException(`ArtLot "${id}" not found`);
    return lot;
  }

  /** A lot that is not announced yet does not exist for others. */
  private async getVisibleArtLot(id: string, user: AuthenticatedUser | null) {
    const lot = await this.getArtLot(id);
    if ((PUBLIC_LOT_STATUSES as readonly string[]).includes(lot.status)) return lot;
    if (user && (isStaffRole(user.role) || Number(lot.consignor_id) === user.id || await worksAtGallery(this.prisma, lot.gallery_id, user.id))) return lot;
    throw new NotFoundException(`ArtLot "${id}" not found`);
  }

  /** The lot without the reserve price: bidders must not learn it. */
  async getPublicArtLot(id: string, user: AuthenticatedUser | null = null) {
    const { reserve_price_cents: _secret, ...lot } = await this.getVisibleArtLot(id, user);
    return lot;
  }

  async artworkSlug(artworkId: bigint): Promise<string> {
    return (await this.prisma.artworks.findUniqueOrThrow({ where: { id: artworkId }, select: { slug: true } })).slug;
  }

  /** Amounts and times only, never who bid. */
  async listBids(id: string, user: AuthenticatedUser | null = null) {
    const lot = await this.getVisibleArtLot(id, user);
    const data = await this.prisma.bid.findMany({
      where: { auction_item: { art_lot_id: lot.id }, status: 'accepted' },
      select: { id: true, amount_cents: true, created_at: true },
      orderBy: [{ amount_cents: 'desc' }],
    });
    return { data: data.map((bid) => ({ ...bid, currency: lot.currency })), meta: { total: data.length } };
  }

  async getProvenance(lotId: string, user: AuthenticatedUser | null = null) {
    const { id } = await this.getVisibleArtLot(lotId, user);
    const [lot, events] = await Promise.all([
      this.prisma.art_lots.findUniqueOrThrow({
        where: { id }, select: { id: true, status: true, created_at: true, artworks: { select: { id: true, user_id: true, title: true, created_at: true } } },
      }),
      this.prisma.domain_events.findMany({
        where: { aggregate_type: 'ArtLot', aggregate_id: id }, orderBy: { id: 'asc' }, select: { id: true, event_type: true, payload: true, created_at: true },
      }),
    ]);
    return provenanceGraph(lot, events);
  }

  /** The current owner of the artwork, or staff on their behalf, puts it up as a draft. */
  async createArtLot(user: AuthenticatedUser, dto: LotInput) {
    const prices = lotPrices(dto);
    assertSaleMode(dto.sale_mode, prices.buy_now_price_cents);
    if (dto.currency !== undefined && !/^[A-Z]{3}$/.test(dto.currency)) throw new UnprocessableEntityException('currency must have three letters.');
    const ownerId = await currentOwnerId(this.prisma, dto.artwork_id);
    if (!isStaffRole(user.role) && Number(ownerId) !== user.id) throw new ForbiddenException('Only the owner of the artwork may sell it.');
    if (dto.gallery_id != null && !(await this.prisma.galleries.findUnique({ where: { id: BigInt(dto.gallery_id) }, select: { id: true } })))
      throw new UnprocessableEntityException(`Gallery ${dto.gallery_id} does not exist.`);

    const now = new Date();
    return this.prisma.$transaction(async (tx) => {
      await assertNotForSale(tx, BigInt(dto.artwork_id));
      if (await currentOwnerId(tx, dto.artwork_id) !== ownerId) throw new UnprocessableEntityException('The artwork has just been handed over to a new owner.');
      return loggedCreate(tx, 'art_lots', () => tx.art_lots.create({
        data: {
          artwork_id: BigInt(dto.artwork_id), consignor_id: ownerId, gallery_id: dto.gallery_id == null ? null : BigInt(dto.gallery_id),
          sale_mode: dto.sale_mode as any, currency: dto.currency ?? 'EUR', status: 'draft', ...prices, created_at: now, updated_at: now,
        },
      }));
    }, { isolationLevel: 'ReadCommitted' });
  }

  async updateArtLot(id: string, user: AuthenticatedUser, dto: LotPrices & { sale_mode?: string }) {
    return this.withLockedLot(id, async (tx, lot) => {
      if (!isStaffRole(user.role) && Number(lot.consignor_id) !== user.id) throw new ForbiddenException('Only the seller may change the lot.');
      if (lot.status !== 'draft') throw new UnprocessableEntityException('Only draft lots can be updated.');
      const prices = lotPrices(dto);
      const saleMode = dto.sale_mode ?? lot.sale_mode;
      assertSaleMode(saleMode, prices.buy_now_price_cents === undefined ? lot.buy_now_price_cents : prices.buy_now_price_cents);
      return logged(tx, 'art_lots', lot.id, () => tx.art_lots.update({ where: { id: lot.id }, data: { ...prices, sale_mode: saleMode as any, updated_at: new Date() } }));
    });
  }

  /** The seller submits a lot, and may take it back. Staff of its gallery, admins and operators take the other steps. */
  async transition(id: string, transition: string, user: AuthenticatedUser) {
    const step = Object.hasOwn(TRANSITIONS, transition) ? TRANSITIONS[transition] : undefined;
    if (!step) throw new UnprocessableEntityException(`Unknown transition '${transition}'.`);
    return this.withLockedLot(id, async (tx, lot) => {
      if (transition === 'submit') {
        if (Number(lot.consignor_id) !== user.id) throw new ForbiddenException('Only the seller can submit a lot.');
      } else if (transition === 'withdraw') {
        if (!isStaffRole(user.role) && !(await sellsLot(tx, lot, user.id))) throw new ForbiddenException('Only the seller can withdraw a lot.');
      } else if (!isStaffRole(user.role) && !(await worksAtGallery(tx, lot.gallery_id, user.id))) throw new ForbiddenException('Gallery staff or admin required.');
      if (lot.status === step.to) return lot;
      if (!step.from.includes(lot.status))
        throw new UnprocessableEntityException(`Cannot ${transition} a lot with status '${lot.status}'.`);
      if (transition === 'withdraw') await this.leaveSale(tx, lot.id);
      if (transition === 'catalogue' || transition === 'activate') await listAgain(tx, lot.artwork_id, new Date());

      const updated = await logged(tx, 'art_lots', lot.id, () => tx.art_lots.update({ where: { id: lot.id }, data: { status: step.to as any, updated_at: new Date() } }));
      await appendDomainEvent(tx, {
        aggregateType: 'ArtLot', aggregateId: lot.id, eventType: step.event,
        payload: { lot_id: Number(lot.id) }, idempotencyKey: `${step.event}:${lot.id}:${step.to}`,
      });
      return updated;
    });
  }

  /** A lot that somebody may still win cannot be taken back. Offers end with it. */
  private async leaveSale(tx: Prisma.TransactionClient, lotId: bigint): Promise<void> {
    if (await tx.auctionItem.count({ where: { art_lot_id: lotId, status: { in: ['pending', 'open'] } } }))
      throw new UnprocessableEntityException('The lot is in an auction. Please ask us to take it out before the bidding starts.');
    if (await tx.auctionItem.count({ where: { art_lot_id: lotId, ...UNDECIDED } }))
      throw new UnprocessableEntityException('Please decide about the highest bid first.');
    await rejectOpenOffers(tx, lotId, new Date());
  }

  /**
   * The same order of locks as when a lot is sold: its auction items, then the lot. READ COMMITTED: a request
   * that waited for the lock must see what the previous one changed.
   */
  private withLockedLot<T>(id: string, work: (tx: Prisma.TransactionClient, lot: art_lots) => Promise<T>): Promise<T> {
    const lotId = /^\d+$/.test(id) ? BigInt(id) : 0n;
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM auction_items WHERE art_lot_id = ${lotId} ORDER BY id FOR UPDATE`;
      await tx.$queryRaw`SELECT id FROM art_lots WHERE id = ${lotId} FOR UPDATE`;
      const lot = await tx.art_lots.findUnique({ where: { id: lotId } });
      if (!lot) throw new NotFoundException(`ArtLot "${id}" not found`);
      return work(tx, lot);
    }, { isolationLevel: 'ReadCommitted' });
  }

  /** The seller and staff see every offer on the lot, a buyer only their own. */
  async listSellNowOffers(idOrSlug: string, userId: number, role: string) {
    const lot = await this.getArtLot(idOrSlug);
    const where: Record<string, unknown> = { art_lot_id: lot.id };
    if (!isStaffRole(role) && Number(lot.consignor_id) !== userId) where['buyer_id'] = BigInt(userId);
    const data = await this.prisma.sell_now_offers.findMany({
      where,
      select: { id: true, offered_price_cents: true, counter_price_cents: true, status: true, currency: true, expires_at: true, created_at: true },
      orderBy: [{ created_at: 'desc' }],
    });
    return { data };
  }
}
