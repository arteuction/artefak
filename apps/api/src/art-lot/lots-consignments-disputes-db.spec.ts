/**
 * Lots, consignments and disputes on a real MariaDB: rules, access and the stored rows.
 *
 * Requires DATABASE_URL pointing to a migrated database named exactly arteuction_test.
 */
import { ForbiddenException, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import type { AuthenticatedUser } from '../auth/auth.types';
import { ConsignmentService } from '../consignment/consignment.service';
import { DisputeService } from '../dispute/dispute.service';
import { PrismaService } from '../prisma.service';
import { ProfileService } from '../profile/profile.service';
import { ArtLotService } from './art-lot.service';

const describeWithDb = process.env.DATABASE_URL ? describe : describe.skip;
const P = 'lcd'; // prefix of every row this suite creates

describeWithDb('Lots, consignments and disputes on MariaDB', () => {
  let db: PrismaService;
  let lots: ArtLotService; let consignments: ConsignmentService; let disputes: DisputeService;
  let owner: AuthenticatedUser; let curator: AuthenticatedUser; let sales: AuthenticatedUser;
  let other: AuthenticatedUser; let admin: AuthenticatedUser;
  let galleryId: number;
  let n = 0;

  beforeAll(async () => {
    db = new PrismaService();
    await db.$connect();
    const [{ name }] = await db.$queryRaw<[{ name: string }]>`SELECT DATABASE() AS name`;
    if (name !== 'arteuction_test') throw new Error(`Refusing to write to database "${name}"`);
    await cleanup();
    lots = new ArtLotService(db); consignments = new ConsignmentService(db); disputes = new DisputeService(db);
    const user = async (key: string, role: string) => {
      const row = await db.user.create({ data: { name: key, email: `${P}-${key}@test.invalid`, password: 'x', role } as any });
      return { id: Number(row.id), email: row.email, role, emailVerifiedAt: null } as AuthenticatedUser;
    };
    owner = await user('owner', 'artist'); curator = await user('curator', 'buyer'); sales = await user('sales', 'buyer');
    other = await user('other', 'buyer'); admin = await user('admin', 'admin');
    const gallery = await db.galleries.create({ data: { name: 'G', slug: `${P}-gallery` } });
    galleryId = Number(gallery.id);
    for (const [who, role] of [[curator, 'curator'], [sales, 'sales']] as const)
      await db.gallery_staff.create({ data: { gallery_id: gallery.id, user_id: BigInt(who.id), role, status: 'active' } });
  }, 60_000);
  afterAll(async () => { await cleanup(); await db.$disconnect(); }, 60_000);

  async function cleanup() {
    await db.$transaction(async (tx) => {
      await tx.$executeRawUnsafe('SET FOREIGN_KEY_CHECKS = 0');
      const users    = `SELECT id FROM users WHERE email LIKE '${P}-%'`;
      const artworks = `SELECT id FROM artworks WHERE slug LIKE '${P}-%'`;
      const lotIds   = `SELECT id FROM art_lots WHERE artwork_id IN (${artworks})`;
      const disputeIds = `SELECT id FROM disputes WHERE opened_by IN (${users})`;
      for (const sql of [
        `DELETE FROM domain_events WHERE aggregate_type = 'ArtLot' AND aggregate_id IN (${lotIds})`,
        `DELETE FROM domain_events WHERE aggregate_type = 'Consignment' AND aggregate_id IN (SELECT id FROM consignments WHERE artwork_id IN (${artworks}))`,
        `DELETE FROM domain_events WHERE aggregate_type = 'Dispute' AND aggregate_id IN (${disputeIds})`,
        `DELETE FROM watchlist WHERE user_id IN (${users})`,
        `DELETE FROM dispute_evidence WHERE dispute_id IN (${disputeIds})`,
        `DELETE FROM disputes WHERE opened_by IN (${users})`,
        `DELETE FROM ownership_transfers WHERE art_lot_id IN (${lotIds})`,
        `DELETE FROM sell_now_offers WHERE art_lot_id IN (${lotIds})`,
        `DELETE FROM art_lots WHERE artwork_id IN (${artworks})`,
        `DELETE FROM consignments WHERE artwork_id IN (${artworks})`,
        `DELETE FROM artworks WHERE slug LIKE '${P}-%'`,
        `DELETE FROM gallery_staff WHERE gallery_id IN (SELECT id FROM galleries WHERE slug LIKE '${P}-%')`,
        `DELETE FROM galleries WHERE slug LIKE '${P}-%'`,
        `DELETE FROM users WHERE email LIKE '${P}-%'`,
      ]) await tx.$executeRawUnsafe(sql);
      await tx.$executeRawUnsafe('SET FOREIGN_KEY_CHECKS = 1');
    }, { timeout: 30_000 });
  }

  const newArtwork = async () => Number((await db.artworks.create({
    data: { user_id: BigInt(owner.id), title: 'Work', slug: `${P}-${++n}`, medium: 'painting', status: 'listed' } as any,
  })).id);
  const draftLot = async (extra = {}) => String((await lots.createArtLot(owner, { artwork_id: await newArtwork(), sale_mode: 'auction', gallery_id: galleryId, ...extra })).id);
  const events = async (type: string, id: bigint | number | string) =>
    (await db.domain_events.findMany({ where: { aggregate_type: type, aggregate_id: BigInt(id) }, orderBy: { id: 'asc' } })).map((e) => e.event_type);

  describe('lots', () => {
    it('only the current owner of an artwork puts it up for sale', async () => {
      const artworkId = await newArtwork();
      await expect(lots.createArtLot(other, { artwork_id: artworkId, sale_mode: 'auction' })).rejects.toThrow(ForbiddenException);
      const lot = await lots.createArtLot(owner, { artwork_id: artworkId, sale_mode: 'auction', starting_bid_cents: 5000 });
      expect(lot).toMatchObject({ status: 'draft', consignor_id: BigInt(owner.id), starting_bid_cents: 5000n });

      await db.ownership_transfers.create({
        data: { art_lot_id: lot.id, from_user_id: BigInt(owner.id), to_user_id: BigInt(other.id), transfer_price_cents: 1n, transferred_at: new Date() },
      });
      await expect(lots.createArtLot(owner, { artwork_id: artworkId, sale_mode: 'auction' })).rejects.toThrow(ForbiddenException);
      expect((await lots.createArtLot(admin, { artwork_id: artworkId, sale_mode: 'auction' })).consignor_id).toBe(BigInt(other.id));
    });

    it('refuses invalid prices and modes', async () => {
      const artwork_id = await newArtwork();
      for (const bad of [{ sale_mode: 'raffle' }, { sale_mode: 'hybrid' }, { starting_bid_cents: -1 }, { reserve_price_cents: 10.5 }, { buy_now_price_cents: 0 }, { currency: 'euro' }])
        await expect(lots.createArtLot(owner, { artwork_id, sale_mode: 'auction', ...bad })).rejects.toThrow(UnprocessableEntityException);
    });

    it('goes from draft to active, each step by the right person', async () => {
      const id = await draftLot();
      await expect(lots.transition(id, 'activate', admin)).rejects.toThrow(UnprocessableEntityException);
      await expect(lots.transition(id, 'submit', sales)).rejects.toThrow(ForbiddenException);
      await lots.transition(id, 'submit', owner);
      await expect(lots.transition(id, 'verify', owner)).rejects.toThrow(ForbiddenException);
      for (const step of ['verify', 'approve', 'catalogue', 'schedule', 'activate']) await lots.transition(id, step, sales);
      expect((await lots.getArtLot(id)).status).toBe('active');
      await lots.transition(id, 'activate', admin); // repeated: nothing happens
      expect(await events('ArtLot', id)).toHaveLength(6);
      await expect(lots.transition(id, 'constructor', admin)).rejects.toThrow(UnprocessableEntityException);
    });

    it('only the seller changes a lot, and only a draft', async () => {
      const id = await draftLot();
      await expect(lots.updateArtLot(id, other, { starting_bid_cents: 1 })).rejects.toThrow(ForbiddenException);
      await lots.updateArtLot(id, owner, { starting_bid_cents: 700, consignor_id: other.id, status: 'active' } as any);
      expect(await lots.getArtLot(id)).toMatchObject({ starting_bid_cents: 700n, status: 'draft', consignor_id: BigInt(owner.id) });
      await lots.transition(id, 'submit', owner);
      await expect(lots.updateArtLot(id, owner, { starting_bid_cents: 1 })).rejects.toThrow(UnprocessableEntityException);
    });

    it('never shows the reserve price, and unpublished lots only to those who work on them', async () => {
      const id = await draftLot({ reserve_price_cents: 123_456 });
      const guest = null; const stranger = { ...owner, id: 999_999_999 };
      for (const viewer of [guest, stranger])
        for (const read of [() => lots.getPublicArtLot(id, viewer), () => lots.listBids(id, viewer), () => lots.getProvenance(id, viewer)])
          await expect(read()).rejects.toThrow(NotFoundException);
      expect((await lots.listArtLots({ status: 'draft' })).data).toEqual([]);
      expect(await lots.getPublicArtLot(id, owner)).not.toHaveProperty('reserve_price_cents');
      expect(await lots.listBids(id, owner)).toEqual({ data: [], meta: { total: 0 } });

      await db.art_lots.update({ where: { id: BigInt(id) }, data: { status: 'catalogued' } });
      expect(await lots.getPublicArtLot(id, guest)).toMatchObject({ status: 'catalogued' });
      expect(await lots.getPublicArtLot(id, guest)).not.toHaveProperty('reserve_price_cents');
    });

    it('the seller sees all offers on the lot', async () => {
      const id = await draftLot();
      for (const buyer of [other, sales])
        await db.sell_now_offers.create({ data: { art_lot_id: BigInt(id), buyer_id: BigInt(buyer.id), offered_price_cents: 100n } });
      expect((await lots.listSellNowOffers(id, owner.id, owner.role)).data).toHaveLength(2);
      expect((await lots.listSellNowOffers(id, other.id, other.role)).data).toHaveLength(1);
      expect((await new ProfileService(db).getGalleryOffers(owner.id)).meta.total).toBe(2);
      expect((await new ProfileService(db).getGalleryOffers(other.id)).meta.total).toBe(0);
    });
  });

  it('the watchlist uses the same rows as Laravel', async () => {
    const profile = new ProfileService(db);
    const artworkId = await newArtwork();
    await profile.addToWatchlist(other.id, 'artwork', artworkId);
    await profile.addToWatchlist(other.id, 'artwork', artworkId);
    expect(await db.watchlist.findMany({ where: { user_id: BigInt(other.id) } })).toMatchObject([{ subject_type: 'App\\Models\\Artwork' }]);
    expect(await profile.getWatchlist(other.id)).toMatchObject([{ subject_type: 'artwork', subject_id: BigInt(artworkId) }]);
    await profile.unwatch(other.id, 'artwork', artworkId);
    expect(await profile.getWatchlist(other.id)).toEqual([]);
    await expect(profile.addToWatchlist(other.id, 'user', 1)).rejects.toThrow(UnprocessableEntityException);
  });

  describe('consignments', () => {
    const draft = async (extra = {}) =>
      Number((await consignments.createConsignment(owner, { artwork_id: await newArtwork(), gallery_id: galleryId, commission_bps: 1500, ...extra })).id);

    it('only the owner of the artwork consigns it', async () => {
      await expect(consignments.createConsignment(other, { artwork_id: await newArtwork() })).rejects.toThrow(ForbiddenException);
      for (const bad of [{ commission_bps: 10_001 }, { consignor_id: 999_999_999 }, { gallery_id: 999_999_999 }, { starts_at: '2027-02-01', ends_at: '2027-01-01' }])
        await expect(draft(bad)).rejects.toThrow(UnprocessableEntityException);
    });

    it('a curator approves it, sales staff and strangers cannot', async () => {
      const id = await draft();
      await expect(consignments.approve(id, other)).rejects.toThrow(ForbiddenException);
      await expect(consignments.approve(id, sales)).rejects.toThrow(ForbiddenException);
      await expect(consignments.requestChanges(id, curator, ' ')).rejects.toThrow(UnprocessableEntityException);
      await consignments.requestChanges(id, curator, 'Please add photos');
      expect((await consignments.approve(id, curator)).status).toBe('active');
      await expect(consignments.activate(id, owner)).rejects.toThrow(UnprocessableEntityException);
      expect(await events('Consignment', id)).toEqual(['consignment.changes_requested', 'consignment.approved']);
    });

    it('an active consignment gets one lot, also when requested twice at once', async () => {
      const id = await draft();
      await expect(consignments.createLot(id, owner, { sale_mode: 'auction' })).rejects.toThrow(UnprocessableEntityException);
      await consignments.activate(id, owner);
      await expect(consignments.createLot(id, other, { sale_mode: 'auction' })).rejects.toThrow(ForbiddenException);
      await expect(consignments.createLot(id, owner, { sale_mode: 'auction', split_profile_key: 'library_80_10_10' })).rejects.toThrow(ForbiddenException);
      const results = await Promise.allSettled([1, 2].map(() => consignments.createLot(id, owner, { sale_mode: 'auction', reserve_price_cents: 900 })));
      expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
      expect(await db.art_lots.findMany({ where: { consignment_id: BigInt(id) } })).toMatchObject([
        { status: 'active', consignor_id: BigInt(owner.id), gallery_id: BigInt(galleryId), reserve_price_cents: 900n, split_profile_key: 'social_pilot_45_45_10' },
      ]);
      await expect(consignments.terminate(id, owner)).rejects.toThrow(UnprocessableEntityException);
      await db.art_lots.updateMany({ where: { consignment_id: BigInt(id) }, data: { status: 'draft' } });
      expect((await consignments.terminate(id, owner)).status).toBe('terminated');
      expect((await db.art_lots.findFirstOrThrow({ where: { consignment_id: BigInt(id) } })).status).toBe('archived');
    });
  });

  describe('disputes', () => {
    const open = async (lot?: string) => Number((await disputes.createDispute(other.id, {
      type: 'title_dispute', description: 'Not theirs', art_lot_id: Number(lot ?? await draftLot()),
    })).id);

    it('is about exactly one existing subject, once', async () => {
      const lot = await draftLot();
      const base = { type: 'title_dispute', description: 'x' };
      for (const bad of [base, { ...base, art_lot_id: 999_999_999 }, { ...base, art_lot_id: Number(lot), auction_item_id: 1 }, { ...base, type: 'boredom', art_lot_id: Number(lot) }])
        await expect(disputes.createDispute(other.id, bad)).rejects.toThrow(UnprocessableEntityException);
      await open(lot);
      await expect(open(lot)).rejects.toThrow(UnprocessableEntityException);
    });

    it('takes evidence from the opener, is assigned and resolved by staff, and then closed', async () => {
      const id = await open();
      await expect(disputes.attachEvidence(id, owner.id, owner.role, { type: 'photo' })).rejects.toThrow(ForbiddenException);
      await disputes.attachEvidence(id, other.id, other.role, { type: 'photo', document_path: 'a.jpg' });
      await expect(disputes.assignDispute(id, 'buyer', admin.id)).rejects.toThrow(ForbiddenException);
      await expect(disputes.assignDispute(id, 'admin', 999_999_999)).rejects.toThrow(UnprocessableEntityException);
      expect((await disputes.assignDispute(id, 'admin', admin.id)).status).toBe('under_review');
      await expect(disputes.resolveDispute(id, other.id, 'buyer', { outcome: 'resolved', resolution: 'x' })).rejects.toThrow(ForbiddenException);
      await disputes.resolveDispute(id, admin.id, 'admin', { outcome: 'dismissed', resolution: 'No proof' });
      expect(await disputes.getDispute(id, other.id, 'buyer')).toMatchObject({
        status: 'dismissed', resolved_by: BigInt(admin.id), evidence: [{ type: 'photo', document_path: 'a.jpg' }],
      });
      await expect(disputes.attachEvidence(id, other.id, 'buyer', { type: 'photo' })).rejects.toThrow(UnprocessableEntityException);
      expect(await events('Dispute', id)).toEqual(['dispute.opened', 'dispute.assigned', 'dispute.dismissed']);
    });
  });
});
