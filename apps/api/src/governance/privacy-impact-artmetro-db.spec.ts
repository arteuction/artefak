/**
 * Data export and erasure, impact records and the public side of ArtMetro, on a real MariaDB.
 *
 * Requires DATABASE_URL pointing to a migrated database named exactly arteuction_test.
 */
import { ForbiddenException, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { ArtLotService } from '../art-lot/art-lot.service';
import { ArtmetroService } from '../artmetro/artmetro.service';
import { ImpactEventService } from '../impact/impact-event.service';
import { ImpactProjectService } from '../impact/impact-project.service';
import { PrismaService } from '../prisma.service';
import { ProfileService } from '../profile/profile.service';
import { GovernanceService } from './governance.service';

const describeWithDb = process.env.DATABASE_URL ? describe : describe.skip;
const P = 'pubdb'; // prefix of every row this suite creates
const DAY = 86_400_000;

describeWithDb('Privacy, impact and ArtMetro on MariaDB', () => {
  let db: PrismaService; let governance: GovernanceService; let artmetro: ArtmetroService;
  const id = {} as Record<'artist' | 'buyer' | 'admin' | 'staff' | 'artwork' | 'lot' | 'item' | 'exhibition' | 'artifact' | 'offer', bigint>;
  const n = (key: keyof typeof id) => Number(id[key]);

  const withoutForeignKeys = <T>(work: (tx: any) => Promise<T>) => db.$transaction(async (tx) => {
    await tx.$executeRawUnsafe('SET FOREIGN_KEY_CHECKS = 0');
    try { return await work(tx); } finally { await tx.$executeRawUnsafe('SET FOREIGN_KEY_CHECKS = 1'); }
  }, { timeout: 30_000 });

  async function cleanup() {
    const users = `(SELECT id FROM users WHERE email LIKE '${P}-%' OR name LIKE '${P}-%')`;
    const works = `(SELECT id FROM artworks WHERE slug LIKE '${P}-%')`;
    const lots  = `(SELECT id FROM art_lots WHERE artwork_id IN ${works})`;
    const shows = `(SELECT id FROM exhibitions WHERE slug LIKE '${P}-%')`;
    const labels = `(SELECT id FROM artmetro_artifacts WHERE exhibition_id IN ${shows})`;
    // An erased user has no prefix any more, so its rows are found through this suite's own data.
    const erased = `(SELECT id FROM (SELECT id FROM users WHERE email LIKE 'erased_user_%@erased.invalid') e)`;
    await withoutForeignKeys(async (tx) => {
      for (const sql of [
        `DELETE FROM domain_events WHERE idempotency_key LIKE '%${P}%' OR (event_type = 'user.erased' AND aggregate_id IN ${erased})`,
        `DELETE FROM impact_events WHERE idempotency_key LIKE '${P}-%'`,
        `DELETE FROM artwork_sdg_claims WHERE artwork_id IN ${works}`,
        `DELETE FROM evidence WHERE impact_project_id IN (SELECT id FROM impact_projects WHERE slug LIKE '${P}-%')`,
        `DELETE FROM impact_projects WHERE slug LIKE '${P}-%'`,
        `DELETE FROM artmetro_artifact_scans WHERE artifact_id IN ${labels}`, `DELETE FROM artmetro_visits WHERE artifact_id IN ${labels}`,
        `DELETE FROM artmetro_artifacts WHERE exhibition_id IN ${shows}`, `DELETE FROM exhibitions WHERE slug LIKE '${P}-%'`,
        `DELETE FROM artmetro_route_stops WHERE route_id IN (SELECT id FROM artmetro_routes WHERE slug LIKE '${P}-%')`,
        `DELETE FROM artmetro_routes WHERE slug LIKE '${P}-%'`,
        `DELETE FROM ledger_entries WHERE idempotency_key LIKE '${P}-%'`, `DELETE FROM settlements WHERE stripe_payment_intent_id LIKE '${P}-%'`,
        `DELETE FROM bids WHERE auction_item_id IN (SELECT id FROM auction_items WHERE art_lot_id IN ${lots})`,
        `DELETE FROM auction_items WHERE art_lot_id IN ${lots}`, `DELETE FROM auctions WHERE slug LIKE '${P}-%'`,
        `DELETE FROM auction_fulfillments WHERE auction_item_id NOT IN (SELECT id FROM auction_items)`, `DELETE FROM consignments WHERE artwork_id IN ${works}`,
        `DELETE FROM sell_now_offers WHERE art_lot_id IN ${lots}`, `DELETE FROM art_lots WHERE artwork_id IN ${works}`, `DELETE FROM artworks WHERE slug LIKE '${P}-%'`,
        `DELETE FROM gallery_staff WHERE gallery_id IN (SELECT id FROM galleries WHERE slug LIKE '${P}-%')`, `DELETE FROM galleries WHERE slug LIKE '${P}-%'`,
        `DELETE FROM venues WHERE slug LIKE '${P}-%'`, `DELETE FROM geo_localities WHERE slug LIKE '${P}-%'`,
        ...['refresh_tokens', 'sessions', 'user_consents', 'api_clients', 'watchlist'].map((t) => `DELETE FROM ${t} WHERE user_id IN ${users} OR user_id IN ${erased}`),
        `DELETE FROM governance_policies WHERE version LIKE '${P}%'`, `DELETE FROM password_reset_tokens WHERE email LIKE '${P}-%'`,
        `DELETE FROM personal_access_tokens WHERE name LIKE '${P}-%'`,
        `DELETE FROM artist_applications WHERE artist_profile_id IN (SELECT id FROM artist_profiles WHERE user_id IN ${erased})`,
        `DELETE FROM artist_profiles WHERE user_id IN ${erased} OR slug LIKE '${P}-%'`,
        `DELETE FROM users WHERE email LIKE '${P}-%' OR id IN ${erased}`,
      ]) await tx.$executeRawUnsafe(sql);
    });
  }

  beforeAll(async () => {
    db = new PrismaService();
    await db.$connect();
    const [{ name }] = await db.$queryRaw<[{ name: string }]>`SELECT DATABASE() AS name`;
    if (name !== 'arteuction_test') throw new Error(`Refusing to write to database "${name}"`);
    await cleanup();
    governance = new GovernanceService(db); artmetro = new ArtmetroService(db);

    for (const [key, role] of [['artist', 'artist'], ['buyer', 'buyer'], ['admin', 'admin'], ['staff', 'buyer']] as const)
      id[key] = (await db.user.create({ data: { name: `${P}-${key}`, email: `${P}-${key}@test.invalid`, password: 'x', role } as any })).id;
    id.artwork = (await db.artworks.create({ data: { user_id: id.artist, title: 'Sea', slug: `${P}-sea`, status: 'listed' } })).id;
    id.lot = (await db.art_lots.create({ data: { artwork_id: id.artwork, consignor_id: id.artist, status: 'active', starting_bid_cents: 5000n, reserve_price_cents: 9999n } })).id;
    const auction = await db.auction.create({ data: { title: 'A', slug: `${P}-auction`, status: 'live', starts_at: new Date(Date.now() - DAY), ends_at: new Date(Date.now() + DAY) } });
    id.item = (await db.auctionItem.create({ data: { auction_id: auction.id, art_lot_id: id.lot, lot_number: 1, status: 'open', bid_increment_cents: 700n } })).id;
    id.offer = (await db.sell_now_offers.create({ data: { art_lot_id: id.lot, buyer_id: id.buyer, offered_price_cents: 100n, agreed_price_cents: 100n, status: 'paid', stripe_payment_intent_id: `${P}-pi`, created_at: new Date() } })).id;

    await withoutForeignKeys(async (tx) => {
      const settlement = await tx.settlements.create({ data: {
        stripe_payment_intent_id: `${P}-pi`, stripe_event_id: `${P}-evt`, gross_cents: 100, profile_key: 'social_pilot_45_45_10', profile_version: 1,
        artist_bps: 4500, fund_bps: 4500, ops_bps: 1000, artist_cents: 45, fund_cents: 45, ops_cents: 10,
      } });
      await tx.ledger_entries.create({ data: { settlement_id: settlement.id, type: 'credit', amount_cents: 45, idempotency_key: `${P}-ledger` } });
      const place = await tx.geo_localities.create({ data: { geo_municipality_id: 0n, name: 'Sofia', slug: `${P}-sofia`, ekatte: P } });
      const venue = await tx.venues.create({ data: { name: 'Hall', slug: `${P}-hall`, geo_locality_id: place.id } });
      const gallery = await tx.galleries.create({ data: { name: 'G', slug: `${P}-gallery`, venue_id: venue.id } });
      await tx.gallery_staff.create({ data: { gallery_id: gallery.id, user_id: id.staff, role: 'curator', status: 'active' } });
      const show = await tx.exhibitions.create({ data: { title: 'Show', slug: `${P}-show`, venue_id: venue.id, starts_at: new Date(), ends_at: new Date(Date.now() + DAY) } });
      id.exhibition = show.id;
      id.artifact = (await tx.artmetro_artifacts.create({ data: { exhibition_id: show.id, title: 'Label', qr_token: `${P}-token` } })).id;
      for (const [slug, published] of [['open', true], ['hidden', false]] as const) {
        const route = await tx.artmetro_routes.create({ data: { title: `${P} ${slug}`, slug: `${P}-${slug}`, is_published: published } });
        await tx.artmetro_route_stops.create({ data: { route_id: route.id, venue_id: venue.id, sort_order: 1, notes: 'Start' } });
      }
    });
  }, 60_000);
  afterAll(async () => { await cleanup(); await db.$disconnect(); }, 60_000);

  it('the export has the data of the user, and the ledger of their sales', async () => {
    const artist = await governance.exportData(n('artist'));
    expect(artist.subject).toMatchObject({ email: `${P}-artist@test.invalid`, role: 'artist' });
    expect(artist.subject).not.toHaveProperty('password');
    expect(artist.artworks).toHaveLength(1);
    expect(artist.sales).toMatchObject([{ id: id.lot, artwork_id: id.artwork, status: 'active', sell_now_offers: [{ status: 'paid', agreed_price_cents: 100n }], auction_items: [] }]);
    expect(JSON.stringify(artist.sales, (_, value) => (typeof value === 'bigint' ? Number(value) : value))).not.toContain('buyer');
    expect(artist.ledger_entries).toMatchObject([{ amount_cents: 45, type: 'credit' }]);
    const buyer = await governance.exportData(n('buyer'));
    expect(buyer.sell_now_offers).toMatchObject([{ id: id.offer, status: 'paid' }]);
    expect([buyer.artworks, buyer.ledger_entries, buyer.sales]).toEqual([[], [], []]);
  });

  it('the export has everything personal, and nothing of other people', async () => {
    const [user, reviewer] = [n('staff'), id.admin];
    const own = { user_id: id.staff };
    const profile = await db.artist_profiles.create({ data: { ...own, display_name: 'Staff', slug: `${P}-staff`, bio: 'b', reviewed_by: reviewer } });
    await db.artist_applications.create({ data: { artist_profile_id: profile.id, motivation: 'm', status: 'submitted', reviewed_by: reviewer } });
    const policy = await db.governance_policies.create({ data: { type: 'privacy_policy', version: `${P}2`, effective_from: new Date(), is_active: false } });
    await db.user_consents.create({ data: { ...own, governance_policy_id: policy.id, consented_at: new Date(), ip_address: '10.0.0.2' } });
    const delivery = await db.auction_fulfillments.create({ data: { auction_item_id: id.item, winner_user_id: id.staff, shipping_name: 'S', shipping_line1: 'Street 1', shipping_city: 'Vidin', shipping_postal_code: '3700', shipping_country: 'BG' } });
    const report = await db.disputes.create({ data: { type: 'other', description: 'Torn', opened_by: id.staff, resolved_by: reviewer } });
    const data = await governance.exportData(user);
    expect(data).toMatchObject({
      artist_profile: { display_name: 'Staff', bio: 'b', artist_applications: [{ motivation: 'm' }] }, consents: [{ ip_address: '10.0.0.2', governance_policies: { version: `${P}2` } }],
      deliveries: [{ shipping_line1: 'Street 1' }], consignments: [], book_purchases: [], books: [], book_reviews: [], reports: [{ description: 'Torn' }],
    });
    expect(JSON.stringify(data, (_, value) => (typeof value === 'bigint' ? Number(value) : value))).not.toContain('reviewed_by');
    expect((await governance.exportData(n('buyer'))).deliveries).toEqual([]);
    await db.disputes.delete({ where: { id: report.id } });
    await db.auction_fulfillments.delete({ where: { id: delivery.id } });
    await db.artist_applications.deleteMany({ where: { artist_profile_id: profile.id } });
    await db.artist_profiles.delete({ where: { id: profile.id } });
  });

  it('lists the offers of the buyer and of the seller', async () => {
    const profile = new ProfileService(db);
    for (const page of [await profile.getMyOffers(n('buyer')), await profile.getGalleryOffers(n('artist'))]) {
      expect(page.meta.total).toBe(1);
      expect(page.data).toMatchObject([{ id: id.offer, artwork: { slug: `${P}-sea` } }]);
    }
    expect((await profile.getMyOffers(n('artist'))).meta.total).toBe(0);
  });

  it('nobody is erased while a sale still needs them', async () => {
    const both = [n('buyer'), n('artist')];
    const refusals = () => Promise.all(both.map((user) => governance.requestErasure(user).then(() => 'erased', (error: Error) => error.message)));
    // The buyer has paid, the artist has not sent the work, and the lot is still for sale.
    expect(await refusals()).toEqual([
      'Your account cannot be erased yet. A work that you bought or sold is not paid or delivered yet.',
      'Your account cannot be erased yet. A work of yours is for sale. Take it back under My sales, or write to us if somebody else sells it for you. A work that you bought or sold is not paid or delivered yet.',
    ]);
    // The whole payment was given back, but now the buyer leads an auction.
    await db.settlements.updateMany({ where: { stripe_payment_intent_id: `${P}-pi` }, data: { status: 'refunded' } });
    const bid = await db.bid.create({ data: { auction_item_id: id.item, user_id: id.buyer, amount_cents: 5000n, status: 'accepted' } });
    expect((await refusals())[0]).toBe('Your account cannot be erased yet. You have the highest bid in an auction that is not decided.');
    // Won, and on its way.
    await db.bid.update({ where: { id: bid.id }, data: { status: 'won' } });
    await db.auctionItem.update({ where: { id: id.item }, data: { status: 'sold', winning_bid_id: bid.id, fulfillment_status: 'shipped' } });
    expect(await refusals()).toEqual([expect.stringMatching(/yet\. A work that you bought/), expect.stringMatching(/not paid or delivered yet\.$/)]);
    expect((await db.user.findUniqueOrThrow({ where: { id: id.buyer } })).email).toBe(`${P}-buyer@test.invalid`);

    await db.auctionItem.update({ where: { id: id.item }, data: { status: 'open', winning_bid_id: null, fulfillment_status: 'none' } });
    await db.bid.delete({ where: { id: bid.id } });
    await db.settlements.updateMany({ where: { stripe_payment_intent_id: `${P}-pi` }, data: { status: 'completed' } });
  });

  it('erasure removes who the user was and every way in, and keeps the sales', async () => {
    const user = await db.user.create({ data: { name: 'Real Name', email: `${P}-gone@test.invalid`, password: 'hash', role: 'buyer', remember_token: 't' } as any });
    const other = `${P}-other-token`;
    const policy = await db.governance_policies.create({ data: { type: 'privacy_policy', version: `${P}1`, effective_from: new Date(), is_active: true } });
    const offer = await db.sell_now_offers.create({ data: { art_lot_id: id.lot, buyer_id: user.id, offered_price_cents: 1n } });
    await db.user_consents.create({ data: { user_id: user.id, governance_policy_id: policy.id, consented_at: new Date() } });
    await db.refresh_tokens.create({ data: { user_id: user.id, token_hash: `${P}-refresh`, expires_at: new Date() } });
    await db.password_reset_tokens.create({ data: { email: `${P}-gone@test.invalid`, token: 'x' } });
    await db.sessions.create({ data: { id: `${P}-session`, user_id: user.id, payload: '', last_activity: 1 } });
    const profile = await db.artist_profiles.create({ data: { user_id: user.id, display_name: 'Real Name', slug: `${P}-real-name`, bio: 'b', website: 'w', instagram_handle: 'i', status: 'approved' } });
    await db.artist_applications.create({ data: { artist_profile_id: profile.id, portfolio_url: 'https://real.test', motivation: 'm', status: 'submitted' } });
    await db.artmetro_artifact_scans.create({ data: { artifact_id: id.artifact, user_id: user.id, ip_address: '10.0.0.1', user_agent: 'ua', campaign: 'erased' } });
    await db.api_clients.create({ data: { name: P, key_hash: `${P}-key`, key_prefix: P, user_id: user.id } });
    for (const [name, owner] of [[`${P}-own-token`, user.id], [other, id.buyer]] as const)
      await db.personal_access_tokens.create({ data: { name, token: name, tokenable_type: 'App\\Models\\User', tokenable_id: owner } });

    await db.admin_audit_log.create({ data: { actor_id: user.id, subject_type: 'User', subject_id: user.id, action: 'login', payload: '{"ip":"10.0.0.3"}', created_at: new Date() } });
    // A gallery holds a work of this person, and has prepared a lot. Nobody can sell it afterwards.
    const work = await db.artworks.create({ data: { user_id: user.id, title: 'Left', slug: `${P}-left`, status: 'listed' } });
    const consignment = await db.consignments.create({ data: { artwork_id: work.id, owner_id: user.id, consignor_id: user.id, commission_bps: 1000, status: 'active' } });
    const draft = await db.art_lots.create({ data: { artwork_id: work.id, consignor_id: user.id, consignment_id: consignment.id, status: 'draft' } });

    const house = await db.galleries.create({ data: { name: P, slug: `${P}-left-house` } });
    await db.gallery_staff.create({ data: { gallery_id: house.id, user_id: user.id, role: 'owner' } });
    await db.collections.create({ data: { owner_id: user.id, title: 'Aunt Real Name', slug: `${P}-aunt`, visibility: 'public', collection_artworks: { create: { artwork_id: work.id } } } });
    expect(await governance.exportData(Number(user.id))).toMatchObject({ gallery_roles: [{ gallery_id: house.id, role: 'owner' }], collections: [{ title: 'Aunt Real Name', collection_artworks: [{ artwork_id: work.id }] }] });

    await Promise.all([1, 2].map(() => governance.requestErasure(Number(user.id)))); // twice at once
    await governance.requestErasure(Number(user.id));

    expect(await db.gallery_staff.findMany({ where: { user_id: user.id }, select: { status: true } })).toEqual([{ status: 'revoked' }]);
    expect(await db.collections.count({ where: { owner_id: user.id } })).toBe(0);
    await db.galleries.delete({ where: { id: house.id } });
    const name = `erased_user_${user.id}`;
    expect(await db.user.findUniqueOrThrow({ where: { id: user.id } })).toMatchObject({ name, email: expect.stringMatching(new RegExp(`^${name}_[0-9a-f]{12}@erased\\.invalid$`)), password: '', remember_token: null });
    expect(await db.artist_profiles.findUniqueOrThrow({ where: { id: profile.id } })).toMatchObject({ display_name: 'Erased artist', slug: `erased_artist_${profile.id}`, bio: null, website: null, instagram_handle: null, status: 'suspended' });
    expect(await db.artist_applications.findFirstOrThrow({ where: { artist_profile_id: profile.id } })).toMatchObject({ portfolio_url: null, motivation: null, status: 'rejected' });
    expect(await db.artmetro_artifact_scans.findFirstOrThrow({ where: { user_id: user.id } })).toMatchObject({ ip_address: null, user_agent: null, campaign: 'erased' });
    await db.artmetro_artifact_scans.deleteMany({ where: { user_id: user.id } });
    expect(await db.refresh_tokens.count({ where: { user_id: user.id } })).toBe(0);
    expect(await db.sessions.count({ where: { user_id: user.id } })).toBe(0);
    expect(await db.password_reset_tokens.count({ where: { email: `${P}-gone@test.invalid` } })).toBe(0);
    expect((await db.personal_access_tokens.findMany({ where: { name: { startsWith: P } } })).map((t) => t.name)).toEqual([other]);
    expect((await db.api_clients.findFirstOrThrow({ where: { user_id: user.id } })).is_active).toBe(false);
    expect((await db.user_consents.findFirstOrThrow({ where: { user_id: user.id } })).withdrawn_at).not.toBeNull();
    expect(await db.sell_now_offers.count({ where: { id: offer.id } })).toBe(1);
    expect(await db.domain_events.count({ where: { idempotency_key: `user.erased:${user.id}` } })).toBe(1);

    expect((await db.sell_now_offers.findUniqueOrThrow({ where: { id: offer.id } })).status).toBe('expired'); // nobody can accept it any more
    expect((await db.admin_audit_log.findFirstOrThrow({ where: { actor_id: user.id, action: 'login' } })).payload).toBeNull(); // the address of the sign-in
    await db.admin_audit_log.deleteMany({ where: { actor_id: user.id } });
    expect((await db.consignments.findUniqueOrThrow({ where: { id: consignment.id } })).status).toBe('terminated');
    expect((await db.art_lots.findUniqueOrThrow({ where: { id: draft.id } })).status).toBe('archived');

    await expect(governance.requestErasure(n('admin'))).rejects.toThrow(UnprocessableEntityException);
    expect((await db.user.findUniqueOrThrow({ where: { id: id.admin } })).name).toBe(`${P}-admin`);
  });

  it('impact is recorded once, for approved claims, and never in the ledger or donations', async () => {
    const impact = new ImpactEventService(db);
    const claim = await db.artwork_sdg_claims.create({ data: { artwork_id: id.artwork, sdg_number: 4, rationale: 'r' } });
    const dto = { metric: 'artworks_sold', magnitude: 2, idempotency_key: `${P}-impact`, art_lot_id: n('lot'), note: 'for staff' };
    await expect(impact.record(Number(claim.id), dto)).rejects.toThrow('approved');
    await db.artwork_sdg_claims.update({ where: { id: claim.id }, data: { status: 'approved' } });
    const before = [await db.ledger_entries.count(), await db.donations.count()];

    const first = await impact.record(Number(claim.id), dto);
    expect(first).toMatchObject({ sdg_number: 4, magnitude: 2n, type: 'event', art_lot_id: id.lot });
    expect((await impact.record(Number(claim.id), dto)).id).toBe(first.id);
    await expect(impact.record(Number(claim.id), { ...dto, magnitude: 3 })).rejects.toThrow('already used');
    await expect(impact.record(Number(claim.id), { ...dto, art_lot_id: undefined, auction_item_id: n('item') })).rejects.toThrow('already used'); // another source
    expect(Object.keys(await impact.getEvent(Number(first.id)))).not.toEqual(expect.arrayContaining(['note'])); // public
    for (const wrong of [{ idempotency_key: `${P}-`.padEnd(85, 'x') }, { magnitude: 1.5 }, { magnitude: 0 }, { metric: 'likes' }, { donation_id: 1 }, { art_lot_id: 999_999_999, idempotency_key: `${P}-none` }])
      await expect(impact.record(Number(claim.id), { ...dto, ...wrong })).rejects.toThrow(UnprocessableEntityException);
    await expect(impact.record(999_999_999, { ...dto, idempotency_key: `${P}-no-claim` })).rejects.toThrow(NotFoundException);

    await impact.record(Number(claim.id), { ...dto, idempotency_key: `${P}-`.padEnd(84, 'x') }); // the longest key that fits
    expect(await db.impact_events.count({ where: { artwork_sdg_claim_id: claim.id } })).toBe(2);
    expect(await db.domain_events.count({ where: { idempotency_key: `impact.recorded:${P}-impact` } })).toBe(1);
    expect([await db.ledger_entries.count(), await db.donations.count()]).toEqual(before);
  });

  it('evidence of an impact project waits for verification, and its document stays private', async () => {
    const projects = new ImpactProjectService(db);
    await db.impact_projects.create({ data: { title: 'P', slug: `${P}-project` } });
    const added = await projects.addEvidence(`${P}-project`, { type: 'impact', document_path: 'private/a.pdf', issued_at: '2026-02-03' });
    expect(added).toMatchObject({ subject_type: 'App\\Models\\ImpactProject', verification_status: 'pending', issued_at: new Date('2026-02-03T00:00:00Z') });
    await expect(projects.addEvidence(`${P}-project`, { type: 'photo' })).rejects.toThrow(UnprocessableEntityException);
    const { data } = await projects.listEvidence(`${P}-project`);
    expect(data).toHaveLength(1);
    expect(data[0]).not.toHaveProperty('document_path');
  });

  it('a QR label shows what is for sale, without the reserve price', async () => {
    await db.artmetro_artifacts.update({ where: { id: id.artifact }, data: { sellable_type: 'App\\Models\\Artwork', sellable_id: id.artwork } });
    expect((await artmetro.artifact(`${P}-token`)).artwork).toMatchObject({ slug: `${P}-sea` }); // before it is for sale
    await db.artmetro_artifacts.update({ where: { id: id.artifact }, data: { sellable_type: null, sellable_id: null } });
    expect(await artmetro.artifact(`${P}-token`)).toMatchObject({ artifact: { title: 'Label', exhibition: { title: 'Show' }, sale: null }, artwork: null });
    await expect(artmetro.linkLot(n('artifact'), { id: n('buyer'), role: 'buyer' }, { art_lot_id: n('lot') })).rejects.toThrow(ForbiddenException);
    await expect(artmetro.linkLot(n('artifact'), { id: n('staff'), role: 'buyer' }, {})).rejects.toThrow(UnprocessableEntityException);
    expect(await artmetro.linkLot(n('artifact'), { id: n('staff'), role: 'buyer' }, { art_lot_id: n('lot') })).toMatchObject({ art_lot_id: id.lot });

    const shown = await artmetro.artifact(`${P}-token`);
    expect(shown).toMatchObject({ artwork: { slug: `${P}-sea` }, artifact: { sale: { lot_id: id.lot, auction_item: { current_bid_cents: null, next_bid_cents: 5000n } } } });
    expect(JSON.stringify(shown, (_k, v) => (typeof v === 'bigint' ? Number(v) : v))).not.toContain('9999');
    await db.bid.create({ data: { auction_item_id: id.item, user_id: id.buyer, amount_cents: 6000n, status: 'accepted' } as any });
    expect((await artmetro.artifact(`${P}-token`)).artifact.sale!.auction_item).toMatchObject({ current_bid_cents: 6000n, next_bid_cents: 6700n });
    const { auction_id } = await db.auctionItem.findUniqueOrThrow({ where: { id: id.item } });
    const { status } = await db.auction.findUniqueOrThrow({ where: { id: auction_id } });
    await db.auction.update({ where: { id: auction_id }, data: { status: 'draft' } });
    expect((await artmetro.artifact(`${P}-token`)).artifact.sale!.auction_item).toBeNull(); // not announced yet
    await db.auction.update({ where: { id: auction_id }, data: { status } });

    await db.art_lots.update({ where: { id: id.lot }, data: { status: 'sold' } });
    await expect(artmetro.linkLot(n('artifact'), { id: n('admin'), role: 'admin' }, { art_lot_id: n('lot') })).rejects.toThrow('must be active');
    expect((await artmetro.linkLot(n('artifact'), { id: n('admin'), role: 'admin' }, { art_lot_id: null })).art_lot_id).toBeNull();
    await db.art_lots.update({ where: { id: id.lot }, data: { status: 'active' } });
  });

  it('scans and visits are counted, reading a label is not', async () => {
    await artmetro.recordScan(`${P}-token`, { userId: null, ip: '::1', userAgent: 'x'.repeat(900), language: 'bg-BG' }, { campaign: 'c' });
    await artmetro.recordVisit(n('artifact'), n('buyer'), { time_on_page_seconds: 12, ar_launched: true });
    await expect(artmetro.recordVisit(n('artifact'), null, { video_watched: 'yes' })).rejects.toThrow(UnprocessableEntityException);
    await expect(artmetro.recordScan('unknown', { userId: null })).rejects.toThrow(NotFoundException);
    expect(await db.artmetro_artifact_scans.findMany({ where: { artifact_id: id.artifact } })).toMatchObject([{ user_id: null, locale: 'bg-BG', campaign: 'c', user_agent: 'x'.repeat(500) }]);
    expect(await db.artmetro_visits.findMany({ where: { artifact_id: id.artifact } })).toMatchObject([{ user_id: id.buyer, time_on_page_seconds: 12, ar_launched: true, bid_clicked: false }]);
  });

  it('only published routes are public', async () => {
    const mine = (await artmetro.routes()).routes.filter((r) => r.slug.startsWith(P));
    expect(mine).toMatchObject([{ slug: `${P}-open`, stops_count: 1 }]);
    expect((await artmetro.route(Number(mine[0].id))).route.stops).toMatchObject([{ notes: 'Start', venue: { name: 'Hall', slug: `${P}-hall`, locality: 'Sofia' } }]);
    const hidden = await db.artmetro_routes.findFirstOrThrow({ where: { slug: `${P}-hidden` } });
    await expect(artmetro.route(Number(hidden.id))).rejects.toThrow(NotFoundException);
  });

  it('the provenance of a lot comes from its events', async () => {
    await db.domain_events.create({ data: { aggregate_type: 'ArtLot', aggregate_id: id.lot, event_type: 'art_lot.published', payload: `{"user_id":${id.artist},"gallery_id":4}`, idempotency_key: `${P}-event`, created_at: new Date() } });
    const { '@graph': graph } = await new ArtLotService(db).getProvenance(String(id.lot));
    expect(graph.map((node) => node['@type'].at(-1))).toEqual(['arto:Artwork', 'arto:ArtLot', 'arto:ArtLotPublished', 'arto:Gallery']);
  });
});
