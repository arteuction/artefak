import { randomUUID } from 'crypto';
import {
  ForbiddenException, Injectable, NotFoundException, ServiceUnavailableException, UnprocessableEntityException,
} from '@nestjs/common';
import type { Book, Prisma } from '@prisma/client';
import { euro, optionalText, whole } from '../common/input';
import { containing, filters, paged, searchText } from '../common/paged';
import { PrismaService } from '../prisma.service';
import { S3Service } from '../s3/s3.service';
import { assertNotDisputed } from '../settlement/payment-disputes';
import { SplitProfile } from '../settlement/split-profile';
import { StripeService } from '../stripe/stripe.service';
import { byIdOrSlug } from '../common/slug';
import { findBook, isLibraryStaff, publicBook } from './book-access';

export interface BooksQuery {
  featured?: boolean; is_free?: boolean; page?: number; perPage?: number;
  /** As they came: a parameter that was sent twice is a list, and counts as none. */
  language?: unknown; q?: unknown;
}
type User = { id: number; role: string };
type Tx = Prisma.TransactionClient;

export const WITH_AUTHORS = {
  authors: { orderBy: { sort_order: 'asc' as const }, include: { author: { select: { id: true, name: true } } } },
};
const NEWEST = [{ is_featured: 'desc' as const }, { created_at: 'desc' as const }, { id: 'desc' as const }];
const REVIEW = {
  id: true, book_id: true, user_id: true, rating: true, headline: true, body: true, is_approved: true, approved_at: true, created_at: true,
  users_book_reviews_user_idTousers: { select: { id: true, name: true } },
};
const isModerator = (role: string) => isLibraryStaff(role) || role === 'curator';

@Injectable()
export class LibraryService {
  /**
   * The split of new purchases, as Laravel writes it. Neither application can settle it, because the
   * profile is not defined (L2), so paid books stay closed until it is.
   */
  protected readonly bookProfile: string = 'book_default';

  constructor(
    private readonly prisma: PrismaService,
    private readonly s3: S3Service,
    private readonly stripe: StripeService,
  ) {}

  // ── Catalogue ──────────────────────────────────────────────────────────────

  async listBooks(query: BooksQuery = {}) {
    const { featured, is_free, page = 1, perPage = 20 } = query;
    const q = searchText({ q: query.q });
    const where: Prisma.BookWhereInput = {
      status: 'published', deleted_at: null,
      ...(featured ? { is_featured: true } : {}),
      ...(is_free ? { is_free: true } : {}),
      ...filters({ language: query.language }, 'language'),
      ...(q ? { OR: [{ title: containing(q) }, { short_description: containing(q) }] } : {}),
    };
    const { data, meta } = await paged(this.prisma.book, { where, include: WITH_AUTHORS, orderBy: NEWEST }, { page, per_page: perPage });
    return {
      data: data.map(publicBook), meta,
      links: {
        next: meta.current_page < meta.last_page ? `?page=${meta.current_page + 1}` : null,
        prev: meta.current_page > 1 ? `?page=${meta.current_page - 1}` : null,
      },
    };
  }

  async getBook(key: string, userId?: number): Promise<Record<string, any> | null> {
    const book = await this.prisma.book.findFirst({
      where: { ...byIdOrSlug(key), status: 'published', deleted_at: null },
      include: {
        ...WITH_AUTHORS,
        book_files: { where: { status: 'published' }, select: { id: true, book_id: true, version: true, type: true, size_bytes: true, created_at: true } },
      },
    });
    if (!book) return null;
    const { book_files: files, ...rest } = book;
    const access = userId === undefined ? 'none' : book.is_free ? 'free' : (await this.activeEntitlement(book.id, userId)) ? 'purchased' : 'none';
    return { ...publicBook(rest), files, access };
  }

  async publishBook(key: string, actorId: number, note?: string) {
    return this.review(key, actorId, 'published', note);
  }

  async unpublishBook(key: string, actorId: number, note?: string) {
    return this.review(key, actorId, 'draft', note);
  }

  private async review(key: string, actorId: number, status: 'published' | 'draft', note?: string) {
    const reviewNote = optionalText(note, 'review_note', 2000);
    const book = await findBook(this.prisma, key);
    if (book.status === status) return { id: book.id, slug: book.slug, status };
    if (status === 'draft' && book.status !== 'published') throw new UnprocessableEntityException('Only published books can be unpublished.');
    if (status === 'published' && !book.is_free && !book.price_cents) throw new UnprocessableEntityException('Set a price, or mark the book as free.');
    if (status === 'published' && !book.is_free) euro(book.currency);
    const now = new Date();
    return this.prisma.book.update({
      where: { id: book.id },
      data: { status, reviewed_by: BigInt(actorId), reviewed_at: now, review_note: reviewNote, updated_at: now },
      select: { id: true, slug: true, status: true },
    });
  }

  // ── Access ─────────────────────────────────────────────────────────────────

  async myBooks(userId: number, page = 1, perPage = 20) {
    const { data, meta } = await paged<any>(this.prisma.book_entitlements, {
      where: { user_id: BigInt(userId), revoked_at: null },
      include: { books: { select: {
        id: true, title: true, slug: true, description: true, language: true, page_count: true, is_free: true, price_cents: true, currency: true,
        status: true, deleted_at: true,
      } } },
      orderBy: [{ granted_at: 'desc' }, { id: 'desc' }],
    }, { page, per_page: perPage });
    // Who has a book keeps it after we stop showing it to others. Then it has no page.
    return { data: data.map(({ books: { deleted_at, ...book }, ...entitlement }) => ({ ...entitlement, books: { ...book, has_page: book.status === 'published' && deleted_at === null } })), meta };
  }

  async bookDownloadUrl(key: string, userId: number) {
    const entitlements = await this.prisma.book_entitlements.findMany({
      where: { user_id: BigInt(userId), revoked_at: null, books: byIdOrSlug(key) },
      select: { book_id: true, source: true, book_purchases: { select: { stripe_payment_intent_id: true } } },
    });
    const [entitlement] = entitlements;
    if (!entitlement) throw new ForbiddenException('You do not have an active entitlement for this book.');
    // Who takes the money back at the bank does not get the book as well. A gift from us stays.
    if (entitlements.every(({ source }) => source === 'paid'))
      for (const { book_purchases: purchase } of entitlements) await assertNotDisputed(this.prisma, purchase?.stripe_payment_intent_id);

    // Only a file that passed verification may be served.
    const file = await this.prisma.book_files.findFirst({
      where: { book_id: entitlement.book_id, type: 'full', status: 'published' },
      orderBy: { version: 'desc' },
      select: { path: true, filename: true },
    });
    if (!file) throw new NotFoundException('No published full-text file available for this book yet.');

    const url = await this.s3.presignDownload(file.path, 300);
    return { url, expires_in: 300, filename: file.filename };
  }

  async getEntitlement(key: string, userId: number) {
    const entitlement = await this.activeEntitlement((await findBook(this.prisma, key)).id, userId);
    return { entitlement, has_access: entitlement !== null, source: entitlement?.source ?? null };
  }

  /** Unlike Laravel, a grant also reopens access that was revoked before. */
  async grantAccess(key: string, granteeId: unknown) {
    const userId = BigInt(whole(granteeId, 'user_id', 1));
    const book = await findBook(this.prisma, key);
    if (!(await this.prisma.user.findUnique({ where: { id: userId }, select: { id: true } })))
      throw new UnprocessableEntityException('user_id does not exist.');
    const id = { user_id: userId, book_id: book.id, source: 'admin' as const };
    return this.prisma.book_entitlements.upsert({
      where: { user_id_book_id_source: id }, create: { ...id, granted_at: new Date() }, update: { revoked_at: null },
    });
  }

  async revokeAccess(entitlementId: number) {
    const entitlement = await this.prisma.book_entitlements.findUnique({ where: { id: BigInt(entitlementId) }, select: { id: true } });
    if (!entitlement) throw new NotFoundException(`Entitlement ${entitlementId} not found`);
    await this.prisma.book_entitlements.updateMany({ where: { id: entitlement.id, revoked_at: null }, data: { revoked_at: new Date() } });
    return { message: 'Entitlement revoked.' };
  }

  private activeEntitlement(bookId: bigint, userId: number) {
    return this.prisma.book_entitlements.findFirst({ where: { book_id: bookId, user_id: BigInt(userId), revoked_at: null } });
  }

  // ── Purchase ───────────────────────────────────────────────────────────────

  /** A free book is given at once. For a paid one this records the purchase that the checkout pays. */
  async purchaseBook(key: string, userId: number) {
    const book = await findBook(this.prisma, key, true);
    if (book.is_free) {
      const active = await this.activeEntitlement(book.id, userId); // staff may have given it back after revoking it
      if (active) return { entitlement: active };
      const id = { user_id: BigInt(userId), book_id: book.id, source: 'free' as const };
      const entitlement = await this.prisma.book_entitlements.upsert({
        where: { user_id_book_id_source: id }, create: { ...id, granted_at: new Date() }, update: {},
      });
      if (entitlement.revoked_at) throw new ForbiddenException('Your access to this book was revoked.');
      return { entitlement };
    }
    if (await this.activeEntitlement(book.id, userId)) return { already_purchased: true };
    return { purchase: await this.pendingPurchase(book, userId) };
  }

  async checkoutSession(key: string, userId: number) {
    const book = await findBook(this.prisma, key, true);
    if (book.is_free) throw new UnprocessableEntityException('This book is free — no payment required.');
    if (await this.activeEntitlement(book.id, userId)) return { already_purchased: true };
    if (!this.stripe.enabled) throw new ServiceUnavailableException('Payments are not configured.');

    const purchase = await this.pendingPurchase(book, userId);
    if (purchase.stripe_checkout_session_id) {
      const session = await this.stripe.retrieveSession(purchase.stripe_checkout_session_id);
      if (session?.status === 'open') return { url: session.url };
      // Paid, but the webhook has not arrived yet: a second session would charge the buyer again.
      if (session?.status === 'complete' && !(await this.stripe.paymentFailed(session))) throw new UnprocessableEntityException('This book is already paid. Access will open in a moment.');
    }

    const page = `${(process.env.APP_URL ?? 'https://arteuction.com').replace(/\/+$/, '')}/library/${book.slug}`;
    const metadata = { book_purchase_id: String(purchase.id), book_id: String(book.id) };
    const { checkout_url: url, session_id: sessionId } = await this.stripe.createCheckoutSession({
      lineItems: [{ name: book.title, amount_cents: purchase.gross_cents, currency: purchase.currency }],
      successUrl: `${page}?payment=success`, cancelUrl: `${page}?payment=cancelled`,
      clientReferenceId: `book_purchase_${purchase.id}`, metadata, paymentIntentMetadata: metadata,
      // Two clicks at the same moment must not open two pages: both could be paid.
      idempotencyKey: `book_purchase_${purchase.id}_after_${purchase.stripe_checkout_session_id ?? 'none'}`,
    });
    await this.prisma.book_purchases.update({ where: { id: purchase.id }, data: { stripe_checkout_session_id: sessionId, updated_at: new Date() } });
    return { url };
  }

  /** The open purchase of this buyer, or a new one. Simultaneous requests get the same. */
  private async pendingPurchase(book: Book, userId: number) {
    if (book.price_cents <= 0) throw new UnprocessableEntityException('This book is not currently available for purchase.');
    euro(book.currency);
    const profile = this.splitProfile();
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`;
      const open = await tx.book_purchases.findFirst({
        where: { buyer_id: BigInt(userId), book_id: book.id, status: 'pending', gross_cents: book.price_cents, currency: book.currency },
        orderBy: { id: 'desc' },
      });
      if (open) return open;
      const now = new Date();
      return tx.book_purchases.create({
        data: {
          buyer_id: BigInt(userId), book_id: book.id, status: 'pending', price_cents: book.price_cents, currency: book.currency,
          gross_cents: book.price_cents, tax_cents: 0, fee_cents: 0, split_base_cents: book.price_cents,
          profile_key: profile.key, profile_version: profile.version, author_bps: profile.artistBps, fund_bps: profile.fundBps, ops_bps: profile.opsBps,
          idempotency_key: randomUUID(), created_at: now, updated_at: now,
        },
      });
    }, { isolationLevel: 'ReadCommitted' });
  }

  private splitProfile(): SplitProfile {
    try { return SplitProfile.fromKey(this.bookProfile); } catch {
      throw new ServiceUnavailableException('Books cannot be bought yet: the split of the price is not decided.');
    }
  }

  // ── Reviews ────────────────────────────────────────────────────────────────

  async getBookReviews(key: string, page = 1, perPage = 20) {
    const book = await findBook(this.prisma, key, true);
    return this.reviews({ book_id: book.id, is_approved: true, deleted_at: null }, [{ approved_at: 'desc' }, { id: 'desc' }], page, perPage);
  }

  async pendingReviews(key: string, page = 1, perPage = 50) {
    const book = await findBook(this.prisma, key);
    return this.reviews({ book_id: book.id, is_approved: false, deleted_at: null }, [{ created_at: 'asc' }, { id: 'asc' }], page, perPage);
  }

  private async reviews(where: Prisma.book_reviewsWhereInput, orderBy: object[], page: number, perPage: number) {
    const result = await paged(this.prisma.book_reviews, { where, orderBy, select: REVIEW }, { page, per_page: perPage });
    return { ...result, data: result.data.map(withUser) };
  }

  async createReview(key: string, userId: number, dto: { rating?: number; headline?: string; body?: string }) {
    const book = await findBook(this.prisma, key, true);
    const rating = whole(dto?.rating, 'rating', 1, 5);
    const headline = optionalText(dto.headline, 'headline', 160);
    const body = optionalText(dto.body, 'body', 5000);
    if (!book.is_free && !(await this.activeEntitlement(book.id, userId)))
      throw new UnprocessableEntityException('You must purchase this book before leaving a review.');
    const now = new Date();
    try {
      return withUser(await this.prisma.book_reviews.create({
        data: { book_id: book.id, user_id: BigInt(userId), rating, headline, body, is_approved: false, created_at: now, updated_at: now }, select: REVIEW,
      }));
    } catch (err: any) {
      if (err?.code === 'P2002') throw new UnprocessableEntityException('You have already submitted a review for this book.');
      throw err;
    }
  }

  async approveReview(key: string, reviewId: number, moderatorId: number) {
    return this.withReview(key, reviewId, async (tx, review) => {
      if (!review.is_approved) {
        const now = new Date();
        await tx.book_reviews.update({ where: { id: review.id }, data: { is_approved: true, approved_by: BigInt(moderatorId), approved_at: now, updated_at: now } });
        await this.refreshRating(tx, review.book_id);
      }
      return withUser(await tx.book_reviews.findUniqueOrThrow({ where: { id: review.id }, select: REVIEW }));
    });
  }

  /** Moderators remove any review, the author only their own before it is approved. */
  async deleteReview(key: string, reviewId: number, user: User) {
    return this.withReview(key, reviewId, async (tx, review) => {
      if (!isModerator(user.role) && (review.user_id !== BigInt(user.id) || review.is_approved))
        throw new ForbiddenException('You can only remove your own review before it is approved.');
      await tx.book_reviews.update({ where: { id: review.id }, data: { deleted_at: new Date() } });
      if (review.is_approved) await this.refreshRating(tx, review.book_id);
      return { rejected: true };
    });
  }

  private withReview<T>(key: string, reviewId: number, work: (tx: Tx, review: { id: bigint; book_id: bigint; user_id: bigint; is_approved: boolean }) => Promise<T>) {
    return this.prisma.$transaction(async (tx) => {
      const book = await findBook(tx, key);
      await tx.$queryRaw`SELECT id FROM books WHERE id = ${book.id} FOR UPDATE`; // the rating is computed by one at a time
      const review = await tx.book_reviews.findFirst({ where: { id: BigInt(reviewId), book_id: book.id, deleted_at: null } });
      if (!review) throw new NotFoundException(`Review ${reviewId} not found`);
      return work(tx, review);
    }, { isolationLevel: 'ReadCommitted' });
  }

  private async refreshRating(tx: Tx, bookId: bigint): Promise<void> {
    await tx.$executeRaw`
      UPDATE books b
      SET b.avg_rating   = (SELECT ROUND(AVG(r.rating), 2) FROM book_reviews r WHERE r.book_id = b.id AND r.is_approved = 1 AND r.deleted_at IS NULL),
          b.review_count = (SELECT COUNT(*)                FROM book_reviews r WHERE r.book_id = b.id AND r.is_approved = 1 AND r.deleted_at IS NULL)
      WHERE b.id = ${bookId}`;
  }
}

function withUser({ users_book_reviews_user_idTousers: user, ...review }: any) {
  return { ...review, user };
}
