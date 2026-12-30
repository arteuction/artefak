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
    panel = new PanelService(db); admin = new AdminService(db, {} as any);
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
    await expect(panel.artworks({ status: 'gone' })).rejects.toThrow('status must be one of');
    for (const q of [`${P}_`, `${P}%`, `${P}\\`]) expect((await panel.artworks({ q })).data).toEqual([]); // not wildcards
  });

  it('evidence is reviewed once, becomes public only when the admin says so, and is logged', async () => {
    const artworks = new ArtworkService(db);
    const add = (dto: object) => artworks.createEvidence(`${P}-Stone`, Number(ana), 'artist', dto as any);
    await expect(add({ type: 'appraisal' })).rejects.toThrow('type must be one of');
    const { id } = await add({ type: 'certificate', issuer: 'Museum', issued_at: '2020-05-01', document_path: 'private/a.pdf', notes: 'Signed' });
    const { id: other } = await add({ type: 'ownership' });

    const seen = await panel.artworkEvidence({ q: `${P} stone`, verification_status: 'pending', type: 'certificate' });
    expect(seen.data).toEqual([expect.objectContaining({
      id, issuer: 'Museum', issued_at: new Date('2020-05-01'), document_path: 'private/a.pdf', notes: 'Signed', visibility: 'restricted',
      artwork: { id: stone, title: `${P} Stone`, slug: `${P}-Stone` },
    })]);

    const review = (which: bigint, dto: object) => panel.reviewArtworkEvidence(Number(boss), Number(which), dto as any);
    await expect(review(id, { status: 'pending' })).rejects.toThrow('status must be one of');
    await expect(review(id, { status: 'rejected', visibility: 'public' })).rejects.toThrow('Only verified evidence can be public.');
    expect(await artworks.listEvidence(`${P}-Stone`)).toEqual([]);

    const answers = await Promise.allSettled([review(id, { status: 'verified', visibility: 'public' }), review(id, { status: 'verified', visibility: 'public' })]);
    expect(answers.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
    await expect(review(id, { status: 'rejected' })).rejects.toThrow('already verified');
    await review(other, { status: 'verified' });
    expect((await artworks.listEvidence(`${P}-Stone`)).map((row) => row.id)).toEqual([id]); // the other one is verified, but not public
    await expect(review(0n, { status: 'verified' })).rejects.toThrow('not found');

    const log = await db.admin_audit_log.findMany({ where: { actor_id: boss }, orderBy: { id: 'asc' } });
    expect(log.map(({ action, subject_type, subject_id, payload }) => [action, subject_type, subject_id, JSON.parse(payload!)])).toEqual([
      ['artwork_evidence.verified', 'App\\Models\\ArtworkEvidence', id, { artwork_id: Number(stone), type: 'certificate', visibility: 'public' }],
      ['artwork_evidence.verified', 'App\\Models\\ArtworkEvidence', other, { artwork_id: Number(stone), type: 'ownership', visibility: 'restricted' }],
    ]);
  });

  it('lists auctions with the number of their lots, also drafts', async () => {
    const auction = await db.auction.create({ data: { title: `${P} Winter`, slug: `${P}-winter`, starts_at: new Date(), ends_at: new Date(), status: 'draft' } });
    expect((await panel.auctions({ q: `${P} winter`, status: 'draft' })).data).toEqual([expect.objectContaining({ id: auction.id, status: 'draft', lots: 0 })]);
    expect((await panel.auctions({ q: `${P} winter`, status: 'live' })).data).toEqual([]);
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
    expect((await own.listConsignments(Number(ana), 'artist', 1, 20, 'active')).data.map(({ status }) => status)).toEqual(['active']);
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
    const types = async (filter: object) => (await disputes.listDisputes(Number(ana), 'artist', 1, 20, filter)).data.map(({ type }) => type);
    expect(await types({ status: 'open' })).toEqual(['title_dispute']);
    expect(await types({ type: 'other' })).toEqual(['other']);
    expect((await disputes.listDisputes(Number(boss), 'buyer', 1, 20, { type: 'other' })).data).toEqual([]);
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
