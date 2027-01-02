import {
  Injectable, NotFoundException, BadRequestException, ConflictException, ForbiddenException, ServiceUnavailableException, UnprocessableEntityException,
} from '@nestjs/common';
import type { Prisma, sell_now_offers } from '@prisma/client';
import type { AuthenticatedUser } from '../auth/auth.types';
import { recordAudit } from '../admin/audit';
import { appUrl } from '../common/public-urls';
import { MOST_CENTS, assertConsignmentRuns, assertDirectSale, sellsLot } from '../art-lot/lot-rules';
import { euro, optionalText, text } from '../common/input';
import { shippingAddress, type ShippingAddressDto } from '../common/shipping-address';
import { markLotSold } from '../art-lot/mark-lot-sold';
import { declineUndecided, releaseOutbid } from '../auction/undecided-bids';
import { appendDomainEvent } from '../settlement/append-domain-event';
import { assertNotRefunded } from '../settlement/assert-not-refunded';
import { PrismaService } from '../prisma.service';
import { StripeService } from '../stripe/stripe.service';

export interface CreateSellNowOfferDto {
  offered_price_cents: number;
  currency?: string;
  notes?: string;
}

interface LockedLot {
  id: bigint; status: string; consignor_id: bigint | null; consignment_id: bigint | null; gallery_id: bigint | null;
  buy_now_price_cents: bigint | null; buy_now_expires_at: Date | null; currency: string; split_profile_key: string;
}

/** So that one person cannot take every work off sale, or fill the list of a seller. */
const UNPAID_AT_ONCE = 3;
const OFFERS_A_DAY = 3;

const isStaff = (user: AuthenticatedUser) => user.role === 'admin' || user.role === 'operator';

@Injectable()
export class SellNowService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly stripe: StripeService,
  ) {}

  async createOffer(artLotId: number, buyerId: number, dto: CreateSellNowOfferDto) {
    if (!Number.isInteger(dto.offered_price_cents) || dto.offered_price_cents <= 0) {
      throw new BadRequestException('offered_price_cents must be a positive integer');
    }
    if (dto.offered_price_cents > MOST_CENTS) throw new UnprocessableEntityException('This amount is too high for one payment.');

    const notes = optionalText(dto.notes, 'notes', 2000);
    return this.withLockedLot(BigInt(artLotId), async (tx, lot, now) => {
      if (lot.status !== 'active') throw new UnprocessableEntityException(`The lot is not available for offers (status: ${lot.status}).`);
      if (await sellsLot(tx, lot, buyerId)) throw new UnprocessableEntityException('You cannot make an offer for your own lot.');
      assertDirectSale(lot);
      await assertConsignmentRuns(tx, lot.consignment_id, now);
      const active = await tx.sell_now_offers.findFirst({
        where: { art_lot_id: lot.id, buyer_id: BigInt(buyerId), status: { notIn: ['rejected', 'expired', 'closed'] } },
        select: { id: true },
      });
      if (active) throw new UnprocessableEntityException('You already have an active offer on this lot.');
      const today = { art_lot_id: lot.id, buyer_id: BigInt(buyerId), created_at: { gt: new Date(now.getTime() - 864e5) } };
      if (await tx.sell_now_offers.count({ where: today }) >= OFFERS_A_DAY) throw new UnprocessableEntityException(`You have made ${OFFERS_A_DAY} offers for this lot within a day. Please try again tomorrow.`);

      const offer = await tx.sell_now_offers.create({
        data: {
          art_lot_id: lot.id, buyer_id: BigInt(buyerId), offered_price_cents: BigInt(dto.offered_price_cents),
          currency: lot.currency, status: 'submitted', notes, created_at: now, updated_at: now,
        },
      });
      await this.lotEvent(tx, offer, 'offer.submitted', { offered_price_cents: dto.offered_price_cents, currency: offer.currency });
      return offer;
    });
  }

  /** Buys the lot at its fixed price. The buyer pays through the checkout session of the returned offer. */
  async purchaseAtFixedPrice(artLotId: number, buyerId: number) {
    const freed: bigint[] = [];
    const bought = await this.withLockedLot(BigInt(artLotId), async (tx, lot, now) => {
      if (lot.status !== 'active') throw new UnprocessableEntityException(`The lot is not available (status: ${lot.status}).`);
      if (await sellsLot(tx, lot, buyerId)) throw new UnprocessableEntityException('You cannot buy your own lot.');
      if (lot.buy_now_price_cents === null) throw new UnprocessableEntityException('The lot has no fixed price.');
      if (lot.buy_now_expires_at !== null && lot.buy_now_expires_at < now)
        throw new UnprocessableEntityException('The Buy Now window for this lot has expired.');
      // The lock makes simultaneous purchases of one person wait for each other.
      const [person] = await tx.$queryRaw<{ email_verified_at: Date | null }[]>`SELECT email_verified_at FROM users WHERE id = ${BigInt(buyerId)} FOR UPDATE`;
      if (!person?.email_verified_at) throw new UnprocessableEntityException('Please confirm your e-mail address first. You find the link in your mailbox.');
      if (await tx.sell_now_offers.count({ where: { buyer_id: BigInt(buyerId), status: 'accepted' } }) >= UNPAID_AT_ONCE)
        throw new UnprocessableEntityException(`You have ${UNPAID_AT_ONCE} works that are not paid yet. Please pay for one of them first.`);

      const offer = await tx.sell_now_offers.create({
        data: {
          art_lot_id: lot.id, buyer_id: BigInt(buyerId), gallery_id: lot.gallery_id,
          offered_price_cents: lot.buy_now_price_cents, agreed_price_cents: lot.buy_now_price_cents,
          currency: lot.currency, status: 'accepted', created_at: now, updated_at: now,
        },
      });
      freed.push(...await this.sellLot(tx, lot, offer, lot.buy_now_price_cents, `art_lot.sold.purchase_now:${lot.id}:${offer.id}`, now));
      return offer;
    });
    await releaseOutbid(this.prisma, this.stripe, freed);
    return bought;
  }

  async listUserOffers(userId: number, page = 1, perPage = 20) {
    const skip = (page - 1) * perPage;
    const where = { buyer_id: BigInt(userId) };

    const [data, total] = await this.prisma.$transaction([
      this.prisma.sell_now_offers.findMany({
        where,
        select: {
          id: true, offered_price_cents: true, counter_price_cents: true,
          agreed_price_cents: true, currency: true, status: true,
          expires_at: true, created_at: true,
          art_lots: {
            select: {
              id: true, currency: true,
              artworks: { select: { id: true, title: true, slug: true } },
            },
          },
        },
        orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
        skip,
        take: perPage,
      }),
      this.prisma.sell_now_offers.count({ where }),
    ]);

    return {
      data,
      meta: {
        current_page: page,
        last_page: Math.max(1, Math.ceil(total / perPage)),
        per_page: perPage,
        total,
      },
    };
  }

  /** The seller (or staff) answers a submitted offer with another price. */
  async counterOffer(offerId: number, user: AuthenticatedUser, counterPriceCents: number) {
    if (!Number.isInteger(counterPriceCents) || counterPriceCents <= 0) {
      throw new BadRequestException('counter_price_cents must be a positive integer');
    }
    if (counterPriceCents > MOST_CENTS) throw new UnprocessableEntityException('This amount is too high for one payment.');
    return this.withLockedOffer(offerId, async (tx, lot, offer, now) => {
      this.assertParty(user, [lot.consignor_id], 'Only the seller may make a counter-offer.');
      await this.decidesForSeller(tx, user, lot, offer, 'offer.countered');
      if (offer.status !== 'submitted') throw new UnprocessableEntityException(`Can only counter a submitted offer (status: ${offer.status}).`);
      const updated = await tx.sell_now_offers.update({
        where: { id: offer.id }, data: { counter_price_cents: BigInt(counterPriceCents), status: 'countered', updated_at: now },
      });
      await this.lotEvent(tx, offer, 'offer.countered', { counter_price_cents: counterPriceCents, currency: offer.currency });
      return updated;
    });
  }

  /**
   * The other side accepts: the seller an offer, the buyer a counter-offer. In Laravel either side may
   * accept either, so a buyer can accept their own offer.
   */
  async acceptOffer(offerId: number, user: AuthenticatedUser) {
    const freed: bigint[] = [];
    const sold = await this.withLockedOffer(offerId, async (tx, lot, offer, now) => {
      this.assertParty(user, [offer.buyer_id, lot.consignor_id], 'Only the buyer or the seller may accept an offer.');
      if (offer.status === 'accepted') return offer;
      if (offer.status !== 'submitted' && offer.status !== 'countered')
        throw new UnprocessableEntityException(`Cannot accept an offer with status '${offer.status}'.`);
      const price = offer.status === 'submitted' ? offer.offered_price_cents : offer.counter_price_cents!;
      if (offer.status === 'submitted') {
        this.assertParty(user, [lot.consignor_id], 'The other side has to accept this offer.');
        await this.decidesForSeller(tx, user, lot, offer, 'offer.accepted');
      } else if (Number(offer.buyer_id) !== user.id) throw new ForbiddenException('Only the buyer can accept this price.'); // not even staff: it costs the buyer money
      if (lot.status !== 'active') throw new UnprocessableEntityException(`The lot is no longer available (status: ${lot.status}).`);

      const accepted = await tx.sell_now_offers.update({
        where: { id: offer.id }, data: { agreed_price_cents: price, status: 'accepted', updated_at: now },
      });
      await this.lotEvent(tx, offer, 'offer.accepted', {
        buyer_id: Number(offer.buyer_id), agreed_price_cents: Number(price), currency: offer.currency,
      });
      freed.push(...await this.sellLot(tx, lot, offer, price, `art_lot.sold.offer:${lot.id}:${offer.id}`, now));
      return accepted;
    });
    await releaseOutbid(this.prisma, this.stripe, freed);
    return sold;
  }

  async rejectOffer(offerId: number, user: AuthenticatedUser) {
    return this.withLockedOffer(offerId, async (tx, lot, offer, now) => {
      this.assertParty(user, [offer.buyer_id, lot.consignor_id], 'Only the buyer or the seller may reject an offer.');
      if (offer.status !== 'submitted' && offer.status !== 'countered')
        throw new UnprocessableEntityException(`Cannot reject an offer with status '${offer.status}'.`);
      if (![offer.buyer_id, lot.consignor_id].some((id) => id !== null && Number(id) === user.id)) await recordAudit(tx, user.id, 'SellNowOffer', offer.id, 'offer.rejected', {});
      return tx.sell_now_offers.update({ where: { id: offer.id }, data: { status: 'rejected', updated_at: now } });
    });
  }

  /** The buyer may correct the address until the work is on its way. */
  async saveAddress(offerId: number, buyerId: number, dto: ShippingAddressDto) {
    const address = shippingAddress(dto);
    return this.withLockedOffer(offerId, async (tx, _lot, offer, now) => {
      if (offer.buyer_id !== BigInt(buyerId)) throw new ForbiddenException('Only the buyer gives the shipping address.');
      await this.assertNotSent(tx, offer);
      return tx.direct_sale_deliveries.upsert({
        where: { sell_now_offer_id: offer.id },
        create: { sell_now_offer_id: offer.id, ...address, created_at: now, updated_at: now }, update: { ...address, updated_at: now },
      });
    });
  }

  /** The offer stays 'paid', because the column has no other word for it. The date of the shipment says that the work is on its way. */
  async ship(offerId: number, dto: { carrier?: string; tracking_number?: string }) {
    const shipment = { carrier: text(dto?.carrier, 'carrier', 100), tracking_number: text(dto?.tracking_number, 'tracking_number', 200) };
    return this.withLockedOffer(offerId, async (tx, _lot, offer, now) => {
      const delivery = await this.assertNotSent(tx, offer);
      if (!delivery) throw new UnprocessableEntityException('The buyer has not given a shipping address yet.');
      await this.lotEvent(tx, offer, 'artwork.shipped', { channel: 'sell_now', ...shipment }, 'artwork.shipped:sell_now');
      return tx.direct_sale_deliveries.update({ where: { id: delivery.id }, data: { ...shipment, shipped_at: now, updated_at: now } });
    });
  }

  private async assertNotSent(tx: Prisma.TransactionClient, offer: sell_now_offers) {
    if (offer.status !== 'paid') throw new UnprocessableEntityException(`This is possible after the payment and before the delivery (status: ${offer.status}).`);
    await assertNotRefunded(tx, offer.stripe_payment_intent_id);
    const delivery = await tx.direct_sale_deliveries.findUnique({ where: { sell_now_offer_id: offer.id } });
    if (delivery?.shipped_at) throw new UnprocessableEntityException('The work is already on its way.');
    return delivery;
  }

  /** paid → delivered, also without a shipment: a buyer can fetch the work. */
  async confirmDelivery(offerId: number) {
    return this.withLockedOffer(offerId, async (tx, _lot, offer, now) => {
      if (offer.status !== 'paid')
        throw new UnprocessableEntityException(`The offer must be paid before delivery (status: ${offer.status}).`);
      await assertNotRefunded(tx, offer.stripe_payment_intent_id);
      const updated = await tx.sell_now_offers.update({ where: { id: offer.id }, data: { status: 'delivered', updated_at: now } });
      await tx.direct_sale_deliveries.updateMany({ where: { sell_now_offer_id: offer.id }, data: { delivered_at: now, updated_at: now } });
      await this.lotEvent(tx, offer, 'artwork.delivered', { channel: 'sell_now', buyer_id: Number(offer.buyer_id) }, 'artwork.delivered:sell_now');
      return updated;
    });
  }

  /** delivered → closed, and records the new owner. */
  async closeSale(offerId: number, text?: unknown) {
    const notes = optionalText(text, 'notes', 2000);
    return this.withLockedOffer(offerId, async (tx, lot, offer, now) => {
      if (offer.status !== 'delivered')
        throw new UnprocessableEntityException(`The offer must be delivered before closing (status: ${offer.status}).`);
      await assertNotRefunded(tx, offer.stripe_payment_intent_id);
      const closed = await tx.sell_now_offers.update({
        where: { id: offer.id }, data: { status: 'closed', notes: notes ?? offer.notes, updated_at: now },
      });
      const price = offer.agreed_price_cents ?? offer.offered_price_cents;
      const parties = { from_user_id: lot.consignor_id, to_user_id: offer.buyer_id, sell_now_offer_id: offer.id };
      await tx.ownership_transfers.create({
        data: {
          ...parties, art_lot_id: lot.id, transfer_price_cents: price, currency: offer.currency, channel: 'sell_now',
          transferred_at: now, notes: notes ?? null, created_at: now, updated_at: now,
        },
      });
      await this.lotEvent(tx, offer, 'ownership.transferred', {
        channel: 'sell_now', sell_now_offer_id: Number(offer.id), from_user_id: lot.consignor_id && Number(lot.consignor_id),
        to_user_id: Number(offer.buyer_id), transfer_price_cents: Number(price), currency: offer.currency,
      }, 'ownership.transferred:sell_now');
      return closed;
    });
  }

  async checkoutSession(offerId: number, buyerId: number) {
    const offer = await this.prisma.sell_now_offers.findFirst({
      where: { id: BigInt(offerId), buyer_id: BigInt(buyerId), status: 'accepted' as any },
      include: { art_lots: { include: { artworks: { select: { title: true } } } } },
    });
    if (!offer) throw new NotFoundException(`Accepted offer ${offerId} not found`);

    euro(offer.currency); // offers from before this rule

    // Reuse an open session, so that one offer cannot be paid twice.
    if (offer.stripe_checkout_session_id) {
      const open = await this.stripe.retrieveSession(offer.stripe_checkout_session_id);
      if (open?.status === 'open') return { url: open.url };
      if (open?.status === 'complete' && !(await this.stripe.paymentFailed(open))) throw new ConflictException('This offer is already being paid');
    }

    // The webhook finds the offer by this metadata key and by the stored session id.
    const metadata = { sell_now_offer_id: String(offerId) };
    const page = `${appUrl()}/offers`;
    const session = await this.stripe.createCheckoutSession({
      lineItems: [{
        name: offer.art_lots.artworks?.title ?? 'Artwork Purchase',
        amount_cents: Number(offer.agreed_price_cents ?? offer.offered_price_cents),
        currency: offer.currency,
      }],
      successUrl: `${page}?payment=success`,
      cancelUrl: `${page}?payment=cancelled`,
      clientReferenceId: `sell_now_offer_${offerId}`,
      metadata,
      paymentIntentMetadata: { ...metadata, art_lot_id: String(offer.art_lot_id) },
      // Two clicks at the same moment must not open two sessions: only the stored one can be settled.
      idempotencyKey: `sell_now_offer_${offerId}_after_${offer.stripe_checkout_session_id ?? 'none'}`,
    });
    if (!session.session_id) throw new ServiceUnavailableException('Payments are not set up.');
    const { count } = await this.prisma.sell_now_offers.updateMany({
      where: { id: offer.id, status: 'accepted' },
      data:  { stripe_checkout_session_id: session.session_id, updated_at: new Date() },
    });
    if (count === 0) { // the staff has just ended this sale
      await this.stripe.expireCheckoutSession(session.session_id);
      throw new ConflictException('This sale has ended.');
    }
    return { url: session.checkout_url };
  }

  async getOffer(offerId: number, buyerId: number) {
    const offer = await this.prisma.sell_now_offers.findFirst({
      where: { id: BigInt(offerId), buyer_id: BigInt(buyerId) },
      select: {
        id: true, offered_price_cents: true, counter_price_cents: true,
        agreed_price_cents: true, currency: true, status: true,
        expires_at: true, notes: true, created_at: true, updated_at: true,
        art_lots: {
          select: {
            id: true, currency: true,
            artworks: { select: { id: true, title: true, slug: true, medium: true } },
          },
        },
      },
    });
    if (!offer) throw new NotFoundException(`Offer ${offerId} not found`);
    return offer;
  }

  /** Staff may answer for a seller, but not about an offer of their own. The audit log keeps who did it. */
  private async decidesForSeller(tx: Prisma.TransactionClient, user: AuthenticatedUser, lot: LockedLot, offer: sell_now_offers, action: string): Promise<void> {
    if (Number(offer.buyer_id) === user.id) throw new ForbiddenException('Nobody decides about their own offer.');
    if (lot.consignor_id === null || Number(lot.consignor_id) !== user.id) await recordAudit(tx, user.id, 'SellNowOffer', offer.id, action, { for_seller: lot.consignor_id && Number(lot.consignor_id) });
  }

  private assertParty(user: AuthenticatedUser, parties: Array<bigint | null>, message: string): void {
    if (!isStaff(user) && !parties.some((id) => id !== null && Number(id) === user.id)) throw new ForbiddenException(message);
  }

  /**
   * Marks the lot sold. A live auction of the same lot ends without a sale, unless somebody has already bid.
   * A bid that still waited for the seller loses. Returns the auction items whose reserved money is free.
   */
  private async sellLot(
    tx: Prisma.TransactionClient, lot: LockedLot, offer: sell_now_offers, price: bigint, idempotencyKey: string, now: Date,
  ): Promise<bigint[]> {
    assertDirectSale({ currency: offer.currency, split_profile_key: lot.split_profile_key });
    if (price > MOST_CENTS) throw new UnprocessableEntityException('This amount is too high for one payment.');
    await assertConsignmentRuns(tx, lot.consignment_id, now);
    const open = { art_lot_id: lot.id, status: { in: ['pending' as const, 'open' as const] } };
    if (await tx.bid.count({ where: { auction_item: open, status: 'accepted' } }))
      throw new UnprocessableEntityException('The lot already has bids in an auction.');
    await tx.auctionItem.updateMany({ where: open, data: { status: 'canceled', updated_at: now } });
    const freed = await declineUndecided(tx, lot.id, null, now);
    await markLotSold(tx, lot.id, { priceCents: price, buyerId: offer.buyer_id, idempotencyKey }, now);
    return freed;
  }

  private lotEvent(
    tx: Prisma.TransactionClient, offer: sell_now_offers, eventType: string, payload: Record<string, unknown>, key = eventType,
  ): Promise<void> {
    return appendDomainEvent(tx, {
      aggregateType: 'ArtLot', aggregateId: offer.art_lot_id, eventType,
      payload: { offer_id: Number(offer.id), ...payload }, idempotencyKey: `${key}:${offer.id}`,
    });
  }

  /**
   * Runs `work` with the lot locked, so that a lot cannot be sold twice. Its auction items are locked
   * first, the same order as when an auction closes. READ COMMITTED: a request that waited for the lock
   * must see what the previous one changed.
   */
  private withLockedLot<T>(lotId: bigint, work: (tx: Prisma.TransactionClient, lot: LockedLot, now: Date) => Promise<T>): Promise<T> {
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM auction_items WHERE art_lot_id = ${lotId} ORDER BY id FOR UPDATE`;
      const [lot] = await tx.$queryRaw<LockedLot[]>`
        SELECT id, status, consignor_id, consignment_id, gallery_id, buy_now_price_cents, buy_now_expires_at, currency, split_profile_key
        FROM art_lots WHERE id = ${lotId} FOR UPDATE
      `;
      if (!lot) throw new NotFoundException(`Art lot ${lotId} not found`);
      return work(tx, lot, new Date());
    }, { isolationLevel: 'ReadCommitted' });
  }

  private async withLockedOffer<T>(
    offerId: number, work: (tx: Prisma.TransactionClient, lot: LockedLot, offer: sell_now_offers, now: Date) => Promise<T>,
  ): Promise<T> {
    const found = await this.prisma.sell_now_offers.findFirst({ where: { id: BigInt(offerId) }, select: { art_lot_id: true } });
    if (!found) throw new NotFoundException(`Offer ${offerId} not found`);
    return this.withLockedLot(found.art_lot_id, async (tx, lot, now) => {
      await tx.$queryRaw`SELECT id FROM sell_now_offers WHERE id = ${BigInt(offerId)} FOR UPDATE`;
      const offer = await tx.sell_now_offers.findUniqueOrThrow({ where: { id: BigInt(offerId) } });
      return work(tx, lot, offer, now);
    });
  }
}
