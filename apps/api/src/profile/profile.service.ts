import { Injectable, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { optionalText, optionalUrl, text } from '../common/input';
import { paged } from '../common/paged';
import { slugify } from '../common/slug';
import { collectionsPage } from '../collection/collection.service';
import { ARTWORK_FIELDS, artworkView, imageCopies } from '../artwork/artwork-view';
import { refundedLots } from '../art-lot/lot-rules';
import { DELIVERY } from '../common/shipping-address';
import { PrismaService } from '../prisma.service';
import { salesOfLots } from './sale-of-lot';
import { watch, watchedClass, watchlistPage } from './watchlist';

/** What an artist says about themselves. Fields that are not sent stay as they are. */
function artistProfileInput(dto: Record<string, unknown>) {
  const instagram = (value: unknown) => {
    const name = optionalText(value, 'instagram_handle', 60)?.replace(/^@/, '') ?? null;
    if (name !== null && !/^[A-Za-z0-9._]{1,30}$/.test(name)) throw new UnprocessableEntityException('instagram_handle must be the name of an Instagram account, such as anna.art.');
    return name;
  };
  return {
    ...(dto.display_name !== undefined ? { display_name: text(dto.display_name, 'display_name', 200) } : {}),
    ...(dto.bio !== undefined ? { bio: optionalText(dto.bio, 'bio', 5000) } : {}),
    ...(dto.website !== undefined ? { website: optionalUrl(dto.website, 'website') } : {}),
    ...(dto.instagram_handle !== undefined ? { instagram_handle: instagram(dto.instagram_handle) } : {}),
  };
}

@Injectable()
export class ProfileService {
  constructor(private readonly prisma: PrismaService) {}

  async getUser(userId: number) {
    return this.prisma.user.findUniqueOrThrow({
      where: { id: BigInt(userId) }, select: { id: true, name: true, email: true, role: true, email_verified_at: true, created_at: true },
    });
  }

  async updateUser(userId: number, dto: Record<string, unknown> = {}) {
    await this.prisma.user.update({ where: { id: BigInt(userId) }, data: { name: text(dto?.name, 'name', 255), updated_at: new Date() }, select: { id: true } });
    return this.getUser(userId);
  }

  getWatchlist(userId: number, query: Record<string, unknown> = {}) {
    return watchlistPage(this.prisma, userId, query);
  }

  async addToWatchlist(userId: number, dto: Record<string, unknown> = {}) {
    return watch(this.prisma, userId, dto.subject_type, dto.subject_id);
  }

  /** Removing something that is not on the list is fine, as in Laravel. */
  async unwatch(userId: number, subjectType: string, subjectId: number): Promise<void> {
    await this.prisma.watchlist.deleteMany({
      where: { user_id: BigInt(userId), subject_type: watchedClass(subjectType), subject_id: BigInt(subjectId) },
    });
  }

  async removeFromWatchlist(userId: number, watchlistId: number) {
    const { count } = await this.prisma.watchlist.deleteMany({ where: { id: BigInt(watchlistId), user_id: BigInt(userId) } });
    if (count === 0) throw new NotFoundException(`Watchlist entry ${watchlistId} not found`);
    return { deleted: true };
  }

  /** All collections of the person, also the private ones. */
  getUserCollections(userId: number, page = 1, perPage = 20) {
    return collectionsPage(this.prisma, { owner_id: BigInt(userId) }, { id: userId }, { page, perPage });
  }

  async getUserConsignments(userId: number, page = 1, perPage = 20) {
    const skip = (page - 1) * perPage;
    const where = { consignor_id: BigInt(userId) };

    const [data, total] = await this.prisma.$transaction([
      this.prisma.consignments.findMany({
        where,
        select: {
          id: true, commission_bps: true, status: true,
          starts_at: true, ends_at: true, created_at: true,
          artworks: { select: { id: true, title: true, slug: true, medium: true } },
          galleries: { select: { id: true, name: true, slug: true } },
        },
        orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
        skip,
        take: perPage,
      }),
      this.prisma.consignments.count({ where }),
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

  async getMyArtworks(userId: number, page = 1, perPage = 20) {
    const skip = (page - 1) * perPage;
    const where = { user_id: BigInt(userId), deleted_at: null };
    const [data, total] = await this.prisma.$transaction([
      this.prisma.artworks.findMany({
        where,
        select: ARTWORK_FIELDS,
        orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
        skip,
        take: perPage,
      }),
      this.prisma.artworks.count({ where }),
    ]);
    return { data: data.map(artworkView), meta: { current_page: page, last_page: Math.max(1, Math.ceil(total / perPage)), per_page: perPage, total } };
  }

  /** The offers that the user made, with the delivery of a work that they bought. */
  async getMyOffers(userId: number, page = 1, perPage = 20) {
    const offers = await this.offers({ buyer_id: BigInt(userId) }, page, perPage);
    const sales = await this.prisma.sell_now_offers.findMany({
      where: { id: { in: offers.data.map(({ id }) => id) } }, select: { id: true, delivery: DELIVERY },
    });
    const deliveries = new Map(sales.map(({ id, delivery }) => [id, delivery]));
    return { ...offers, data: offers.data.map((offer) => ({ ...offer, delivery: deliveries.get(offer.id) ?? null })) };
  }

  /** Offers on the lots that the user sells. The address of a buyer is not for the seller. */
  getGalleryOffers(userId: number, page = 1, perPage = 20) {
    return this.offers({ art_lots: { consignor_id: BigInt(userId) } }, page, perPage);
  }

  /** Those of the payments that were given back completely. */
  private async refunded(payments: string[]): Promise<Set<string | null>> {
    if (payments.length === 0) return new Set();
    return new Set((await this.prisma.settlements.findMany({
      where: { stripe_payment_intent_id: { in: payments }, status: 'refunded' }, select: { stripe_payment_intent_id: true },
    })).map((settlement) => settlement.stripe_payment_intent_id));
  }

  private async offers(where: Prisma.sell_now_offersWhereInput, page: number, per_page: number) {
    const { data, meta } = await paged(this.prisma.sell_now_offers, {
      where, orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
      select: {
        id: true, art_lot_id: true, buyer_id: true, offered_price_cents: true, counter_price_cents: true, agreed_price_cents: true,
        currency: true, status: true, expires_at: true, notes: true, created_at: true, updated_at: true, stripe_payment_intent_id: true,
        art_lots: { select: { artworks: { select: { id: true, title: true, slug: true } } } },
      },
    }, { page, per_page });
    const refunded = await this.refunded(data.flatMap((offer) => offer.stripe_payment_intent_id ?? []));
    return { data: data.map(({ art_lots, stripe_payment_intent_id: payment, ...offer }) => ({ ...offer, artwork: art_lots.artworks, refunded: refunded.has(payment ?? '') })), meta };
  }

  /** The auction lots that the user won, with what is left for them to do. */
  async getWonItems(userId: number, page = 1, perPage = 20) {
    const { data, meta } = await paged(this.prisma.auctionItem, {
      // Lots that were closed elsewhere have only the winning bid.
      where: { status: 'sold', OR: [{ winner_user_id: BigInt(userId) }, { winner_user_id: null, bids_auction_items_winning_bid_idTobids: { is: { user_id: BigInt(userId) } } }] }, orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
      select: {
        id: true, lot_number: true, status: true, fulfillment_status: true, payment_deadline: true, created_at: true,
        auction: { select: { id: true, title: true, slug: true, currency: true } },
        art_lots: { select: { id: true, artworks: { select: { id: true, title: true, slug: true, image_derivatives: true } } } },
        bids_auction_items_winning_bid_idTobids: { select: { amount_cents: true, payment_status: true, stripe_payment_intent_id: true } },
        auction_fulfillments: DELIVERY,
      },
    }, { page, per_page: perPage });
    const payments = data.flatMap((item) => item.bids_auction_items_winning_bid_idTobids?.stripe_payment_intent_id ?? []);
    const refunded = await this.refunded(payments);

    return {
      data: data.map(({ auction: { currency, ...auction }, art_lots: { artworks, ...art_lot }, bids_auction_items_winning_bid_idTobids: bid, auction_fulfillments: delivery, ...item }) => ({
        ...item, auction, art_lot, currency,
        artwork: { ...artworks, image_derivatives: imageCopies(artworks.image_derivatives) },
        amount_cents: bid?.amount_cents ?? null, payment_status: bid?.payment_status ?? null,
        refunded: refunded.has(bid?.stripe_payment_intent_id ?? ''), delivery,
      })),
      meta,
    };
  }

  /** What this person sells, with the reserve price, which only they and the staff may see. */
  async getMyLots(userId: number, query: Record<string, unknown> = {}) {
    const { data, meta } = await paged(this.prisma.art_lots, {
      where: { consignor_id: BigInt(userId) }, orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
      select: {
        id: true, sale_mode: true, status: true, currency: true, starting_bid_cents: true, reserve_price_cents: true, buy_now_price_cents: true, created_at: true,
        artworks: { select: { id: true, title: true, slug: true, image_derivatives: true, art_lots: { orderBy: { id: 'desc' }, take: 1, select: { id: true } } } },
        auction_items: {
          where: { auction: { status: { not: 'draft' } } }, orderBy: { id: 'desc' }, take: 1,
          select: {
            status: true, auction: { select: { id: true, title: true, status: true, starts_at: true, ends_at: true } },
            reserves: { select: { id: true, status: true, highest_bid_cents: true, counter_offer_cents: true } },
          },
        },
        consignments: { select: { owner_id: true } }, ownership_transfers: { select: { id: true }, take: 1 },
        _count: { select: { sell_now_offers: { where: { status: 'submitted' } } } },
      },
    }, query);
    const soldIds = data.filter(({ status }) => status === 'sold').map(({ id }) => id);
    const [refunded, sales] = await Promise.all([refundedLots(this.prisma, soldIds), salesOfLots(this.prisma, soldIds)]);
    return {
      data: data.map(({ artworks: { art_lots: [newest], ...artworks }, auction_items: [item], consignments: consignment, ownership_transfers: handedOver, _count, ...lot }) => ({
        ...lot, artwork: { ...artworks, image_derivatives: imageCopies(artworks.image_derivatives) }, open_offers: lot.status === 'active' ? _count.sell_now_offers : 0,
        auction: item ? { ...item.auction, item_status: item.status } : null,
        refunded: refunded.has(lot.id),
        sale: sales.get(lot.id) ?? null,
        // The work is still with its owner, and this person is the owner.
        can_sell_again: refunded.has(lot.id) && newest.id === lot.id && handedOver.length === 0 && (!consignment || consignment.owner_id === BigInt(userId)),
        // A highest bid below the reserve, about which the seller has not decided yet. After a counter-offer they can only decline.
        waiting_bid: item?.status === 'reserve_not_met' && (item.reserves?.status === 'not_reached' || item.reserves?.status === 'counter_offered')
          ? { reserve_id: item.reserves.id, amount_cents: item.reserves.highest_bid_cents, counter_offer_cents: item.reserves.status === 'counter_offered' ? item.reserves.counter_offer_cents : null } : null,
      })),
      meta,
    };
  }

  /** With the applications, the last one first. */
  async getArtistProfile(userId: number) {
    const found = await this.prisma.artist_profiles.findFirst({
      where: { user_id: BigInt(userId), deleted_at: null },
      select: {
        id: true, display_name: true, slug: true, bio: true, website: true, instagram_handle: true, status: true, terms_accepted_at: true, created_at: true,
        artist_applications: { orderBy: { version: 'desc' }, select: { id: true, status: true, portfolio_url: true, motivation: true, review_note: true, version: true, created_at: true } },
      },
    });
    if (!found) throw new NotFoundException('Artist profile not found');
    const { artist_applications: applications, ...profile } = found;
    return { ...profile, applications };
  }

  /** Returns the profile that is there, if there is one. The address comes from the name and does not change with it. */
  async createArtistProfile(userId: number, dto: Record<string, unknown> = {}) {
    const user_id = BigInt(userId);
    if (!(await this.prisma.artist_profiles.findUnique({ where: { user_id }, select: { id: true } }))) {
      const display_name = text(dto?.display_name, 'display_name', 200);
      const terms_version = optionalText(dto.terms_version, 'terms_version', 20);
      const now = new Date();
      await this.prisma.artist_profiles.create({ data: {
        ...artistProfileInput(dto), display_name, user_id, slug: `${slugify(display_name) || 'artist'}-${userId}`, status: 'pending',
        terms_version, terms_accepted_at: terms_version ? now : null, created_at: now, updated_at: now,
      } }).catch((error: { code?: string }) => { if (error.code !== 'P2002') throw error; }); // two requests at once
    }
    return this.getArtistProfile(userId);
  }

  async updateArtistProfile(userId: number, dto: Record<string, unknown> = {}) {
    const { id } = await this.getArtistProfile(userId);
    await this.prisma.artist_profiles.update({ where: { id }, data: { ...artistProfileInput(dto ?? {}), updated_at: new Date() } });
    return this.getArtistProfile(userId);
  }

  /** What somebody bid on and how it ended. */
  async getUserBids(userId: number, page = 1, perPage = 20) {
    const { data, meta } = await paged(this.prisma.bid, {
      where: { user_id: BigInt(userId) }, orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
      select: {
        id: true, amount_cents: true, status: true, bid_type: true, created_at: true,
        auction_item: { select: {
          id: true, lot_number: true, status: true, fulfillment_status: true, auction: { select: { id: true, title: true, slug: true } },
          art_lots: { select: { artworks: { select: { id: true, title: true, slug: true } } } },
        } },
      },
    }, { page, per_page: perPage });
    return { data: data.map(({ auction_item: { art_lots, ...item }, ...bid }) => ({ ...bid, auction_item: { ...item, artwork: art_lots.artworks } })), meta };
  }
}
