/**
 * The library on a real MariaDB: catalogue, access, purchases, reviews, authors, files and categories.
 * Stripe and the file storage are faked.
 *
 * Requires DATABASE_URL pointing to a migrated database named exactly arteuction_test.
 */
import { jest } from '@jest/globals';
import { ForbiddenException, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { BookCategoryService } from '../book-category/book-category.service';
import { PrismaService } from '../prisma.service';
import { BookContentService } from './book-content.service';
import { LibraryService } from './library.service';

const describeWithDb = process.env.DATABASE_URL ? describe : describe.skip;
const P = 'libdb'; // prefix of every row this suite creates
const fn = () => jest.fn() as any;
const SHA = 'a'.repeat(64);

/** As if the split of book sales was decided (L2). */
class OpenLibrary extends LibraryService { protected override readonly bookProfile = 'library_80_10_10'; }

describeWithDb('Library on MariaDB', () => {
  let db: PrismaService; let library: LibraryService; let closed: LibraryService; let content: BookContentService; let categories: BookCategoryService;
  const user = {} as Record<'owner' | 'reader' | 'other' | 'admin' | 'curator', { id: number; role: string }>;
  const stripe = { enabled: true, createCheckoutSession: fn(), retrieveSession: fn() };
  const s3 = { enabled: true, presignUpload: fn(), presignDownload: fn(), inspect: fn(), copy: fn(), remove: fn() };
  let n = 0;

  beforeAll(async () => {
    db = new PrismaService();
    await db.$connect();
    const [{ name }] = await db.$queryRaw<[{ name: string }]>`SELECT DATABASE() AS name`;
    if (name !== 'arteuction_test') throw new Error(`Refusing to write to database "${name}"`);
    await cleanup();
    library = new OpenLibrary(db, s3 as any, stripe as any); closed = new LibraryService(db, s3 as any, stripe as any);
    content = new BookContentService(db, s3 as any); categories = new BookCategoryService(db);
    for (const [key, role] of [['owner', 'artist'], ['reader', 'buyer'], ['other', 'buyer'], ['admin', 'admin'], ['curator', 'curator']] as const) {
      const row = await db.user.create({ data: { name: key, email: `${P}-${key}@test.invalid`, password: 'x', role } as any });
      user[key] = { id: Number(row.id), role };
    }
  }, 60_000);
  beforeEach(() => {
    jest.resetAllMocks();
    s3.remove.mockResolvedValue(undefined);
    s3.presignUpload.mockImplementation(async (key: string) => `https://s3.test/${key}`);
  });
  afterAll(async () => { await cleanup(); await db.$disconnect(); }, 60_000);

  async function cleanup() {
    const books = `(SELECT id FROM books WHERE slug LIKE '${P}-%')`;
    await db.$transaction(async (tx) => {
      await tx.$executeRawUnsafe('SET FOREIGN_KEY_CHECKS = 0');
      for (const sql of [
        ...['book_entitlements', 'book_purchases', 'book_reviews', 'book_files', 'book_authors', 'book_category_book'].map((t) => `DELETE FROM ${t} WHERE book_id IN ${books}`),
        `DELETE FROM books WHERE slug LIKE '${P}-%'`,
        `DELETE FROM book_categories WHERE slug LIKE '${P}-%'`,
        `DELETE FROM users WHERE email LIKE '${P}-%'`,
      ]) await tx.$executeRawUnsafe(sql);
      await tx.$executeRawUnsafe('SET FOREIGN_KEY_CHECKS = 1');
    }, { timeout: 30_000 });
  }

  async function newBook(extra: object = {}): Promise<{ id: bigint; slug: string }> {
    return db.book.create({
      data: { owner_id: BigInt(user.owner.id), title: 'Book', slug: `${P}-${++n}`, status: 'published', price_cents: 1500, currency: 'EUR', access_password: 'secret', ...extra } as any,
    });
  }

  it('shows published books without the access password, by slug or id', async () => {
    const book = await newBook();
    const draft = await newBook({ status: 'draft' });
    const shown = await library.getBook(book.slug);
    expect(shown).toMatchObject({ slug: book.slug, access: 'none', files: [], book_authors: [] });
    expect(shown).not.toHaveProperty('access_password');
    expect((await library.getBook(String(book.id), user.reader.id))!.id).toBe(book.id);
    expect(await library.getBook(draft.slug)).toBeNull();
    const listed = (await library.listBooks({ perPage: 100 })).data.filter((b) => b.slug.startsWith(P));
    expect(listed.map((b) => b.slug)).toEqual([book.slug]);
    expect(listed[0]).not.toHaveProperty('access_password');
  });

  it('a parameter that was sent twice, or an empty one, does not disturb the list', async () => {
    const book = await newBook({ language: 'bg', title: `${P} sea` });
    const found = async (query: object) => (await library.listBooks({ perPage: 100, ...query })).data.some((b) => b.id === book.id);
    expect(await found({ q: `${P} SEA`, language: 'bg' })).toBe(true);
    expect([await found({ language: 'en' }), await found({ q: `${P} lake` })]).toEqual([false, false]);
    expect([await found({ q: ['a', 'b'], language: ['bg', 'en'] }), await found({ q: '  ', language: '' })]).toEqual([true, true]);
  });

  it('a reader keeps a book that has no page any more', async () => {
    const book = await newBook();
    await library.grantAccess(book.slug, user.reader.id);
    const mine = async () => (await library.myBooks(user.reader.id, 1, 100)).data.find((e: any) => e.book_id === book.id)?.books;
    expect(await mine()).toMatchObject({ title: 'Book', has_page: true });
    expect(await mine()).not.toHaveProperty('deleted_at');
    await library.unpublishBook(book.slug, user.admin.id);
    expect(await mine()).toMatchObject({ has_page: false });
  });

  it('publishing records who decided', async () => {
    const book = await newBook({ status: 'draft' });
    await library.publishBook(book.slug, user.admin.id, 'fine');
    expect(await db.book.findUniqueOrThrow({ where: { id: book.id } })).toMatchObject({ status: 'published', reviewed_by: BigInt(user.admin.id), review_note: 'fine' });
    expect((await library.unpublishBook(book.slug, user.admin.id)).status).toBe('draft');
    await expect(library.publishBook(`${P}-missing`, user.admin.id)).rejects.toThrow(NotFoundException);
    const forgotten = await newBook({ status: 'draft', price_cents: 0, is_free: false });
    await expect(library.publishBook(forgotten.slug, user.admin.id)).rejects.toThrow('Set a price');

    // A book from before the rule is for sale only after staff have set the currency to EUR.
    await db.book.update({ where: { id: book.id }, data: { currency: 'BGN' } });
    await expect(library.publishBook(book.slug, user.admin.id)).rejects.toThrow('currency must be EUR.');
    expect((await content.updateBook(book.slug, { currency: 'EUR', price_cents: 800 })).data).toMatchObject({ currency: 'EUR', price_cents: 800 });
    await library.publishBook(book.slug, user.admin.id);
  });

  it('a free book is given once, and not again after it was revoked', async () => {
    const book = await newBook({ is_free: true });
    const { entitlement } = await library.purchaseBook(book.slug, user.reader.id) as any;
    await library.purchaseBook(book.slug, user.reader.id);
    expect(await db.book_entitlements.count({ where: { book_id: book.id } })).toBe(1);
    expect((await library.getEntitlement(book.slug, user.reader.id)).has_access).toBe(true);
    await library.revokeAccess(Number(entitlement.id));
    expect((await library.getEntitlement(book.slug, user.reader.id)).has_access).toBe(false);
    await expect(library.purchaseBook(book.slug, user.reader.id)).rejects.toThrow(ForbiddenException);
    await expect(library.checkoutSession(book.slug, user.reader.id)).rejects.toThrow(UnprocessableEntityException);
  });

  it('staff can give access again after revoking it', async () => {
    const book = await newBook();
    const granted = await library.grantAccess(book.slug, user.reader.id);
    await library.revokeAccess(Number(granted.id));
    expect((await library.grantAccess(book.slug, user.reader.id)).revoked_at).toBeNull();
    expect(await library.checkoutSession(book.slug, user.reader.id)).toEqual({ already_purchased: true });
    expect((await library.myBooks(user.reader.id, 1, 100)).data.some((e) => e.book_id === book.id)).toBe(true);
    await expect(library.grantAccess(book.slug, 999_999_999)).rejects.toThrow(UnprocessableEntityException);
  });

  describe('purchases', () => {
    it('stay closed while the split is not decided', async () => {
      const book = await newBook();
      await expect(closed.checkoutSession(book.slug, user.reader.id)).rejects.toMatchObject({ status: 503 });
      await expect(closed.purchaseBook(book.slug, user.reader.id)).rejects.toMatchObject({ status: 503 });
      expect(stripe.createCheckoutSession).not.toHaveBeenCalled();
      expect(await db.book_purchases.count({ where: { book_id: book.id } })).toBe(0);
    });

    it('the checkout pays one recorded purchase, and its open session is used again', async () => {
      const book = await newBook();
      await Promise.all([1, 2].map(() => library.purchaseBook(book.slug, user.reader.id)));
      stripe.createCheckoutSession.mockResolvedValue({ checkout_url: 'https://pay/1', session_id: `cs_${P}_${n}` });
      expect(await library.checkoutSession(book.slug, user.reader.id)).toEqual({ url: 'https://pay/1' });
      const [purchase, ...more] = await db.book_purchases.findMany({ where: { book_id: book.id } });
      expect(more).toEqual([]);
      expect(purchase).toMatchObject({ status: 'pending', gross_cents: 1500, split_base_cents: 1500, author_bps: 8000, fund_bps: 1000, ops_bps: 1000 });
      const metadata = { book_purchase_id: String(purchase.id), book_id: String(book.id) };
      expect(stripe.createCheckoutSession.mock.calls).toEqual([[expect.objectContaining({ metadata, paymentIntentMetadata: metadata })]]);

      stripe.retrieveSession.mockResolvedValueOnce({ status: 'open', url: 'https://pay/1' });
      expect(await library.checkoutSession(book.slug, user.reader.id)).toEqual({ url: 'https://pay/1' });
      stripe.retrieveSession.mockResolvedValueOnce({ status: 'complete' });
      await expect(library.checkoutSession(book.slug, user.reader.id)).rejects.toThrow('already paid');
      expect(stripe.createCheckoutSession).toHaveBeenCalledTimes(1);
    });
  });

  it('only readers review, once, and only approved reviews count', async () => {
    const book = await newBook();
    await expect(library.createReview(book.slug, user.reader.id, { rating: 5 })).rejects.toThrow('must purchase');
    for (const u of [user.reader, user.other]) await library.grantAccess(book.slug, u.id);
    await expect(library.createReview(book.slug, user.reader.id, { rating: 6 })).rejects.toThrow(UnprocessableEntityException);
    const five = await library.createReview(book.slug, user.reader.id, { rating: 5, headline: 'Good' });
    const four = await library.createReview(book.slug, user.other.id, { rating: 4 });
    await expect(library.createReview(book.slug, user.reader.id, { rating: 1 })).rejects.toThrow('already');
    expect((await library.getBookReviews(book.slug)).data).toEqual([]);
    expect((await library.pendingReviews(book.slug)).meta.total).toBe(2);

    await Promise.all([five, four].map((r) => library.approveReview(book.slug, Number(r.id), user.curator.id)));
    const rated = await db.book.findUniqueOrThrow({ where: { id: book.id } });
    expect([Number(rated.avg_rating), rated.review_count]).toEqual([4.5, 2]);
    await expect(library.deleteReview(book.slug, Number(five.id), user.reader)).rejects.toThrow(ForbiddenException);
    await library.deleteReview(book.slug, Number(five.id), user.curator);
    expect((await library.getBookReviews(book.slug)).data).toMatchObject([{ rating: 4, user: { name: 'other' } }]);
    expect(Number((await db.book.findUniqueOrThrow({ where: { id: book.id } })).avg_rating)).toBe(4);
  });

  it('the shares of authors never exceed 100%, also when added at once', async () => {
    const book = await newBook();
    await expect(content.addAuthor(book.slug, user.reader, { author_id: user.reader.id, share_bps: 1 })).rejects.toThrow(ForbiddenException);
    const results = await Promise.allSettled([user.reader, user.other].map((u) => content.addAuthor(book.slug, user.owner, { author_id: u.id, share_bps: 6000 })));
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    const { data: [first] } = await content.authors(book.slug);
    expect(first.author).not.toHaveProperty('email');
    await expect(content.updateAuthor(book.slug, Number(first.id), user.owner, { share_bps: 10_001 })).rejects.toThrow(UnprocessableEntityException);
    expect((await content.updateAuthor(book.slug, Number(first.id), user.owner, { share_bps: 10_000 })).share_bps).toBe(10_000);
    await content.removeAuthor(book.slug, Number(first.id), user.owner);
    await expect(content.removeAuthor(book.slug, Number(first.id), user.owner)).rejects.toThrow(NotFoundException);
  });

  describe('files', () => {
    const intent = (slug: string, extra: object = {}) =>
      content.uploadIntent(slug, user.owner, { filename: '../../Книга 1.pdf', type: 'full', mime: 'application/pdf', size_bytes: 10, sha256: SHA, ...extra });

    it('a file is published only after its content was checked', async () => {
      const book = await newBook();
      await expect(content.uploadIntent(book.slug, user.reader, { filename: 'a', type: 'full', mime: 'a/b', size_bytes: 1, sha256: SHA })).rejects.toThrow(ForbiddenException);
      const { data: file, upload_url } = await intent(book.slug);
      expect(file.path).toMatch(new RegExp(`^books/staging/${book.id}/[0-9a-f-]{36}/[A-Za-z0-9._-]+$`));
      expect(file.path).not.toContain('..');
      expect(upload_url).toContain(file.path);
      const id = Number(file.id);
      await expect(content.updateFile(book.slug, id, user.owner, { status: 'published' })).rejects.toThrow(UnprocessableEntityException);

      await library.grantAccess(book.slug, user.reader.id);
      await expect(library.bookDownloadUrl(book.slug, user.reader.id)).rejects.toThrow(NotFoundException);
      s3.inspect.mockResolvedValueOnce(null);
      await expect(content.completeUpload(id, user.owner)).rejects.toThrow('not found in staging');
      s3.inspect.mockResolvedValueOnce({ size: 10, sha256: SHA, etag: '"e1"' });
      const { data: done } = await content.completeUpload(id, user.owner);
      expect(done).toMatchObject({ status: 'published', path: expect.stringMatching(`^books/published/${book.id}/${id}/`) });
      expect(s3.copy).toHaveBeenCalledWith(file.path, done.path, '"e1"');
      s3.presignDownload.mockResolvedValueOnce('https://s3.test/get');
      expect(await library.bookDownloadUrl(String(book.id), user.reader.id)).toMatchObject({ url: 'https://s3.test/get' });
      await expect(library.bookDownloadUrl(book.slug, user.other.id)).rejects.toThrow(ForbiddenException);
      await expect(content.deleteFile(book.slug, id, user.owner)).rejects.toThrow('Published files');
      await content.updateFile(book.slug, id, user.owner, { status: 'rejected' });
      await content.deleteFile(book.slug, id, user.owner);
      expect((await content.files(book.slug, user.owner)).data).toEqual([]);
    });

    it.each([[{ size: 10, sha256: 'b'.repeat(64) }], [{ size: 11, sha256: SHA }]])('different content %j is rejected', async (stored) => {
      const book = await newBook();
      const { data: file } = await intent(book.slug);
      expect((await intent(book.slug)).data.version).toBe(2);
      s3.inspect.mockResolvedValueOnce({ ...stored, etag: '"e"' });
      await expect(content.completeUpload(Number(file.id), user.owner)).rejects.toThrow('rejected');
      expect(s3.copy).not.toHaveBeenCalled();
      expect((await db.book_files.findUniqueOrThrow({ where: { id: file.id } })).status).toBe('rejected');
      await expect(content.completeUpload(Number(file.id), user.owner)).rejects.toThrow('processing');
    });
  });

  it('staff create and change books', async () => {
    await expect(content.createBook({ owner_id: user.owner.id, title: 'x', price_cents: 1.5 })).rejects.toThrow(UnprocessableEntityException);
    await expect(content.createBook({ owner_id: user.owner.id, title: 'x', currency: 'USD' })).rejects.toThrow('currency must be EUR.');
    const { data } = await content.createBook({ owner_id: user.owner.id, title: `${P} Изкуство`, price_cents: 900, publication_year: 2020 });
    expect(data).toMatchObject({ status: 'draft', currency: 'EUR', price_cents: 900, publication_year: 2020 });
    expect((await content.updateBook(String(data.id), { is_featured: true, status: 'published' })).data).toMatchObject({ is_featured: true, status: 'draft' });
  });

  it('categories form a tree with counts of published books', async () => {
    const root  = await categories.create({ name: `${P} Root` });
    const child = await categories.create({ name: `${P} Child`, parent_id: Number(root.id) });
    await expect(categories.create({ name: `${P} Root` })).rejects.toThrow('already used');
    await expect(categories.update(root.slug, { parent_id: Number(child.id) })).rejects.toThrow('own parent');
    for (const status of ['published', 'draft']) {
      const book = await newBook({ status });
      await db.book_category_book.create({ data: { book_id: book.id, book_category_id: child.id } });
    }
    const listed = (await categories.listCategories()).data.find((c) => c.id === root.id);
    expect(listed).toMatchObject({ book_count: 0, children: [{ slug: child.slug, book_count: 1 }] });
    expect(await categories.getCategory(child.slug)).toMatchObject({ parent: { slug: root.slug } });
    expect((await categories.getCategoryBooks(String(child.id))).meta.total).toBe(1);
    await categories.deactivate(child.slug);
    await expect(categories.getCategory(child.slug)).rejects.toThrow(NotFoundException);
  });
});
