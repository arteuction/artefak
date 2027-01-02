import { Injectable, Logger, Optional } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma.service';
import { BidGateway } from '../realtime/bid.gateway';
import { appendDomainEvent } from '../settlement/append-domain-event';
import { StripeService } from '../stripe/stripe.service';

export interface LockedItem {
  id: bigint; status: string; auction_id: bigint; art_lot_id: bigint; currency: string;
  reserve_price_cents: bigint | null; reserve_enabled: number | boolean | null;
}

export interface WinningBid { id: bigint; user_id: bigint; amount_cents: bigint }

export type CloseOutcome = 'sold' | 'passed' | 'reserve_not_met';

const PAYMENT_WINDOW_MS = 48 * 60 * 60 * 1000;
const CLOSABLE_LOT_STATUSES = ['active', 'scheduled', 'catalogued'];

/**
 * Port of Laravel CloseAuctionItem, EvaluateReserve and CloseArtLot.
 * Takes the same row lock as BidConcurrencyService.placeBid, so a bid is either counted
 * or rejected, never accepted on a lot that has just been closed.
 */
@Injectable()
export class CloseAuctionItemService {
  private readonly logger = new Logger(CloseAuctionItemService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly stripe: StripeService,
    @Optional() private readonly gateway?: BidGateway,
  ) {}

  /** Returns the outcome, or null when the lot was not open (already closed). */
  async execute(itemId: bigint): Promise<CloseOutcome | null> {
    const closed = await this.prisma.$transaction((tx) => this.close(tx, itemId), { timeout: 10_000 });
    if (!closed) return null;

    // After the commit: a rolled back close must not be announced, and no lock is held during Stripe I/O.
    this.gateway?.emitLotClosed({
      lotId:             Number(itemId),
      winner_user_id:    closed.winner ? Number(closed.winner.user_id) : null,
      winning_bid_cents: closed.winner ? Number(closed.winner.amount_cents) : null,
      currency:          closed.currency,
    });
    await this.releaseOutbidAuthorizations(itemId);
    return closed.outcome;
  }

  /** Locks the lot for a decision. Every change of a lot's outcome takes this lock first. */
  async lockItem(tx: Prisma.TransactionClient, itemId: bigint): Promise<LockedItem | undefined> {
    const [item] = await tx.$queryRaw<LockedItem[]>`
      SELECT ai.id, ai.status, ai.auction_id, ai.art_lot_id, a.currency,
             al.reserve_price_cents, ar.reserve_enabled
      FROM auction_items ai
      JOIN auctions a ON a.id = ai.auction_id
      LEFT JOIN art_lots al ON al.id = ai.art_lot_id
      LEFT JOIN auction_rulesets ar ON ar.id = a.ruleset_id
      WHERE ai.id = ${itemId}
      FOR UPDATE
    `;
    return item;
  }

  async highestBid(tx: Prisma.TransactionClient, itemId: bigint): Promise<WinningBid | null> {
    return tx.bid.findFirst({
      where:   { auction_item_id: itemId, status: 'accepted' },
      orderBy: [{ amount_cents: 'desc' }, { id: 'asc' }],
      select:  { id: true, user_id: true, amount_cents: true },
    });
  }

  private async close(tx: Prisma.TransactionClient, itemId: bigint) {
    const item = await this.lockItem(tx, itemId);
    if (!item || item.status !== 'open') return null;

    const now  = new Date();
    const best = await this.highestBid(tx, item.id);

    if (!best) {
      await tx.auctionItem.update({ where: { id: item.id }, data: { status: 'passed', updated_at: now } });
      return { outcome: 'passed' as const, winner: null, currency: item.currency };
    }

    const reserve = item.reserve_price_cents === null ? null : BigInt(item.reserve_price_cents);
    if (item.reserve_enabled && reserve !== null && best.amount_cents < reserve) {
      await this.holdForReserve(tx, item, reserve, best.amount_cents, now);
      return { outcome: 'reserve_not_met' as const, winner: null, currency: item.currency };
    }

    await this.award(tx, item, best, now);
    return { outcome: 'sold' as const, winner: best, currency: item.currency };
  }

  /** Sells a locked lot to the given bid. */
  async award(tx: Prisma.TransactionClient, item: LockedItem, best: WinningBid, now: Date): Promise<void> {
    await tx.auctionItem.update({
      where: { id: item.id },
      data: {
        status: 'sold', winning_bid_id: best.id, winner_user_id: best.user_id,
        fulfillment_status: 'awaiting_payment', payment_deadline: new Date(now.getTime() + PAYMENT_WINDOW_MS),
        updated_at: now,
      },
    });
    await tx.bid.update({ where: { id: best.id }, data: { status: 'won', updated_at: now } });
    await appendDomainEvent(tx, {
      aggregateType: 'AuctionItem', aggregateId: item.id, eventType: 'auction_item.sold',
      payload: {
        auction_id: Number(item.auction_id), winning_bid_id: Number(best.id), winning_bid_cents: Number(best.amount_cents),
        winner_id: Number(best.user_id), art_lot_id: Number(item.art_lot_id),
      },
      idempotencyKey: `auction_item.sold:${item.id}`,
    });
    await this.sellArtLot(tx, item, best, now);
  }

  /** The seller decides next: waive, approve, counter-offer or decline. */
  private async holdForReserve(tx: Prisma.TransactionClient, item: LockedItem, reserve: bigint, highest: bigint, now: Date) {
    await tx.auctionItem.update({ where: { id: item.id }, data: { status: 'reserve_not_met', updated_at: now } });
    const row = await tx.reserves.create({
      data: {
        auction_item_id: item.id, reserve_price_cents: reserve, highest_bid_cents: highest,
        status: 'not_reached', created_at: now, updated_at: now,
      },
      select: { id: true },
    });
    await appendDomainEvent(tx, {
      aggregateType: 'AuctionItem', aggregateId: item.id, eventType: 'reserve.not_met',
      payload: {
        reserve_id: Number(row.id), reserve_price_cents: Number(reserve),
        highest_bid_cents: Number(highest), auction_id: Number(item.auction_id),
      },
      idempotencyKey: `reserve.not_met:${item.id}`,
    });
  }

  private async sellArtLot(
    tx: Prisma.TransactionClient, item: LockedItem, best: { user_id: bigint; amount_cents: bigint }, now: Date,
  ) {
    const lot = await tx.art_lots.findUniqueOrThrow({
      where: { id: item.art_lot_id }, select: { id: true, status: true, artwork_id: true },
    });
    if (lot.status === 'sold') return;
    if (!CLOSABLE_LOT_STATUSES.includes(lot.status))
      throw new Error(`ArtLot ${lot.id} cannot be sold from status '${lot.status}'`);

    await tx.art_lots.update({ where: { id: lot.id }, data: { status: 'sold', closed_at: now, updated_at: now } });
    await appendDomainEvent(tx, {
      aggregateType: 'ArtLot', aggregateId: lot.id, eventType: 'art_lot.sold',
      payload: { sold_price_cents: Number(best.amount_cents), buyer_id: Number(best.user_id) },
      idempotencyKey: `art_lot.sold.auction:${lot.id}:${item.id}`,
    });

    // The artwork is sold only when none of its other lots is still for sale.
    const others = await tx.art_lots.count({
      where: { artwork_id: lot.artwork_id, id: { not: lot.id }, status: { in: CLOSABLE_LOT_STATUSES as any[] } },
    });
    if (others === 0)
      await tx.artworks.update({ where: { id: lot.artwork_id }, data: { status: 'sold', updated_at: now } });
  }

  private async releaseOutbidAuthorizations(itemId: bigint): Promise<void> {
    if (!this.stripe.enabled) return;
    const bids = await this.prisma.bid.findMany({
      where:  { auction_item_id: itemId, status: 'outbid', stripe_payment_intent_id: { not: null } },
      select: { stripe_payment_intent_id: true },
    });
    for (const bid of bids) {
      try {
        await this.stripe.cancelPaymentIntent(bid.stripe_payment_intent_id!);
      } catch (err: any) {
        // Usually canceled or expired already. Otherwise Stripe releases it after 7 days.
        this.logger.warn(`Could not cancel ${bid.stripe_payment_intent_id}: ${err?.message}`);
      }
    }
  }
}
