import { randomUUID } from 'crypto';
import { Injectable, NotFoundException, ServiceUnavailableException, UnprocessableEntityException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { euro, flag, oneOf, optionalText, optionalWhole, text, whole } from '../common/input';
import { freshSlug } from '../common/slug';
import { PrismaService } from '../prisma.service';
import { S3Service } from '../s3/s3.service';
import { assertManages, findBook, isLibraryStaff } from './book-access';

type User = { id: number; role: string };
type Json = Record<string, any>;
const FILE_TYPES = ['full', 'preview', 'audio_preview', 'cover'] as const;
const MAX_BYTES = 524_288_000; // 500 MB

/** Books, their authors and their files, for the owner of a book and for staff. */
@Injectable()
export class BookContentService {
  constructor(private readonly prisma: PrismaService, private readonly s3: S3Service) {}

  // ── Books (staff) ──────────────────────────────────────────────────────────

  async createBook(dto: Json) {
    const ownerId = BigInt(whole(dto?.owner_id, 'owner_id', 1));
    const title = text(dto.title, 'title', 255);
    const data = bookFields(dto);
    const categories = await this.categoryIds(dto);
    const currency = euro(dto.currency || undefined);
    if (!(await this.prisma.user.findUnique({ where: { id: ownerId }, select: { id: true } })))
      throw new UnprocessableEntityException('owner_id does not exist.');
    const now = new Date();
    return { data: await this.prisma.book.create({
      data: { ...data, title, owner_id: ownerId, currency, slug: freshSlug(title, 'book'), status: 'draft', created_at: now, updated_at: now,
        ...(categories && { book_category_book: { create: categories.map((id) => ({ book_category_id: id })) } }) },
    }) };
  }

  async updateBook(key: string, dto: Json) {
    // A book from before the rule can have another currency. Look at its price too when you change it.
    const data = { ...bookFields(dto), ...(dto?.title === undefined ? {} : { title: text(dto.title, 'title', 255) }), ...(dto?.currency == null ? {} : { currency: euro(dto.currency) }) };
    const categories = await this.categoryIds(dto);
    const book = await findBook(this.prisma, key);
    if (book.status === 'published' && !(data.is_free ?? book.is_free) && !(data.price_cents ?? book.price_cents)) throw new UnprocessableEntityException('Set a price, or mark the book as free.');
    return { data: await this.prisma.book.update({
      where: { id: book.id },
      data: { ...data, updated_at: new Date(), ...(categories && { book_category_book: { deleteMany: {}, create: categories.map((id) => ({ book_category_id: id })) } }) },
    }) };
  }

  /** All categories of the book. Without `category_ids` they stay as they are. */
  private async categoryIds(dto: Json): Promise<bigint[] | undefined> {
    const given = dto?.category_ids;
    if (given === undefined) return undefined;
    if (!Array.isArray(given) || given.length > 50) throw new UnprocessableEntityException('category_ids must be a list of at most 50 numbers.');
    const ids = [...new Set(given.map((id) => whole(id, 'category_ids', 1)))].map(BigInt);
    if (await this.prisma.book_categories.count({ where: { id: { in: ids } } }) !== ids.length) throw new UnprocessableEntityException('category_ids has a category that does not exist.');
    return ids;
  }

  // ── Authors ────────────────────────────────────────────────────────────────

  /** Of a book that is not published only its owner and staff see them. */
  async authors(key: string, user: User | null = null) {
    let book = await findBook(this.prisma, key);
    if (book.status !== 'published' && !(user && (isLibraryStaff(user.role) || book.owner_id === BigInt(user.id)))) book = await findBook(this.prisma, key, true);
    return { data: await this.prisma.bookAuthor.findMany({ where: { book_id: book.id }, orderBy: { sort_order: 'asc' }, include: AUTHOR }) };
  }

  async addAuthor(key: string, user: User, dto: Json) {
    const authorId = BigInt(whole(dto?.author_id, 'author_id', 1));
    const share = whole(dto.share_bps, 'share_bps', 1, 10_000);
    const order = optionalWhole(dto.sort_order, 'sort_order', 1, 255);
    return this.withManagedBook(key, user, async (tx, bookId) => {
      if (!(await tx.user.findUnique({ where: { id: authorId }, select: { id: true } }))) throw new UnprocessableEntityException('author_id does not exist.');
      const others = await tx.bookAuthor.findMany({ where: { book_id: bookId }, select: { author_id: true, share_bps: true } });
      if (others.some((a) => a.author_id === authorId)) throw new UnprocessableEntityException('This author is already listed on the book.');
      assertShares(others, share);
      const now = new Date();
      return tx.bookAuthor.create({
        data: { book_id: bookId, author_id: authorId, share_bps: share, sort_order: order ?? others.length + 1, created_at: now, updated_at: now }, include: AUTHOR,
      });
    });
  }

  async updateAuthor(key: string, bookAuthorId: number, user: User, dto: Json) {
    const share = dto?.share_bps === undefined ? undefined : whole(dto.share_bps, 'share_bps', 1, 10_000);
    const order = dto?.sort_order === undefined ? undefined : whole(dto.sort_order, 'sort_order', 1, 255);
    return this.withManagedBook(key, user, async (tx, bookId) => {
      const all = await tx.bookAuthor.findMany({ where: { book_id: bookId }, select: { id: true, share_bps: true } });
      if (!all.some((a) => a.id === BigInt(bookAuthorId))) throw new NotFoundException(`Author entry ${bookAuthorId} not found`);
      if (share !== undefined) assertShares(all.filter((a) => a.id !== BigInt(bookAuthorId)), share);
      return tx.bookAuthor.update({ where: { id: BigInt(bookAuthorId) }, data: { share_bps: share, sort_order: order, updated_at: new Date() }, include: AUTHOR });
    });
  }

  async removeAuthor(key: string, bookAuthorId: number, user: User): Promise<void> {
    await this.withManagedBook(key, user, async (tx, bookId) => {
      const { count } = await tx.bookAuthor.deleteMany({ where: { id: BigInt(bookAuthorId), book_id: bookId } });
      if (count === 0) throw new NotFoundException(`Author entry ${bookAuthorId} not found`);
    });
  }

  // ── Files ──────────────────────────────────────────────────────────────────

  async files(key: string, user: User) {
    const book = await findBook(this.prisma, key);
    assertManages(book, user);
    return { data: await this.prisma.book_files.findMany({ where: { book_id: book.id }, orderBy: [{ version: 'desc' }, { id: 'desc' }] }) };
  }

  /** Step 1: the browser gets a URL to upload the file to a private staging place. */
  async uploadIntent(key: string, user: User, dto: Json) {
    const filename = text(dto?.filename, 'filename', 255);
    const type = oneOf(dto.type, 'type', FILE_TYPES);
    const mime = text(dto.mime, 'mime', 100);
    if (!/^[\w.+-]+\/[\w.+-]+$/.test(mime)) throw new UnprocessableEntityException('mime must be a media type, such as application/pdf.');
    const size = whole(dto.size_bytes, 'size_bytes', 1, MAX_BYTES);
    const sha256 = text(dto.sha256, 'sha256', 64).toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(sha256)) throw new UnprocessableEntityException('sha256 must have 64 hexadecimal digits.');

    const file = await this.withManagedBook(key, user, async (tx, bookId) => {
      if (!this.s3.enabled) throw new ServiceUnavailableException('File storage is not configured.');
      const last = await tx.book_files.aggregate({ where: { book_id: bookId, type }, _max: { version: true } });
      return tx.book_files.create({
        data: {
          book_id: bookId, uploaded_by: BigInt(user.id), disk: 's3', path: `books/staging/${bookId}/${randomUUID()}/${safeName(filename)}`,
          filename, mime, size_bytes: BigInt(size), sha256, type, version: (last._max.version ?? 0) + 1, status: 'processing',
        },
      });
    });
    return { data: file, upload_url: await this.s3.presignUpload(file.path, mime, size, 300) };
  }

  /** Step 2: a file is published only when the stored object is the announced one. */
  async completeUpload(fileId: number, user: User) {
    const file = await this.prisma.book_files.findUnique({ where: { id: BigInt(fileId) }, include: { books: { select: { owner_id: true } } } });
    if (!file) throw new NotFoundException(`File ${fileId} not found`);
    assertManages(file.books, user);
    if (file.status !== 'processing') throw new UnprocessableEntityException('Only files in processing status can be completed.');
    const staging = `books/staging/${file.book_id}/`;
    if (!file.path.startsWith(staging)) throw new UnprocessableEntityException('The file was not uploaded through an upload intent.');
    if (!this.s3.enabled) throw new ServiceUnavailableException('File storage is not configured.');

    const stored = await this.s3.inspect(file.path, MAX_BYTES);
    if (!stored) throw new UnprocessableEntityException('Uploaded object not found in staging storage. Please retry the upload.');
    if (stored.sha256 !== file.sha256 || BigInt(stored.size) !== file.size_bytes) {
      await this.prisma.book_files.updateMany({ where: { id: file.id, status: 'processing' }, data: { status: 'rejected' } });
      throw new UnprocessableEntityException('The uploaded file is not the announced one. It was rejected.');
    }

    const published = `books/published/${file.book_id}/${file.id}/${safeName(file.filename)}`;
    // Only the inspected bytes are copied: the upload URL may still be valid and replace the object.
    await this.s3.copy(file.path, published, stored.etag);
    const { count } = await this.prisma.book_files.updateMany({ where: { id: file.id, status: 'processing' }, data: { path: published, status: 'published' } });
    if (count === 0) throw new UnprocessableEntityException('The file was changed in the meantime.');
    await this.s3.remove(file.path).catch(() => undefined); // the published copy is what counts
    return { data: await this.prisma.book_files.findUniqueOrThrow({ where: { id: file.id } }) };
  }

  /** Withdraws a file. Publishing happens only through completeUpload, which checks the content. */
  async updateFile(key: string, fileId: number, user: User, dto: Json) {
    if (oneOf(dto?.status, 'status', ['processing', 'published', 'rejected']) !== 'rejected')
      throw new UnprocessableEntityException('A file is published by completing its upload. Here it can only be rejected.');
    return this.withManagedBook(key, user, async (tx, bookId) => {
      const { count } = await tx.book_files.updateMany({ where: { id: BigInt(fileId), book_id: bookId }, data: { status: 'rejected' } });
      if (count === 0) throw new NotFoundException(`File ${fileId} not found`);
      return { data: await tx.book_files.findUniqueOrThrow({ where: { id: BigInt(fileId) } }) };
    });
  }

  async deleteFile(key: string, fileId: number, user: User): Promise<void> {
    await this.withManagedBook(key, user, async (tx, bookId) => {
      const file = await tx.book_files.findFirst({ where: { id: BigInt(fileId), book_id: bookId }, select: { id: true, status: true } });
      if (!file) throw new NotFoundException(`File ${fileId} not found`);
      if (file.status === 'published') throw new UnprocessableEntityException('Published files cannot be deleted; mark them rejected instead.');
      await tx.book_files.delete({ where: { id: file.id } });
    });
  }

  /** The lock makes shares and file versions consistent when two people work on one book. */
  private withManagedBook<T>(key: string, user: User, work: (tx: Prisma.TransactionClient, bookId: bigint) => Promise<T>): Promise<T> {
    return this.prisma.$transaction(async (tx) => {
      const book = await findBook(tx, key);
      assertManages(book, user);
      await tx.$queryRaw`SELECT id FROM books WHERE id = ${book.id} FOR UPDATE`;
      return work(tx, book.id);
    }, { isolationLevel: 'ReadCommitted' });
  }
}

const AUTHOR = { author: { select: { id: true, name: true } } };

function assertShares(others: { share_bps: number }[], share: number): void {
  const total = others.reduce((sum, a) => sum + a.share_bps, share);
  if (total > 10_000) throw new UnprocessableEntityException(`The shares of all authors would be ${total} bps, more than 10000.`);
}

/** Letters, digits, dot and dash only, so a file name cannot leave its folder. */
const safeName = (filename: string) => filename.replace(/[^A-Za-z0-9.-]+/g, '_').replace(/\.{2,}/g, '.').slice(-120);

function bookFields(dto: Json = {}) {
  const data: Json = {};
  const set = (field: string, read: (value: unknown) => unknown) => { if (dto[field] !== undefined) data[field] = read(dto[field]); };
  for (const [field, max] of [['description', 65_000], ['short_description', 500], ['isbn', 20], ['publisher', 200], ['language', 10], ['edition', 50], ['country_origin', 60]] as const)
    set(field, (v) => optionalText(v, field, max));
  set('page_count', (v) => optionalWhole(v, 'page_count', 1, 65_535));
  set('publication_year', (v) => optionalWhole(v, 'publication_year', 1901, 2155)); // the range of the YEAR column
  set('price_cents', (v) => optionalWhole(v, 'price_cents', 0, 99_999_999) ?? 0);
  set('preview_pages', (v) => optionalWhole(v, 'preview_pages', 0, 65_535) ?? 0);
  set('is_free', (v) => flag(v, 'is_free'));
  set('is_featured', (v) => flag(v, 'is_featured'));
  return data as { price_cents?: number; is_free?: boolean };
}
