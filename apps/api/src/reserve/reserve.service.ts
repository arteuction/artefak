import { ForbiddenException, Injectable, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { CloseAuctionItemService, type LockedItem } from '../auction/close-auction-item.service';
import { FOR_SALE } from '../art-lot/mark-lot-sold';
import { declineReserve, releaseOutbid } from '../auction/undecided-bids';
import type { AuthenticatedUser } from '../auth/auth.types';
import { PrismaService } from '../prisma.service';
import { appendDomainEvent } from '../settlement/append-domain-event';
import { StripeService } from '../stripe/stripe.service';

export interface CounterOfferDto {
  counter_offer_cents: number;
  expires_in_hours?: number | null;
  notes?: string | null;
}

const NOTES_MAX = 2000;

/**
 * The seller's decision on a lot whose highest bid is below the reserve.
 * Port of Laravel ReserveController, WaiveReserve and IssueCounterOffer.
 */
@Injectable()
export class ReserveService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly lots: CloseAuctionItemService,
    private readonly stripe: StripeService,
  ) {}

  /** The reserve price is secret, so only the consignor and staff may read it. */
  async getReserve(reserveId: number, user: AuthenticatedUser) {
    await this.authorize(reserveId, user);
    return this.prisma.reserves.findUniqueOrThrow({ where: { id: BigInt(reserveId) } });
  }

  /** The seller accepts the highest bid: the lot is sold exactly as if the reserve had been met. */
  async waive(reserveId: number, user: AuthenticatedUser, notes?: string | null) {
    this.validateNotes(notes);
    const itemId = await this.authorize(reserveId, user);

    return this.prisma.$transaction(async (tx) => {
      const { item, reserve } = await this.lockUndecided(tx, reserveId, itemId);
      const best = await this.lots.highestBid(tx, item.id);
      if (!best) throw new UnprocessableEntityException(`No accepted bid found on item #${item.id} to waive reserve for.`);
      if (Number(best.user_id) === user.id) throw new ForbiddenException('Nobody decides about their own bid.');

      const now = new Date();
      const updated = await tx.reserves.update({
        where: { id: reserve.id },
        data: { status: 'waived', decided_by: BigInt(user.id), decided_at: now, notes: notes ?? null, updated_at: now },
      });
      await this.lots.award(tx, item, best, now);
      await appendDomainEvent(tx, {
        aggregateType: 'Reserve', aggregateId: reserve.id, eventType: 'reserve.waived',
        payload: {
          auction_item_id: Number(item.id), decided_by: user.id,
          highest_bid_cents: Number(reserve.highest_bid_cents), reserve_price_cents: Number(reserve.reserve_price_cents),
        },
        idempotencyKey: `reserve.waived:${reserve.id}`,
      });
      return updated;
    }, { isolationLevel: 'ReadCommitted' });
  }

  /** The seller keeps the work. The money that is reserved on the card of the bidder is freed. */
  async decline(reserveId: number, user: AuthenticatedUser) {
    const itemId = await this.authorize(reserveId, user);
    const declined = await this.prisma.$transaction(async (tx) => {
      const item = await this.lots.lockItem(tx, itemId);
      const { status } = await tx.reserves.findUniqueOrThrow({ where: { id: BigInt(reserveId) } });
      if (item?.status !== 'reserve_not_met' || (status !== 'not_reached' && status !== 'counter_offered'))
        throw new UnprocessableEntityException(`Reserve #${reserveId} is already resolved (status: ${status}).`);
      return declineReserve(tx, itemId, BigInt(reserveId), user.id, new Date());
    }, { isolationLevel: 'ReadCommitted' });
    await releaseOutbid(this.prisma, this.stripe, [itemId]);
    return declined;
  }

  /** The seller proposes a price between the highest bid and the reserve. */
  async counterOffer(reserveId: number, user: AuthenticatedUser, dto: CounterOfferDto) {
    this.validateNotes(dto?.notes);
    const cents = dto?.counter_offer_cents;
    const hours = dto?.expires_in_hours ?? 48;
    if (!Number.isSafeInteger(cents) || cents < 1)
      throw new UnprocessableEntityException('counter_offer_cents must be a positive integer.');
    if (!Number.isInteger(hours) || hours < 1 || hours > 168)
      throw new UnprocessableEntityException('expires_in_hours must be an integer between 1 and 168.');
    const itemId = await this.authorize(reserveId, user);

    return this.prisma.$transaction(async (tx) => {
      const { reserve } = await this.lockUndecided(tx, reserveId, itemId);
      if (Number((await this.lots.highestBid(tx, itemId))?.user_id) === user.id) throw new ForbiddenException('Nobody decides about their own bid.');
      if (BigInt(cents) <= reserve.highest_bid_cents)
        throw new UnprocessableEntityException(`Counter-offer of ${cents} cents must exceed the highest bid of ${reserve.highest_bid_cents} cents.`);
      if (BigInt(cents) >= reserve.reserve_price_cents)
        throw new UnprocessableEntityException(`Counter-offer of ${cents} cents must be below the reserve of ${reserve.reserve_price_cents} cents.`);

      const now = new Date();
      const updated = await tx.reserves.update({
        where: { id: reserve.id },
        data: {
          status: 'counter_offered', counter_offer_cents: BigInt(cents),
          counter_offer_expires_at: new Date(now.getTime() + hours * 3_600_000),
          decided_by: BigInt(user.id), decided_at: now, notes: dto.notes ?? null, updated_at: now,
        },
      });
      await appendDomainEvent(tx, {
        aggregateType: 'Reserve', aggregateId: reserve.id, eventType: 'reserve.counter_offered',
        payload: { auction_item_id: Number(itemId), decided_by: user.id, counter_offer_cents: cents, expires_in_hours: hours },
        idempotencyKey: `reserve.counter_offered:${reserve.id}`,
      });
      return updated;
    }, { isolationLevel: 'ReadCommitted' });
  }

  /** Returns the auction item id. 404 when missing, 403 unless the user is the consignor or staff. */
  private async authorize(reserveId: number, user: AuthenticatedUser): Promise<bigint> {
    const reserve = await this.prisma.reserves.findUnique({
      where: { id: BigInt(reserveId) },
      select: { auction_item_id: true, auction_items: { select: { art_lots: { select: { consignor_id: true } } } } },
    });
    if (!reserve) throw new NotFoundException(`Reserve ${reserveId} not found`);
    const consignorId = reserve.auction_items.art_lots?.consignor_id;
    const isConsignor = consignorId != null && Number(consignorId) === user.id;
    if (!isConsignor && user.role !== 'admin' && user.role !== 'operator') throw new ForbiddenException();
    return reserve.auction_item_id;
  }

  /** The lot lock comes first, so two simultaneous decisions cannot both succeed. */
  private async lockUndecided(tx: Prisma.TransactionClient, reserveId: number, itemId: bigint) {
    const item: LockedItem | undefined = await this.lots.lockItem(tx, itemId);
    const reserve = await tx.reserves.findUniqueOrThrow({ where: { id: BigInt(reserveId) } });
    if (reserve.status !== 'not_reached' || item?.status !== 'reserve_not_met')
      throw new UnprocessableEntityException(`Reserve #${reserveId} is already resolved (status: ${reserve.status}).`);
    if (!(FOR_SALE as readonly string[]).includes(item.lot_status))
      throw new UnprocessableEntityException(`The lot can no longer be sold (status: ${item.lot_status}).`);
    return { item, reserve };
  }

  private validateNotes(notes?: string | null): void {
    if (notes != null && (typeof notes !== 'string' || notes.length > NOTES_MAX))
      throw new UnprocessableEntityException(`notes must be a string of at most ${NOTES_MAX} characters.`);
  }
}
