/**
 * The lists of the admin pages on a real MariaDB, and the review of evidence.
 *
 * Requires DATABASE_URL pointing to a migrated database named exactly arteuction_test.
 */
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { ROLES_KEY } from '../auth/roles.decorator';
import { RolesGuard } from '../auth/roles.guard';
import { ArtworkService } from '../artwork/artwork.service';
import { ConsignmentService } from '../consignment/consignment.service';
import { DisputeService } from '../dispute/dispute.service';
import { BookContentService } from '../library/book-content.service';
import { PrismaService } from '../prisma.service';
import { AdminService } from './admin.service';
import { PanelController } from './panel.controller';
import { PanelService } from './panel.service';

it('the routes of the panel are for admins only, not for operators', () => {
  expect(Reflect.getMetadata(ROLES_KEY, PanelController)).toEqual(['admin']);
  expect(Reflect.getMetadata(GUARDS_METADATA, PanelController)).toEqual([JwtAuthGuard, RolesGuard]);
  const { constructor: _, ...routes } = Object.getOwnPropertyDescriptors(PanelController.prototype);
  for (const { value } of Object.values(routes)) expect(Reflect.getMetadata(ROLES_KEY, value)).toBeUndefined(); // no exceptions
});

const describeWithDb = process.env.DATABASE_URL ? describe : describe.skip;
const P = 'panel'; // prefix of every row this suite creates

describeWithDb('Admin pages on MariaDB', () => {
  let db: PrismaService; let panel: PanelService; let admin: AdminService;
  let ana: bigint; let boss: bigint; let sea: bigint; let stone: bigint;

  beforeAll(async () => {
    db = new PrismaService();
    await db.$connect();
    const [{ name }] = await db.$queryRaw<[{ name: string }]>`SELECT DATABASE() AS name`;
    if (name !== 'arteuction_test') throw new Error(`Refusing to write to database "${name}"`);
    await cleanup();
    panel = new PanelService(db); admin = new AdminService(db);
    const now = new Date('2026-12-01T10:00:00Z'); const later = new Date('2026-12-02T10:00:00Z');
    const user = async (key: string, role: any) =>
      (await db.user.create({ data: { name: `${P} ${key}`, email: `${P}-${key}@test.invalid`, password: 'x', role, created_at: now } })).id;
    [ana, boss] = [await user('Ana', 'artist'), await user('Boss', 'admin')];
    const artwork = async (key: string, status: any, created_at: Date) =>
      (await db.artworks.create({ data: { title: `${P} ${key}`, slug: `${P}-${key}`, status, medium: 'painting', user_id: ana, created_at } })).id;
    [sea, stone] = [await artwork('Sea', 'draft', now), await artwork('Stone', 'listed', later)];
  }, 60_000);
  afterAll(async () => { await cleanup(); await db.$disconnect(); }, 60_000);

  async function cleanup() {
    const users = `(SELECT id FROM users WHERE email LIKE '${P}-%')`;
    await db.$transaction(async (tx) => {
      await tx.$executeRawUnsafe('SET FOREIGN_KEY_CHECKS = 0');
      for (const sql of [
        `DELETE FROM admin_audit_log WHERE actor_id IN ${users}`,
        `DELETE FROM disputes WHERE opened_by IN ${users}`,
        `DELETE FROM consignments WHERE owner_id IN ${users}`,
        `DELETE FROM book_category_book WHERE book_category_id IN (SELECT id FROM book_categories WHERE slug LIKE '${P}-%')`,
        `DELETE FROM book_categories WHERE slug LIKE '${P}-%'`,
        ...['book_entitlements', 'book_reviews', 'book_authors'].map((table) => `DELETE FROM ${table} WHERE book_id IN (SELECT id FROM books WHERE slug LIKE '${P}-%')`),
        `DELETE FROM books WHERE slug LIKE '${P}-%'`,
        `DELETE FROM sell_now_offers WHERE buyer_id IN ${users}`,
        `DELETE FROM auction_fulfillments WHERE winner_user_id IN ${users}`,
        `DELETE FROM bids WHERE user_id IN ${users}`,
        `DELETE FROM auction_items WHERE auction_id IN (SELECT id FROM auctions WHERE slug LIKE '${P}-%')`,
        `DELETE FROM art_lots WHERE consignor_id IN ${users}`,
        `DELETE FROM artwork_evidence WHERE artwork_id IN (SELECT id FROM artworks WHERE slug LIKE '${P}-%')`,
        `DELETE FROM artworks WHERE slug LIKE '${P}-%'`,
        `DELETE FROM auctions WHERE slug LIKE '${P}-%'`,
        `DELETE FROM galleries WHERE slug LIKE '${P}-%'`,
        `DELETE FROM transfer_outbox WHERE stripe_account_id = 'acct_${P}'`,
        `DELETE FROM users WHERE email LIKE '${P}-%'`,
      ]) await tx.$executeRawUnsafe(sql);
      await tx.$executeRawUnsafe('SET FOREIGN_KEY_CHECKS = 1');
    }, { timeout: 30_000 });
  }

  const titles = (page: { data: any[] }) => page.data.map((row) => row.title);

  it('finds artworks by title or artist, also drafts, the newest first, page by page', async () => {
    expect(titles(await panel.artworks({ q: 'PANEL s' }))).toEqual([`${P} Stone`, `${P} Sea`]);
    expect(titles(await panel.artworks({ q: `${P} ana`, status: 'draft' }))).toEqual([`${P} Sea`]);
    const second = await panel.artworks({ q: ` ${P} `, per_page: '1', page: '2' });
    expect(second.meta).toEqual({ current_page: 2, last_page: 2, per_page: 1, total: 2 });
    expect(second.data).toEqual([expect.objectContaining({ id: sea, status: 'draft', artist: { id: ana, name: `${P} Ana` } })]);
    await db.artworks.update({ where: { id: stone }, data: { deleted_at: new Date() } });
    expect(titles(await panel.artworks({ q: `${P} stone` }))).toEqual([]);
    await db.artworks.update({ where: { id: stone }, data: { deleted_at: null } });
    await expect(panel.artworks({ status: 'gone' })).rejects.toThrow('status must be one of');
    for (const q of [`${P}_`, `${P}%`, `${P}\\`]) expect((await panel.artworks({ q })).data).toEqual([]); // not wildcards
  });

  it('evidence is reviewed once, shown and hidden on purpose, and every step is logged', async () => {
    const artworks = new ArtworkService(db);
    const add = (dto: object) => artworks.createEvidence(`${P}-Stone`, Number(ana), 'artist', dto as any);
    await expect(add({ type: 'appraisal' })).rejects.toThrow('type must be one of');
    await expect(add({ type: 'certificate', issued_at: '2020-02-31' })).rejects.toThrow('issued_at must be a date');
    const { id } = await add({ type: 'certificate', issuer: 'Museum', issued_at: '2020-05-01', document_path: 'private/a.pdf', notes: 'Signed' });
    const { id: other } = await add({ type: 'ownership', issuer: '', issued_at: '' });

    const seen = await panel.artworkEvidence({ q: `${P} stone`, verification_status: 'pending', type: 'certificate' });
    expect(seen.data).toEqual([expect.objectContaining({
      id, issuer: 'Museum', issued_at: new Date('2020-05-01'), document_path: 'private/a.pdf', notes: 'Signed', visibility: 'restricted',
      artwork: { id: stone, title: `${P} Stone`, slug: `${P}-Stone` },
    })]);

    const review = (which: bigint, status: string) => panel.reviewArtworkEvidence(Number(boss), Number(which), { status });
    const show = (which: bigint, visibility: string) => panel.showArtworkEvidence(Number(boss), Number(which), { visibility });
    const visible = async () => (await artworks.listEvidence(`${P}-Stone`)).map((row) => row.id);
    await expect(review(id, 'pending')).rejects.toThrow('status must be one of');
    await expect(show(id, 'public')).rejects.toThrow('Only verified evidence can be public.');
    const answers = await Promise.allSettled([review(id, 'verified'), review(id, 'verified')]);
    expect(answers.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
    await expect(review(id, 'rejected')).rejects.toThrow('already verified');
    expect(await visible()).toEqual([]);

    await show(id, 'public');
    expect(await visible()).toEqual([id]);
    expect((await artworks.listEvidence(`${P}-Stone`))[0]).not.toHaveProperty('notes');
    await show(id, 'restricted');
    expect(await visible()).toEqual([]);
    await db.artwork_evidence.update({ where: { id: other }, data: { verification_status: 'verified', visibility: 'sensitive' } });
    await expect(show(other, 'public')).rejects.toThrow('Sensitive evidence stays with the staff.');
    await expect(show(other, 'restricted')).rejects.toThrow('Sensitive evidence stays with the staff.');
    await expect(review(0n, 'verified')).rejects.toThrow('not found');

    const log = await db.admin_audit_log.findMany({ where: { actor_id: boss }, orderBy: { id: 'asc' } });
    expect(log.map(({ action, subject_type, subject_id, payload }) => [action, subject_type, subject_id, JSON.parse(payload!).visibility])).toEqual([
      ['artwork_evidence.verified', 'App\\Models\\ArtworkEvidence', id, 'restricted'],
      ['artwork_evidence.shown', 'App\\Models\\ArtworkEvidence', id, 'public'],
      ['artwork_evidence.hidden', 'App\\Models\\ArtworkEvidence', id, 'restricted'],
    ]);
  });

  it('lists auctions with the number of their lots, also drafts', async () => {
    const auction = await db.auction.create({ data: { title: `${P} Winter`, slug: `${P}-winter`, starts_at: new Date(), ends_at: new Date(), status: 'draft' } });
    expect((await panel.auctions({ q: `${P} winter`, status: 'draft' })).data).toEqual([expect.objectContaining({ id: auction.id, status: 'draft', lots: 0 })]);
    expect((await panel.auctions({ q: `${P} winter`, status: 'live' })).data).toEqual([]);
  });

  it('lists lots of every status with the auction that they wait or run in', async () => {
    const lot = await db.art_lots.create({ data: { artwork_id: sea, consignor_id: ana, status: 'submitted', sale_mode: 'hybrid', reserve_price_cents: 5000n } });
    const [old, next] = await Promise.all(['Old', 'Next'].map((title) => db.auction.create({ data: { title: `${P} ${title}`, slug: `${P}-${title}`, starts_at: new Date(), ends_at: new Date() } })));
    await db.auctionItem.createMany({ data: [{ auction_id: old.id, art_lot_id: lot.id, lot_number: 1, status: 'passed' }, { auction_id: next.id, art_lot_id: lot.id, lot_number: 1, status: 'pending' }] });
    const [row] = (await panel.lots({ q: `${P} ana`, status: 'submitted', sale_mode: 'hybrid' })).data;
    expect(row).toMatchObject({
      id: lot.id, status: 'submitted', reserve_price_cents: 5000n, gallery: null, seller: { id: ana, name: `${P} Ana` },
      artwork: { id: sea, title: `${P} Sea`, artist: { id: ana } }, auction: { id: next.id, title: `${P} Next` },
    });
    expect((await panel.lots({ q: `${P} sea`, status: 'active' })).data).toEqual([]);
    await expect(panel.lots({ status: 'gone' })).rejects.toThrow('status must be one of');
  });

  it('lists what was sold, with the buyer, the price and the address', async () => {
    const lot = await db.art_lots.create({ data: { artwork_id: stone, consignor_id: ana, status: 'sold', sale_mode: 'hybrid', currency: 'EUR' } });
    const auction = await db.auction.create({ data: { title: `${P} Done`, slug: `${P}-done`, starts_at: new Date(), ends_at: new Date(), status: 'closed' } });
    const item = await db.auctionItem.create({ data: { auction_id: auction.id, art_lot_id: lot.id, lot_number: 4, status: 'sold', fulfillment_status: 'preparing' } });
    const bid = await db.bid.create({ data: { auction_item_id: item.id, user_id: boss, amount_cents: 7000n, status: 'accepted' } });
    await db.auctionItem.update({ where: { id: item.id }, data: { winning_bid_id: bid.id } });
    await db.auctionItem.create({ data: { auction_id: auction.id, art_lot_id: (await db.art_lots.create({ data: { artwork_id: sea, consignor_id: ana, status: 'unsold', sale_mode: 'auction' } })).id, lot_number: 5, status: 'passed' } });
    await db.auction_fulfillments.create({ data: { auction_item_id: item.id, winner_user_id: boss, shipping_name: `${P} Receiver`, shipping_line1: 'Street 1', shipping_city: 'Sofia', shipping_postal_code: '1000', shipping_country: 'BG' } });
    const people = { buyer: { id: boss, name: `${P} Boss`, email: `${P}-Boss@test.invalid` }, seller: { id: ana, name: `${P} Ana`, email: `${P}-Ana@test.invalid` }, gallery: null, artwork: { id: stone, title: `${P} Stone`, slug: `${P}-Stone` } };
    for (const q of [`${P} stone`, `${P} boss`, `${P} receiver`])
      expect((await panel.deliveries({ q })).data).toEqual([expect.objectContaining({ ...people, id: item.id, lot_number: 4, fulfillment_status: 'preparing', price_cents: 7000n, currency: 'EUR', delivery: expect.objectContaining({ shipping_city: 'Sofia' }) })]);
    expect((await panel.deliveries({ q: `${P} stone`, fulfillment_status: 'shipped' })).data).toEqual([]);
    expect((await panel.deliveries({ q: `${P} sea` })).data).toEqual([]); // not sold
    await expect(panel.deliveries({ fulfillment_status: 'none' })).rejects.toThrow('must be one of');

    const offer = { art_lot_id: lot.id, buyer_id: boss, offered_price_cents: 900n, currency: 'EUR' };
    const sale = await db.sell_now_offers.create({ data: { ...offer, agreed_price_cents: 950n, status: 'paid', delivery: { create: { shipping_name: `${P} Neighbour`, shipping_line1: 'Street 2', shipping_city: 'Vidin', shipping_postal_code: '3700', shipping_country: 'BG' } } } });
    await db.sell_now_offers.create({ data: { ...offer, status: 'rejected' } });
    for (const q of [`${P} stone`, `${P} neighbour`])
      expect((await panel.directSales({ q })).data).toEqual([expect.objectContaining({ ...people, id: sale.id, status: 'paid', price_cents: 950n, delivery: expect.objectContaining({ shipping_city: 'Vidin' }) })]);
    expect((await panel.directSales({ q: `${P} boss`, status: 'closed' })).data).toEqual([]);
    const payment = `pi_${P}_sale`;
    await db.sell_now_offers.update({ where: { id: sale.id }, data: { stripe_payment_intent_id: payment } });
    await db.bid.update({ where: { id: bid.id }, data: { stripe_payment_intent_id: payment } });
    const stopped = async () => [...(await panel.directSales({ q: `${P} stone` })).data, ...(await panel.deliveries({ q: `${P} stone` })).data].map((row) => row.stopped);
    expect(await stopped()).toEqual([null, null]);
    const dispute = await db.payment_disputes.create({ data: { stripe_dispute_id: `du_${P}`, stripe_payment_intent_id: payment, amount_cents: 1n, currency: 'EUR', status: 'lost' } });
    try { expect(await stopped()).toEqual(['disputed', 'disputed']); } finally { await db.payment_disputes.delete({ where: { id: dispute.id } }); }
    await expect(panel.directSales({ status: 'submitted' })).rejects.toThrow('must be one of');
  });

  it('lists books, their readers, reviews and categories', async () => {
    const content = new BookContentService(db, { enabled: false } as any);
    const [art, hidden] = await Promise.all(['Art', 'Hidden'].map((name, i) => db.book_categories.create({ data: { name: `${P} ${name}`, slug: `${P}-${name}`, is_active: i === 0 } })));
    await expect(content.createBook({ owner_id: Number(ana), title: `${P} Book`, category_ids: [Number(art.id), 999_999_999] })).rejects.toThrow('does not exist');
    const { data: made } = await content.createBook({ owner_id: Number(ana), title: `${P} Book`, price_cents: 900, category_ids: [Number(art.id), Number(art.id)] });
    const id = Number(made.id);
    const shown = async () => (await panel.book(id)).data;
    expect((await shown()).category_ids).toEqual([art.id]);
    await content.updateBook(String(id), { edition: '2' });
    expect((await shown()).category_ids).toEqual([art.id]);
    await content.updateBook(String(id), { category_ids: [Number(hidden.id)] });
    await content.addAuthor(String(id), { id: Number(boss), role: 'admin' }, { author_id: Number(ana), share_bps: 10_000 });
    await db.book.update({ where: { id: made.id }, data: { access_password: 'hash' } });
    expect(await shown()).toMatchObject({ id: made.id, category_ids: [hidden.id], owner: { id: ana }, authors: [{ share_bps: 10_000, author: { name: `${P} Ana` } }], files: [], edition: '2' });
    expect(await shown()).not.toHaveProperty('access_password');
    await expect(panel.book(999_999_999)).rejects.toThrow('not found');
    await db.book.update({ where: { id: made.id }, data: { status: 'published' } });
    await expect(content.updateBook(String(id), { price_cents: 0 })).rejects.toThrow('Set a price'); // it is on sale

    const access = await db.book_entitlements.create({ data: { book_id: made.id, user_id: boss, source: 'admin' } });
    await db.book_entitlements.create({ data: { book_id: made.id, user_id: ana, source: 'paid', revoked_at: new Date() } });
    expect((await panel.books({ q: `${P} ana`, status: 'published' })).data).toEqual([expect.objectContaining({ id: made.id, authors: [`${P} Ana`], files: 0, readers: 1, price_cents: 900 })]);
    expect((await panel.bookEntitlements({ book_id: String(id) })).meta.total).toBe(2);
    expect((await panel.bookEntitlements({ q: `${P} boss`, source: 'admin' })).data).toEqual([expect.objectContaining({ id: access.id, revoked_at: null, book: { id: made.id, title: `${P} Book` }, user: expect.objectContaining({ id: boss }) })]);

    const review = await db.book_reviews.create({ data: { book_id: made.id, user_id: boss, rating: 4, headline: 'Good' } });
    await db.book_reviews.create({ data: { book_id: made.id, user_id: ana, rating: 1, deleted_at: new Date() } });
    expect((await panel.bookReviews({ q: `${P} book`, state: 'waiting' })).data).toEqual([expect.objectContaining({ id: review.id, rating: 4, is_approved: false, book: { id: made.id, title: `${P} Book` }, user: { id: boss, name: `${P} Boss` } })]);
    expect((await panel.bookReviews({ q: `${P} book`, state: 'approved' })).data).toEqual([]);
    expect((await panel.bookCategories()).data).toEqual(expect.arrayContaining([expect.objectContaining({ id: hidden.id, is_active: false, books: 1 }), expect.objectContaining({ id: art.id, books: 0 })]));
  });

  it('lists consignments with the people, and everybody else sees only their own', async () => {
    const gallery = await db.galleries.create({ data: { name: `${P} Gallery`, slug: `${P}-gallery`, type: 'private' } });
    const row = { artwork_id: sea, owner_id: ana, commission_bps: 1000, created_at: new Date() };
    await db.consignments.create({ data: { ...row, consignor_id: boss, gallery_id: gallery.id, status: 'draft' } });
    await db.consignments.create({ data: { ...row, consignor_id: ana, status: 'active' } });
    expect((await panel.consignments({ q: `${P} gallery` })).data).toEqual([expect.objectContaining({
      status: 'draft', artwork: { id: sea, title: `${P} Sea`, slug: `${P}-Sea` }, gallery: { id: gallery.id, name: `${P} Gallery` },
      owner: { id: ana, name: `${P} Ana` }, consignor: { id: boss, name: `${P} Boss` },
    })]);
    expect((await panel.consignments({ q: `${P} sea` })).meta.total).toBe(2);

    const own = new ConsignmentService(db);
    expect((await own.listConsignments(Number(ana), 'artist')).data.map(({ status }) => status).sort()).toEqual(['active', 'draft']);
    expect((await own.listConsignments(Number(ana), 'artist', { status: 'active' })).data.map(({ status }) => status)).toEqual(['active']);
  });

  it('lists disputes with the people, and filters them', async () => {
    const row = { description: 'It is broken', opened_by: ana, created_at: new Date() };
    await db.disputes.create({ data: { ...row, type: 'other', status: 'under_review', assigned_to: boss } });
    await db.disputes.create({ data: { ...row, type: 'title_dispute', status: 'open' } });
    expect((await panel.disputes({ q: `${P} ana`, status: 'under_review' })).data).toEqual([expect.objectContaining({
      type: 'other', opened_by: { id: ana, name: `${P} Ana` }, assigned_to: { id: boss, name: `${P} Boss` },
    })]);
    expect((await panel.disputes({ q: `${P} nobody` })).data).toEqual([]);

    const disputes = new DisputeService(db);
    const types = async (filter: object) => (await disputes.listDisputes(Number(ana), 'artist', filter as Record<string, unknown>)).data.map(({ type }) => type);
    expect(await types({ status: 'open' })).toEqual(['title_dispute']);
    expect(await types({ type: 'other' })).toEqual(['other']);
    expect((await disputes.listDisputes(Number(boss), 'buyer', { type: 'other' })).data).toEqual([]);
  });

  it('does not overwrite a role that a colleague has just changed', async () => {
    const change = (dto: object) => admin.updateUser(Number(ana), dto, { id: Number(boss), role: 'admin' });
    await expect(change({ role: 'curator', current_role: 'buyer' })).rejects.toThrow("Somebody else has changed this role to 'artist' meanwhile.");
    const both = await Promise.allSettled(['curator', 'operator'].map((role) => change({ role, current_role: 'artist' })));
    expect(both.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
    await change({ role: 'artist' });
  });

  it('finds users and transfers', async () => {
    const emails = async (query: object) => (await admin.listUsers(query as any)).data.map(({ email }) => email);
    expect(await emails({ q: `${P} ana` })).toEqual([`${P}-ana@test.invalid`].map((e) => e.replace('ana', 'Ana')));
    expect(await emails({ q: `${P}-`, role: 'admin' })).toEqual([`${P}-Boss@test.invalid`]);
    expect((await emails({ email: `${P}-` })).sort()).toEqual([`${P}-Ana@test.invalid`, `${P}-Boss@test.invalid`]);
    expect((await admin.listUsers({ q: `${P}-` })).data[0]).not.toHaveProperty('password');

    await db.$transaction(async (tx) => { // the settlement behind the transfer does not matter here
      await tx.$executeRawUnsafe('SET FOREIGN_KEY_CHECKS = 0');
      for (const [n, status] of (['failed', 'pending'] as const).entries())
        await tx.transfer_outbox.create({ data: { settlement_line_id: BigInt(9_000_000 + n), stripe_account_id: `acct_${P}`, amount_cents: 700 + n, stripe_idempotency_key: `${P}-${n}`, status } });
      await tx.$executeRawUnsafe('SET FOREIGN_KEY_CHECKS = 1');
    });
    const failed = await admin.listTransferOutbox({ status: 'failed', per_page: 100 });
    expect(failed.data.filter((row) => row.stripe_account_id === `acct_${P}`)).toEqual([expect.objectContaining({ amount_cents: 700, status: 'failed' })]);
    expect(failed.summary.failed.cnt).toBe(failed.meta.total);
    expect(failed.summary.pending.total_cents).toBeGreaterThanOrEqual(701);
  });
});
