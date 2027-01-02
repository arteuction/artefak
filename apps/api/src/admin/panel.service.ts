import { Injectable, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import type { artwork_evidence, Prisma } from '@prisma/client';
import { recordAudit } from './audit';
import { ARTWORK_EVIDENCE_TYPES } from '../artwork/artwork-view';
import { manyCopies, refundedLots } from '../art-lot/lot-rules';
import { oneOf } from '../common/input';
import { containing, filterOf, idOf, paged, searchText } from '../common/paged';
import { disputedWorks } from '../dispute/disputed-works';
import { PrismaService } from '../prisma.service';
import { stoppedPayments } from '../settlement/assert-not-refunded';
import { unpaidSales } from '../sell-now/unpaid-sale.service';

type Query = Record<string, unknown>;
const newest = [{ created_at: 'desc' }, { id: 'desc' }];
const person = { select: { id: true, name: true } } as const;

const ARTWORK_STATUSES = ['draft', 'listed', 'in_auction', 'sold', 'archived'] as const;
const LOT_STATUSES = ['draft', 'submitted', 'verification', 'approved', 'catalogued', 'scheduled', 'active', 'sold', 'unsold', 'archived'] as const;
const SALE_MODES = ['auction', 'sell_now', 'gallery', 'private', 'hybrid'] as const;
const AUCTION_STATUSES = ['draft', 'published', 'live', 'closed', 'canceled'] as const;
const CONSIGNMENT_STATUSES = ['draft', 'active', 'expired', 'terminated', 'completed'] as const;
const DISPUTE_STATUSES = ['open', 'under_review', 'resolved', 'dismissed'] as const;
const BOOK_STATUSES = ['draft', 'pending_review', 'published', 'rejected', 'unpublished'] as const;
const AUTHORS = { orderBy: { sort_order: 'asc' }, select: { id: true, share_bps: true, author: person } } as const;
const EVIDENCE_STATUSES = ['pending', 'verified', 'rejected'] as const;

/** A sold lot of an auction, from the payment to the new owner. */
const FULFILLMENT_STATUSES = ['awaiting_payment', 'paid', 'preparing', 'shipped', 'delivered', 'payment_failed', 'returned'] as const;
/** An offer after both sides agreed. */
const SALE_STATUSES = ['accepted', 'paid', 'delivered', 'closed'] as const;
/** The staff has to reach both sides about the delivery. */
const reachable = { select: { id: true, name: true, email: true } } as const;
const soldLot = { select: { id: true, artworks: { select: { id: true, title: true, slug: true } }, users: reachable, galleries: person } } as const;

/** The lists of the admin pages. They also show what the public ones hide, so every route asks for an admin. */
@Injectable()
export class PanelService {
  constructor(private readonly prisma: PrismaService) {}

  async artworks(query: Query) {
    const q = searchText(query);
    const where: Prisma.artworksWhereInput = {
      deleted_at: null,
      ...filterOf(query, 'status', ARTWORK_STATUSES),
      ...(q && { OR: [{ title: containing(q) }, { users: { name: containing(q) } }] }),
    };
    const page = await paged(this.prisma.artworks, {
      where, orderBy: newest,
      select: {
        id: true, title: true, slug: true, status: true, medium: true, dimensions: true, year_created: true, description: true,
        is_original: true, created_at: true, users: person,
      },
    }, query);
    return { ...page, data: page.data.map(({ users: artist, ...artwork }) => ({ ...artwork, artist })) };
  }

  async artworkEvidence(query: Query) {
    const q = searchText(query);
    const where: Prisma.artwork_evidenceWhereInput = {
      ...filterOf(query, 'verification_status', EVIDENCE_STATUSES), ...filterOf(query, 'type', ARTWORK_EVIDENCE_TYPES),
      ...(q && { artworks: { title: containing(q) } }),
    };
    const page = await paged(this.prisma.artwork_evidence, {
      where, orderBy: newest, include: { artworks: { select: { id: true, title: true, slug: true } } },
    }, query);
    return { ...page, data: page.data.map(({ artworks: artwork, ...evidence }) => ({ ...evidence, artwork })) };
  }

  /** Once. A new one starts hidden, also when it is verified. */
  async reviewArtworkEvidence(actorId: number, evidenceId: number, dto: Query = {}) {
    const status = oneOf(dto?.status, 'status', ['verified', 'rejected']);
    return this.changeEvidence(actorId, evidenceId, status, { verification_status: 'pending' }, { verification_status: status },
      ({ verification_status }) => `This evidence is already ${verification_status}.`);
  }

  /** Shows verified evidence to everybody, or hides it again. */
  async showArtworkEvidence(actorId: number, evidenceId: number, dto: Query = {}) {
    const visibility = oneOf(dto?.visibility, 'visibility', ['public', 'restricted']);
    const from = visibility === 'public' ? { verification_status: 'verified' as const, visibility: { not: 'sensitive' as const } } : { visibility: { not: 'sensitive' as const } };
    return this.changeEvidence(actorId, evidenceId, visibility === 'public' ? 'shown' : 'hidden', from, { visibility },
      (evidence) => (evidence.visibility === 'sensitive' ? 'Sensitive evidence stays with the staff.' : 'Only verified evidence can be public.'));
  }

  private changeEvidence(
    actorId: number, evidenceId: number, action: string, from: Prisma.artwork_evidenceWhereInput, data: Prisma.artwork_evidenceUpdateManyMutationInput,
    refusal: (evidence: artwork_evidence) => string,
  ) {
    return this.prisma.$transaction(async (tx) => {
      const { count } = await tx.artwork_evidence.updateMany({ where: { id: BigInt(evidenceId), ...from }, data: { ...data, updated_at: new Date() } });
      const evidence = await tx.artwork_evidence.findUnique({ where: { id: BigInt(evidenceId) } });
      if (!evidence) throw new NotFoundException(`Evidence ${evidenceId} not found.`);
      if (count === 0) throw new UnprocessableEntityException(refusal(evidence));
      await recordAudit(tx, actorId, 'ArtworkEvidence', evidence.id, `artwork_evidence.${action}`, { artwork_id: Number(evidence.artwork_id), type: evidence.type, visibility: evidence.visibility });
      return { data: evidence };
    });
  }

  /** Everything that is or was for sale. `auction` is the one that a lot waits or runs in. */
  async lots(query: Query) {
    const q = searchText(query);
    const where: Prisma.art_lotsWhereInput = {
      ...filterOf(query, 'status', LOT_STATUSES), ...filterOf(query, 'sale_mode', SALE_MODES),
      ...(q && { OR: [{ artworks: { title: containing(q) } }, { artworks: { users: { name: containing(q) } } }, { galleries: { name: containing(q) } }] }),
    };
    const page = await paged(this.prisma.art_lots, {
      where, orderBy: newest,
      include: {
        artworks: { select: { id: true, title: true, slug: true, users: person, is_original: true, edition_number: true } }, galleries: person, users: person,
        auction_items: { where: { status: { in: ['pending', 'open'] } }, take: 1, select: { auction: { select: { id: true, title: true } } } },
      },
    }, query);
    const unpaid = new Set((await this.prisma.art_lots.findMany({ where: { id: { in: page.data.map(({ id }) => id) }, ...unpaidSales(new Date()) }, select: { id: true } })).map(({ id }) => id));
    const refunded = await refundedLots(this.prisma, page.data.filter(({ status }) => status === 'sold').map(({ id }) => id));
    // The newest transfer of each of these works, when it was the sale of one of these lots.
    const sold = await this.prisma.ownership_transfers.findMany({
      where: { art_lots: { artwork_id: { in: page.data.filter((lot) => refunded.has(lot.id) && !manyCopies(lot.artworks)).map((lot) => lot.artwork_id) } } },
      orderBy: [{ transferred_at: 'asc' }, { id: 'asc' }], select: { id: true, channel: true, art_lot_id: true, art_lots: { select: { artwork_id: true } } },
    });
    const newestOf = new Map(sold.map((transfer) => [transfer.art_lots.artwork_id, transfer]));
    const toReturn = new Map([...newestOf.values()].filter(({ channel }) => channel !== 'private').map((transfer) => [transfer.art_lot_id, transfer.id]));
    return { ...page, data: page.data.map(({ artworks: { users: artist, is_original: _original, edition_number: _number, ...artwork }, galleries: gallery, users: seller, auction_items: [item], ...lot }) => ({
      ...lot, artwork: { ...artwork, artist }, gallery, seller, auction: item?.auction ?? null, unpaid: unpaid.has(lot.id),
      // The buyer has the work and the money. `OwnershipTransferService.returnWork` takes this number.
      to_return: (refunded.has(lot.id) && toReturn.get(lot.id)) || null,
    })) };
  }

  async auctions(query: Query) {
    const q = searchText(query);
    const where: Prisma.AuctionWhereInput = { ...filterOf(query, 'status', AUCTION_STATUSES), ...(q && { title: containing(q) }) };
    const page = await paged(this.prisma.auction, {
      where, orderBy: [{ starts_at: 'desc' }, { id: 'desc' }],
      select: { id: true, title: true, slug: true, status: true, starts_at: true, ends_at: true, created_at: true, _count: { select: { items: true } } },
    }, query);
    return { ...page, data: page.data.map(({ _count, ...auction }) => ({ ...auction, lots: _count.items })) };
  }

  /** Lots that were sold in an auction, with the address of the winner. */
  async deliveries(query: Query) {
    const q = searchText(query);
    const where: Prisma.AuctionItemWhereInput = {
      status: 'sold', ...filterOf(query, 'fulfillment_status', FULFILLMENT_STATUSES),
      ...(q && { OR: [{ art_lots: { artworks: { title: containing(q) } } }, { bids_auction_items_winning_bid_idTobids: { is: { user: { name: containing(q) } } } }, { auction_fulfillments: { shipping_name: containing(q) } }, { auction_fulfillments: { tracking_number: containing(q) } }] }),
    };
    const page = await paged(this.prisma.auctionItem, {
      where, orderBy: [{ updated_at: 'desc' }, { id: 'desc' }],
      select: {
        id: true, lot_number: true, fulfillment_status: true, payment_deadline: true, updated_at: true, auction: { select: { id: true, title: true } },
        bids_auction_items_winning_bid_idTobids: { select: { amount_cents: true, stripe_payment_intent_id: true, user: reachable } }, art_lots: { select: { ...soldLot.select, currency: true } },
        auction_fulfillments: true,
      },
    }, query);
    const stopped = await stoppedPayments(this.prisma, page.data.map((item) => item.bids_auction_items_winning_bid_idTobids?.stripe_payment_intent_id));
    return { ...page, data: page.data.map(({ bids_auction_items_winning_bid_idTobids: bid, art_lots: { artworks: artwork, users: seller, galleries: gallery, currency }, auction_fulfillments: delivery, ...item }) => ({
      ...item, artwork, seller, gallery, buyer: bid?.user ?? null, price_cents: bid?.amount_cents ?? null, currency, delivery, stopped: stopped.get(bid?.stripe_payment_intent_id ?? '') ?? null,
    })) };
  }

  /** Works that were sold at a fixed price or by an offer, with the address of the buyer. */
  async directSales(query: Query) {
    const q = searchText(query);
    const where: Prisma.sell_now_offersWhereInput = {
      status: { in: [...SALE_STATUSES] }, ...filterOf(query, 'status', SALE_STATUSES),
      ...(q && { OR: [{ art_lots: { artworks: { title: containing(q) } } }, { users: { name: containing(q) } }, { delivery: { shipping_name: containing(q) } }, { delivery: { tracking_number: containing(q) } }] }),
    };
    const page = await paged(this.prisma.sell_now_offers, {
      where, orderBy: [{ updated_at: 'desc' }, { id: 'desc' }],
      select: { id: true, status: true, agreed_price_cents: true, offered_price_cents: true, currency: true, notes: true, created_at: true, updated_at: true, users: reachable, art_lots: soldLot, delivery: true, stripe_payment_intent_id: true },
    }, query);
    const stopped = await stoppedPayments(this.prisma, page.data.map((sale) => sale.stripe_payment_intent_id));
    return { ...page, data: page.data.map(({ users: buyer, art_lots: { artworks: artwork, users: seller, galleries: gallery }, agreed_price_cents, offered_price_cents, stripe_payment_intent_id: payment, ...sale }) => ({
      ...sale, artwork, seller, gallery, buyer, price_cents: agreed_price_cents ?? offered_price_cents, stopped: stopped.get(payment ?? '') ?? null,
    })) };
  }

  async books(query: Query) {
    const q = searchText(query);
    const where: Prisma.BookWhereInput = {
      deleted_at: null, ...filterOf(query, 'status', BOOK_STATUSES),
      ...(q && { OR: [{ title: containing(q) }, { isbn: containing(q) }, { authors: { some: { author: { name: containing(q) } } } }] }),
    };
    const page = await paged(this.prisma.book, {
      where, orderBy: newest,
      select: {
        id: true, title: true, slug: true, status: true, is_free: true, price_cents: true, currency: true, created_at: true, authors: AUTHORS,
        _count: { select: { book_files: { where: { type: 'full', status: 'published' } }, book_entitlements: { where: { revoked_at: null } } } },
      },
    }, query);
    return { ...page, data: page.data.map(({ authors, _count, ...book }) => ({ ...book, authors: authors.map(({ author }: any) => author.name), files: _count.book_files, readers: _count.book_entitlements })) };
  }

  async book(id: number) {
    const found = await this.prisma.book.findFirst({
      where: { id: BigInt(id), deleted_at: null },
      omit: { access_password: true, embed_code: true },
      include: { owner: person, authors: AUTHORS, book_files: { orderBy: [{ created_at: 'desc' }, { id: 'desc' }] }, book_category_book: { select: { book_category_id: true } } },
    });
    if (!found) throw new NotFoundException(`Book ${id} not found`);
    const { book_files: files, book_category_book: categories, ...book } = found;
    return { data: { ...book, files, category_ids: categories.map(({ book_category_id }) => book_category_id) } };
  }

  async bookReviews(query: Query) {
    const q = searchText(query);
    const state = filterOf(query, 'state', ['waiting', 'approved'] as const).state;
    const page = await paged(this.prisma.book_reviews, {
      where: { deleted_at: null, books: { deleted_at: null, ...(q && { title: containing(q) }) }, ...(state && { is_approved: state === 'approved' }) } satisfies Prisma.book_reviewsWhereInput, orderBy: newest,
      select: { id: true, rating: true, headline: true, body: true, is_approved: true, created_at: true, books: { select: { id: true, title: true } }, users_book_reviews_user_idTousers: person },
    }, query);
    return { ...page, data: page.data.map(({ books: book, users_book_reviews_user_idTousers: user, ...review }) => ({ ...review, book, user })) };
  }

  async bookEntitlements(query: Query) {
    const q = searchText(query);
    const where: Prisma.book_entitlementsWhereInput = {
      ...idOf(query, 'book_id'), ...filterOf(query, 'source', ['paid', 'free', 'promotional', 'admin'] as const),
      ...(q && { OR: [{ users: { name: containing(q) } }, { users: { email: containing(q) } }, { books: { title: containing(q) } }] }),
    };
    const page = await paged(this.prisma.book_entitlements, {
      where, orderBy: [{ granted_at: 'desc' }, { id: 'desc' }],
      select: { id: true, source: true, granted_at: true, revoked_at: true, books: { select: { id: true, title: true } }, users: reachable },
    }, query);
    return { ...page, data: page.data.map(({ books: book, users: user, ...access }) => ({ ...access, book, user })) };
  }

  /** A short list, so it has no pages. */
  async bookCategories() {
    const data = await this.prisma.book_categories.findMany({ orderBy: [{ sort_order: 'asc' }, { name: 'asc' }], include: { _count: { select: { book_category_book: true } } } });
    return { data: data.map(({ _count, ...category }) => ({ ...category, books: _count.book_category_book })) };
  }

  async consignments(query: Query) {
    const q = searchText(query);
    const where: Prisma.consignmentsWhereInput = {
      ...filterOf(query, 'status', CONSIGNMENT_STATUSES),
      ...(q && { OR: [{ artworks: { title: containing(q) } }, { galleries: { name: containing(q) } }] }),
    };
    const page = await paged(this.prisma.consignments, {
      where, orderBy: newest,
      include: { artworks: { select: { id: true, title: true, slug: true } }, galleries: person },
    }, query);
    const people = await this.people(page.data.flatMap((row) => [row.owner_id, row.consignor_id]));
    return {
      ...page,
      data: page.data.map(({ artworks: artwork, galleries: gallery, ...row }) => ({ ...row, artwork, gallery, owner: people(row.owner_id), consignor: people(row.consignor_id) })),
    };
  }

  async disputes(query: Query) {
    const q = searchText(query);
    const where: Prisma.disputesWhereInput = filterOf(query, 'status', DISPUTE_STATUSES);
    if (q) where.opened_by = { in: (await this.prisma.user.findMany({ where: { name: containing(q) }, select: { id: true } })).map(({ id }) => id) };
    const page = await paged(this.prisma.disputes, { where, orderBy: newest }, query);
    const [people, work] = await Promise.all([this.people(page.data.flatMap((row) => [row.opened_by, row.assigned_to])), disputedWorks(this.prisma, page.data)]);
    return { ...page, data: page.data.map((row) => ({ ...row, artwork: work(row), opened_by: people(row.opened_by), assigned_to: people(row.assigned_to) })) };
  }

  /** The names behind the ids of one page. */
  private async people(ids: Array<bigint | null>) {
    const rows = await this.prisma.user.findMany({ where: { id: { in: [...new Set(ids.filter((id) => id !== null))] } }, ...person });
    return (id: bigint | null) => rows.find((row) => row.id === id) ?? null;
  }
}
