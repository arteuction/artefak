import { ForbiddenException, Injectable, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { optionalText, text } from '../common/input';
import { PrismaService } from '../prisma.service';
import { appendDomainEvent } from '../settlement/append-domain-event';
import { assertNotRefunded } from '../settlement/assert-not-refunded';

export interface ShippingAddressDto {
  name?: string; line1?: string; line2?: string | null; city?: string; postal_code?: string; country?: string; notes?: string | null;
}

/** From a paid auction item to its new owner: paid → preparing → shipped → delivered. */
@Injectable()
export class AuctionFulfillmentService {
  constructor(private readonly prisma: PrismaService) {}

  /** Port of Laravel FulfillAuctionItem::createRecord. The winner may correct the address until shipment. */
  async saveAddress(itemId: number, userId: number, dto: ShippingAddressDto) {
    const address = {
      shipping_name: text(dto?.name, 'name', 200), shipping_line1: text(dto?.line1, 'line1', 255),
      shipping_line2: optionalText(dto?.line2, 'line2', 255), shipping_city: text(dto?.city, 'city', 100),
      shipping_postal_code: text(dto?.postal_code, 'postal_code', 20), shipping_country: text(dto?.country, 'country', 2).toUpperCase(),
    };
    if (!/^[A-Z]{2}$/.test(address.shipping_country)) throw new UnprocessableEntityException('country must be a two-letter code.');
    const notes = optionalText(dto.notes, 'notes', 2000);

    return this.withLockedItem(itemId, async (tx, item, now) => {
      const winnerId = item.winner_user_id ?? item.bids_auction_items_winning_bid_idTobids?.user_id; // lots that were closed elsewhere have only the bid
      if (winnerId !== BigInt(userId)) throw new ForbiddenException('Only the winner gives the shipping address.');
      if (item.fulfillment_status !== 'paid' && item.fulfillment_status !== 'preparing')
        throw new UnprocessableEntityException(`The address can be given after payment and before shipment (status: ${item.fulfillment_status}).`);
      await assertNotRefunded(tx, item.bids_auction_items_winning_bid_idTobids?.stripe_payment_intent_id);
      await this.setStatus(tx, item.id, 'preparing', now);
      return tx.auction_fulfillments.upsert({
        where:  { auction_item_id: item.id },
        create: { auction_item_id: item.id, winner_user_id: winnerId, ...address, notes, created_at: now, updated_at: now },
        update: { ...address, notes, updated_at: now },
      });
    });
  }

  async ship(itemId: number, dto: { carrier?: string; tracking_number?: string; notes?: string | null }) {
    const carrier = text(dto?.carrier, 'carrier', 100);
    const trackingNumber = text(dto?.tracking_number, 'tracking_number', 200);
    const notes = optionalText(dto.notes, 'notes', 2000);

    return this.withLockedItem(itemId, async (tx, item, now) => {
      if (item.fulfillment_status !== 'paid' && item.fulfillment_status !== 'preparing')
        throw new UnprocessableEntityException(`The item must be paid before shipping (status: ${item.fulfillment_status}).`);
      if (!item.auction_fulfillments) throw new UnprocessableEntityException('The winner has not given a shipping address yet.');
      await assertNotRefunded(tx, item.bids_auction_items_winning_bid_idTobids?.stripe_payment_intent_id);
      await this.setStatus(tx, item.id, 'shipped', now);
      await appendDomainEvent(tx, {
        aggregateType: 'AuctionItem', aggregateId: item.id, eventType: 'artwork.shipped',
        payload: { art_lot_id: Number(item.art_lot_id), carrier, tracking_number: trackingNumber },
        idempotencyKey: `artwork.shipped:${item.id}`,
      });
      return tx.auction_fulfillments.update({
        where: { auction_item_id: item.id },
        data:  { carrier, tracking_number: trackingNumber, shipped_at: now, updated_at: now, ...(notes ? { notes } : {}) },
      });
    });
  }

  /** Delivery makes the winner the owner of the artwork. */
  async confirmDelivery(itemId: number, dto?: { notes?: string | null }) {
    const notes = optionalText(dto?.notes, 'notes', 2000);

    return this.withLockedItem(itemId, async (tx, item, now) => {
      if (item.fulfillment_status !== 'shipped')
        throw new UnprocessableEntityException(`The item must be shipped before delivery (status: ${item.fulfillment_status}).`);
      const winningBid = item.bids_auction_items_winning_bid_idTobids;
      if (!item.auction_fulfillments || !winningBid) throw new UnprocessableEntityException('The item has no shipment or no winning bid.');
      await assertNotRefunded(tx, winningBid.stripe_payment_intent_id);

      const buyerId = item.auction_fulfillments.winner_user_id;
      const { consignor_id: sellerId, currency } = item.art_lots;
      await this.setStatus(tx, item.id, 'delivered', now);
      await tx.ownership_transfers.create({
        data: {
          art_lot_id: item.art_lot_id, from_user_id: sellerId, to_user_id: buyerId, auction_item_id: item.id,
          transfer_price_cents: winningBid.amount_cents, currency, channel: 'auction', transferred_at: now, created_at: now, updated_at: now,
        },
      });
      const lotEvent = (eventType: string, payload: Record<string, unknown>) => appendDomainEvent(tx, {
        aggregateType: 'ArtLot', aggregateId: item.art_lot_id, eventType,
        payload: { channel: 'auction', auction_item_id: Number(item.id), ...payload }, idempotencyKey: `${eventType}:auction:${item.id}`,
      });
      await lotEvent('artwork.delivered', { buyer_id: Number(buyerId) });
      await lotEvent('ownership.transferred', {
        from_user_id: sellerId && Number(sellerId), to_user_id: Number(buyerId),
        transfer_price_cents: Number(winningBid.amount_cents), currency,
      });
      return tx.auction_fulfillments.update({
        where: { auction_item_id: item.id }, data: { delivered_at: now, updated_at: now, ...(notes ? { notes } : {}) },
      });
    });
  }

  private setStatus(tx: Prisma.TransactionClient, id: bigint, status: 'preparing' | 'shipped' | 'delivered', now: Date) {
    return tx.auctionItem.update({ where: { id }, data: { fulfillment_status: status, updated_at: now } });
  }

  private withLockedItem<T>(itemId: number, work: (tx: Prisma.TransactionClient, item: LockedItem, now: Date) => Promise<T>): Promise<T> {
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM auction_items WHERE id = ${itemId} FOR UPDATE`;
      const item = await tx.auctionItem.findUnique({ where: { id: BigInt(itemId) }, include: ITEM });
      if (!item) throw new NotFoundException(`Auction item ${itemId} not found`);
      return work(tx, item, new Date());
    }, { isolationLevel: 'ReadCommitted' });
  }
}

const ITEM = {
  auction_fulfillments: true,
  art_lots: { select: { consignor_id: true, currency: true } },
  bids_auction_items_winning_bid_idTobids: { select: { user_id: true, amount_cents: true, stripe_payment_intent_id: true } },
} as const;
type LockedItem = Prisma.AuctionItemGetPayload<{ include: typeof ITEM }>;
