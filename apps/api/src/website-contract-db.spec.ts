/**
 * What the pages of resources/frontend send and read, on a real MariaDB.
 * The pages crash or stay empty when one of these fields is missing.
 *
 * Requires DATABASE_URL pointing to a migrated database named exactly arteuction_test.
 */
import { NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { ArtLotService } from './art-lot/art-lot.service';
import { ArtistService } from './artist/artist.service';
import { ArtworkService } from './artwork/artwork.service';
import { ArtworkImageService } from './artwork/artwork-image.service';
import sharp from 'sharp';
import { AuctionService } from './auction/auction.service';
import { BidConcurrencyService } from './auction/bid-concurrency.service';
import { nextBidCents } from './auction/next-bid';
import { ListQueryPipe } from './common/list-query';
import { ConsignmentService } from './consignment/consignment.service';
import { PrismaService } from './prisma.service';
import { ProfileService } from './profile/profile.service';
import { VenueService } from './venue/venue.service';

const describeWithDb = process.env.DATABASE_URL ? describe : describe.skip;
const P = 'webdb'; // prefix of every row this suite creates
const DAY = 86_400_000;
const COPIES = { thumb: 'a/thumb.webp', medium: 'a/medium.webp', large: 'a/large.webp' };

describeWithDb('What the website reads, on MariaDB', () => {
  let db: PrismaService; let artworks: ArtworkService; let auctions: AuctionService; let profile: ProfileService;
  const id = {} as Record<'artist' | 'buyer' | 'rival' | 'sea' | 'lot' | 'auction' | 'item' | 'venue', bigint>;
  const n = (key: keyof typeof id) => Number(id[key]);
  const artist = () => ({ id: n('artist'), role: 'artist' });
  const list = (query: Record<string, string>) => artworks.listArtworks(new ListQueryPipe().transform(query) as any);

  const withoutForeignKeys = <T>(work: (tx: any) => Promise<T>) => db.$transaction(async (tx) => {
    await tx.$executeRawUnsafe('SET FOREIGN_KEY_CHECKS = 0');
    try { return await work(tx); } finally { await tx.$executeRawUnsafe('SET FOREIGN_KEY_CHECKS = 1'); }
  }, { timeout: 30_000 });

  async function cleanup() {
    const users = `(SELECT id FROM users WHERE email LIKE '${P}-%')`;
    const works = `(SELECT id FROM artworks WHERE user_id IN ${users})`;
    const lots = `(SELECT id FROM art_lots WHERE artwork_id IN ${works})`;
    const items = `(SELECT id FROM auction_items WHERE art_lot_id IN ${lots})`;
    await withoutForeignKeys(async (tx) => {
      for (const sql of [
        `DELETE FROM artmetro_artifacts WHERE exhibition_id IN (SELECT id FROM exhibitions WHERE slug LIKE '${P}-%')`,
        `DELETE FROM exhibitions WHERE slug LIKE '${P}-%'`,
        `DELETE FROM consignments WHERE consignor_id IN ${users}`, `DELETE FROM galleries WHERE slug LIKE '${P}-%'`,
        `DELETE FROM auction_fulfillments WHERE auction_item_id IN ${items}`,
        `DELETE FROM bids WHERE auction_item_id IN ${items}`, `DELETE FROM auction_items WHERE art_lot_id IN ${lots}`,
        `DELETE FROM auctions WHERE slug LIKE '${P}-%'`, `DELETE FROM auction_rulesets WHERE name LIKE '${P}-%'`,
        `DELETE FROM sell_now_offers WHERE art_lot_id IN ${lots}`,
        `DELETE FROM art_lots WHERE artwork_id IN ${works}`, `DELETE FROM artworks WHERE user_id IN ${users}`,
        `DELETE FROM artist_profiles WHERE slug LIKE '${P}-%'`,
        `DELETE FROM venues WHERE slug LIKE '${P}-%'`, `DELETE FROM geo_localities WHERE slug LIKE '${P}-%'`,
        `DELETE FROM users WHERE email LIKE '${P}-%'`,
      ]) await tx.$executeRawUnsafe(sql);
    });
  }

  beforeAll(async () => {
    db = new PrismaService();
    await db.$connect();
    const [{ name }] = await db.$queryRaw<[{ name: string }]>`SELECT DATABASE() AS name`;
    if (name !== 'arteuction_test') throw new Error(`Refusing to write to database "${name}"`);
    await cleanup();
    artworks = new ArtworkService(db);
    auctions = new AuctionService(db); profile = new ProfileService(db);

    for (const [key, role] of [['artist', 'artist'], ['buyer', 'buyer'], ['rival', 'buyer']] as const)
      id[key] = (await db.user.create({ data: { name: `Name of ${key}`, email: `${P}-${key}@test.invalid`, password: 'x', role } as any })).id;
    await db.artist_profiles.create({ data: { user_id: id.artist, display_name: 'Artist', slug: `${P}-artist`, status: 'approved', review_note: 'internal' } as any });
    id.sea = (await db.artworks.create({ data: {
      user_id: id.artist, title: 'The sea at dawn', slug: `${P}-sea`, status: 'listed', primary_image_key: 'quarantine/original.jpg',
      primary_image_status: 'confirmed', image_derivatives: JSON.stringify(COPIES), created_at: new Date(),
    } })).id;
    id.lot = (await db.art_lots.create({ data: { artwork_id: id.sea, consignor_id: id.artist, status: 'active', currency: 'EUR', starting_bid_cents: 5000n, reserve_price_cents: 777_777n } })).id;
    const rules = await db.auction_rulesets.create({ data: { name: `${P}-rules`, default_bid_increment_cents: 300n } });
    const auction = await db.auction.create({ data: { title: 'Winter', slug: `${P}-live`, status: 'live', currency: 'EUR', ruleset_id: rules.id, starts_at: new Date(Date.now() - DAY), ends_at: new Date(Date.now() + DAY) } });
    id.auction = auction.id;
    id.item = (await db.auctionItem.create({ data: { auction_id: auction.id, art_lot_id: id.lot, lot_number: 1, status: 'open' } })).id;
    for (const status of ['draft', 'closed'] as const)
      await db.auction.create({ data: { title: status, slug: `${P}-${status}`, status, starts_at: new Date(), ends_at: new Date() } });

    await withoutForeignKeys(async (tx) => {
      const place = await tx.geo_localities.create({ data: { geo_municipality_id: 0n, name: 'Vidin', slug: `${P}-vidin`, ekatte: P } });
      const venue = await tx.venues.create({ data: { name: 'Hall', slug: `${P}-hall`, geo_locality_id: place.id, latitude: '43.9961600', longitude: '22.8679300', website: 'https://hall.example' } });
      id.venue = venue.id;
      await tx.auction.update({ where: { slug: `${P}-live` }, data: { venue_id: venue.id } });
      const show = async (slug: string, ends: number) => (await tx.exhibitions.create({ data: { title: slug, slug: `${P}-${slug}`, venue_id: venue.id, starts_at: new Date(Date.now() - 5 * DAY), ends_at: new Date(Date.now() + ends) } })).id;
      const midnight = new Date().setUTCHours(0, 0, 0, 0) - Date.now(); // "until today", sent as a date without a time
      const [now, past] = [await show('now', midnight), await show('past', -DAY)];
      const hidden = await tx.artworks.create({ data: { user_id: id.artist, title: 'Secret', slug: `${P}-secret`, status: 'draft' } });
      const label = (data: object) => tx.artmetro_artifacts.create({ data: { title: 'Label', ...data } });
      await label({ exhibition_id: now, qr_token: `${P}-1`, art_lot_id: id.lot });
      await label({ exhibition_id: now, qr_token: `${P}-2`, sellable_type: 'App\\Models\\Artwork', sellable_id: hidden.id });
      await label({ exhibition_id: now, qr_token: `${P}-3` });
      await label({ exhibition_id: past, qr_token: `${P}-4`, art_lot_id: id.lot });
      const gallery = await tx.galleries.create({ data: { name: 'Gallery', slug: `${P}-gallery`, venue_id: venue.id } });
      await tx.consignments.create({ data: { artwork_id: id.sea, gallery_id: gallery.id, owner_id: id.artist, consignor_id: id.artist, commission_bps: 1500, status: 'draft', notes: 'Fragile', created_at: new Date() } });
    });
  }, 60_000);

  afterAll(async () => { await cleanup(); await db.$disconnect(); }, 60_000);

  it('an artwork has its artist and its public image copies, in the list and on its page', async () => {
    const expected = {
      slug: `${P}-sea`, is_original: true, edition_number: null, primary_image_status: 'confirmed',
      artist: { id: id.artist, name: 'Name of artist', profile_slug: `${P}-artist` }, image_derivatives: COPIES,
    };
    const found = await list({ search: 'SEA AT', page: '1', artist_id: String(id.artist) });
    expect(found).toMatchObject({ data: [expected], meta: { current_page: 1, last_page: 1, total: 1 } });
    expect((await list({ q: 'sea', medium: 'sculpture', artist_id: String(id.artist) })).data).toEqual([]);
    expect(await artworks.showArtwork(`${P}-sea`, null)).toMatchObject(expected);
    expect(JSON.stringify([found, await artworks.showArtwork(`${P}-sea`, null)], (_, v) => (typeof v === 'bigint' ? Number(v) : v))).not.toContain('quarantine');
    await expect(list({ medium: 'marble' })).rejects.toThrow(UnprocessableEntityException);
    await expect(list({ status: 'x' })).rejects.toThrow(UnprocessableEntityException);
  });

  it('the forms of the artist work exactly as they are sent', async () => {
    const form = { title: 'Камък', medium: '', dimensions: '', year_created: null, description: '', is_original: false, edition_number: 2, edition_total: 10 };
    const [created, twin] = [await artworks.createArtwork(n('artist'), form), await artworks.createArtwork(n('artist'), form)];
    expect(created).toMatchObject({ title: 'Камък', status: 'draft', medium: 'other', dimensions: null, description: null, is_original: false, edition_number: 2, edition_total: 10, artist: { name: 'Name of artist' } });
    expect(created.slug).toMatch(/^камък-/);
    expect(twin.slug).not.toBe(created.slug);

    const saved = await artworks.updateArtwork(created.slug, n('artist'), 'artist', { ...form, medium: 'sculpture', year_created: 1950, edition_number: 3 });
    expect(saved).toMatchObject({ medium: 'sculpture', year_created: 1950, edition_number: 3, edition_total: 10 });
    expect((await artworks.updateArtwork(created.slug, n('artist'), 'artist', { title: 'Stone' }))).toMatchObject({ title: 'Stone', medium: 'sculpture', year_created: 1950 });

    await expect(artworks.updateArtwork(created.slug, n('artist'), 'artist', { edition_total: 2 })).rejects.toThrow('edition_number'); // it is number 3

    for (const wrong of [{ title: '' }, { title: undefined }, { medium: 'marble' }, { year_created: 1850 }, { edition_number: 11 }, { slug: `${P}-sea` }, { slug: '12' }, { slug: 'a/b' }])
      await expect(artworks.createArtwork(n('artist'), { ...form, ...wrong })).rejects.toThrow(UnprocessableEntityException);

    const mine = await profile.getMyArtworks(n('artist'), 1, 50);
    expect(mine.data.find((work) => work.id === created.id)).toMatchObject({ title: 'Stone', year_created: 1950, status: 'draft' });
    await db.artworks.deleteMany({ where: { title: { in: ['Stone', 'Камък'] }, user_id: id.artist } });
  });

  it('an uploaded picture is shown on the page of the artwork', async () => {
    const work = await artworks.createArtwork(n('artist'), { title: 'Снимка' });
    const files = new Map<string, Buffer>([[`quarantine/${work.id}/0b0e7a52-6f0d-4a43-9d6e-0f3b7a6c1d11`, await sharp({ create: { width: 30, height: 20, channels: 3, background: 'red' } }).png().toBuffer()]]);
    const s3 = { read: async (key: string) => files.get(key) ?? null, write: async (key: string, bytes: Buffer) => { files.set(key, bytes); }, remove: async (key: string) => { files.delete(key); } };
    const images = new ArtworkImageService(db, s3 as any, artworks);
    const { image_derivatives: copies } = await images.confirm(work.slug, { id: n('artist'), role: 'artist' }, { key: [...files.keys()][0] });
    expect(await artworks.showArtwork(work.slug, { id: n('artist'), role: 'artist' })).toMatchObject({ primary_image_status: 'confirmed', image_derivatives: copies });
    expect(files.has(copies!.large)).toBe(true);
    expect(await images.makeCopies(work.slug, { id: n('artist'), role: 'artist' })).toEqual({ image_derivatives: copies });
    await db.artworks.delete({ where: { id: work.id } });
  });

  it('the page of an artist has the profile, the works and the last sales', async () => {
    const page = await new ArtistService(db).showArtist(`${P}-artist`);
    expect(page).toMatchObject({
      profile: { display_name: 'Artist', slug: `${P}-artist` },
      artworks: { data: [{ slug: `${P}-sea`, artist: { name: 'Name of artist' } }], meta: { total: 1 } },
      recent_sales: [],
    });
    expect(page.profile).not.toHaveProperty('review_note');
  });

  it('the auction room shows each lot, and its next bid is one that is accepted', async () => {
    const bids = new BidConcurrencyService(db, { emitBidPlaced() {}, emitOutbid() {}, emitBidOutbid() {} } as any);
    const room = async () => (await auctions.showAuction(String(id.auction))).items[0];
    expect(await room()).toMatchObject({
      id: id.item, artwork_id: id.sea, lot_number: 1, status: 'open', currency: 'EUR', starting_bid_cents: 5000n, current_bid_cents: null, bid_count: 0, next_bid_cents: 5000n,
      artwork: { title: 'The sea at dawn', image_derivatives: COPIES },
    });
    await db.bid.create({ data: { auction_item_id: id.item, user_id: id.buyer, amount_cents: 5000n, status: 'outbid' } });
    await db.bid.create({ data: { auction_item_id: id.item, user_id: id.rival, amount_cents: 6000n, status: 'accepted', stripe_payment_intent_id: `${P}-pi` } });
    const lot = await room();
    expect(lot).toMatchObject({ current_bid_cents: 6000n, bid_count: 2, next_bid_cents: 6300n });
    const check = (amountCents: bigint) => bids.assertAcceptable({ auctionItemId: n('item'), bidderId: n('buyer'), amountCents });
    await expect(check(lot.next_bid_cents - 1n)).rejects.toThrow('below the minimum');
    await expect(check(lot.next_bid_cents)).resolves.toBeUndefined();

    const text = JSON.stringify([await auctions.showAuction(`${P}-live`), await auctions.getAuctionItem(`${P}-live`, n('item'))], (_, v) => (typeof v === 'bigint' ? Number(v) : v));
    for (const secret of ['777777', 'reserve', `${P}-pi`, 'winner', 'user_id']) expect(text).not.toContain(secret);

    // A work that was taken off the website leaves the result of the auction, and nothing else.
    const { art_lots: { artwork_id } } = await db.auctionItem.findUniqueOrThrow({ where: { id: id.item }, select: { art_lots: { select: { artwork_id: true } } } });
    await db.artworks.update({ where: { id: artwork_id }, data: { status: 'archived' } });
    try { expect(await room()).toMatchObject({ current_bid_cents: 6000n, artwork: { title: expect.stringContaining('not on the website'), slug: null, image_derivatives: null } }); }
    finally { await db.artworks.update({ where: { id: artwork_id }, data: { status: 'listed' } }); }
  });

  it('without a starting price the first bid is one cent, because zero is refused', async () => {
    expect(nextBidCents(null, { startingBidCents: 0n, itemIncrementCents: null, rulesetIncrementCents: null })).toBe(1n);
    expect(nextBidCents(null, { startingBidCents: null, itemIncrementCents: 500n, rulesetIncrementCents: null })).toBe(1n);
  });

  it('only announced and running auctions are listed, and a draft is hidden', async () => {
    const slugs = async (query: object) => (await auctions.listAuctions({ perPage: 100, ...query })).data.map((a) => a.slug).filter((slug) => slug.startsWith(P));
    expect(await slugs({})).toEqual([`${P}-live`]);
    expect(await slugs({ status: 'closed' })).toEqual([`${P}-closed`]);
    const venue = { id: id.venue, name: 'Hall', slug: `${P}-hall`, address: null, city: 'Vidin' };
    const listed = async (query: object) => (await auctions.listAuctions({ perPage: 100, ...query })).data.find((a) => a.slug.startsWith(P));
    expect([(await listed({}))!.venue, (await auctions.showAuction(`${P}-live`)).venue]).toEqual([venue, venue]);
    expect([(await listed({ status: 'closed' }))!.venue, (await auctions.showAuction(`${P}-closed`)).venue]).toEqual([null, null]);
    await expect(slugs({ status: 'draft' })).rejects.toThrow(UnprocessableEntityException);
    await expect(auctions.showAuction(`${P}-draft`)).rejects.toThrow(NotFoundException);
  });

  it('a venue has its town, its place on the map and only the works that are on view', async () => {
    const venues = new VenueService(db);
    const shown = { name: 'Hall', city: 'Vidin', lat: 43.99616, lng: 22.86793, website_url: 'https://hall.example', status: 'active' };
    expect((await venues.listVenues({ per_page: 100 })).data.find((v) => v.id === id.venue)).toMatchObject(shown);
    const page = await venues.showVenue(`${P}-hall`);
    expect(page).toMatchObject(shown);
    expect(page.exhibitions).toEqual([{ id: expect.anything(), title: 'now', slug: `${P}-now`, description: null, starts_at: expect.any(Date), ends_at: expect.any(Date) }]);
    expect(page.artworks).toEqual([{
      id: expect.anything(), location_label: null, iiif_manifest_url: expect.stringMatching(new RegExp(`/api/v1/artworks/${P}-sea/iiif/manifest$`)),
      artwork: { id: id.sea, title: 'The sea at dawn', slug: `${P}-sea`, medium: 'painting', artist: { id: id.artist, name: 'Name of artist' } },
    }]);
  });

  it('the signed-in pages find the name of the user, the consignments and the offers', async () => {
    expect(await profile.getUser(n('buyer'))).toMatchObject({ id: id.buyer, name: 'Name of buyer', role: 'buyer' });
    expect((await new ConsignmentService(db).listConsignments(n('artist'), 'artist')).data).toEqual([expect.objectContaining({
      artwork_id: id.sea, commission_bps: 1500, status: 'draft', notes: 'Fragile', artwork: expect.objectContaining({ slug: `${P}-sea`, medium: 'painting' }), gallery: expect.objectContaining({ name: 'Gallery' }), owner: { id: id.artist, name: 'Name of artist' },
      starts_at: null, ends_at: null, lot_status: null, own: true, can_review: false, can_start: false, can_sell: false, can_end: true,
    })]);
    await db.sell_now_offers.create({ data: { art_lot_id: id.lot, buyer_id: id.buyer, offered_price_cents: 100n, status: 'submitted', created_at: new Date() } });
    const lots = new ArtLotService(db);
    expect((await lots.listSellNowOffers(String(id.lot), n('buyer'), 'buyer')).data).toEqual([expect.objectContaining({ status: 'submitted' })]);
    expect((await lots.listSellNowOffers(String(id.lot), n('rival'), 'buyer')).data).toEqual([]);
  });

  it('the winner sees the lot, the price and where it is, and nobody else does', async () => {
    const bid = await db.bid.create({ data: { auction_item_id: id.item, user_id: id.buyer, amount_cents: 9900n, status: 'won', payment_status: 'authorization_expired' } });
    await db.auctionItem.update({ where: { id: id.item }, data: { status: 'sold', winner_user_id: id.buyer, winning_bid_id: bid.id, fulfillment_status: 'awaiting_payment' } });
    expect((await profile.getWonItems(n('buyer'))).data).toEqual([expect.objectContaining({
      id: id.item, lot_number: 1, fulfillment_status: 'awaiting_payment', payment_status: 'authorization_expired', amount_cents: 9900n, currency: 'EUR',
      auction: { id: id.auction, title: 'Winter', slug: `${P}-live` }, delivery: null,
      artwork: { id: id.sea, title: 'The sea at dawn', slug: `${P}-sea`, image_derivatives: expect.objectContaining({ thumb: expect.any(String) }) },
    })]);
    expect((await profile.getWonItems(n('rival'))).data).toEqual([]);

    await db.auction_fulfillments.create({ data: {
      auction_item_id: id.item, winner_user_id: id.buyer, shipping_name: 'B', shipping_line1: 'Main St 1', shipping_city: 'Sofia', shipping_postal_code: '1000', shipping_country: 'BG', notes: 'internal',
    } });
    const [{ delivery }] = (await profile.getWonItems(n('buyer'))).data;
    expect(delivery).toMatchObject({ shipping_city: 'Sofia', carrier: null, shipped_at: null });
    expect(delivery).not.toHaveProperty('notes');
  });
});
