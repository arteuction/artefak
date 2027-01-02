/**
 * Galleries, venues, exhibitions, labels and routes for the admin pages, on a real MariaDB.
 *
 * Requires DATABASE_URL pointing to a migrated database named exactly arteuction_test.
 */
import { NotFoundException } from '@nestjs/common';
import { ArtmetroService } from '../artmetro/artmetro.service';
import { PrismaService } from '../prisma.service';
import { PlacesPanelService } from './places-panel.service';

const describeWithDb = process.env.DATABASE_URL ? describe : describe.skip;
const P = 'placespaneldb'; // prefix of every row this suite creates
const NO_ID = 999_999_999;

describeWithDb('Places for the admin pages on MariaDB', () => {
  let db: PrismaService; let panel: PlacesPanelService;
  const id = {} as Record<'owner' | 'region' | 'municipality' | 'town' | 'hall' | 'gallery' | 'show' | 'sea' | 'gone' | 'old' | 'route', bigint>;
  const n = (key: keyof typeof id) => Number(id[key]);
  const refused = (work: Promise<unknown>, field: RegExp) => expect(work).rejects.toThrow(expect.objectContaining({ status: 422, message: expect.stringMatching(field) }));

  async function cleanup() {
    const shows = `(SELECT id FROM exhibitions WHERE slug LIKE '${P}-%')`;
    for (const sql of [
      `DELETE FROM artmetro_artifact_scans WHERE artifact_id IN (SELECT id FROM artmetro_artifacts WHERE exhibition_id IN ${shows})`,
      `DELETE FROM artmetro_artifacts WHERE exhibition_id IN ${shows}`, `DELETE FROM exhibitions WHERE slug LIKE '${P}-%'`,
      `DELETE FROM artmetro_routes WHERE slug LIKE '${P}-%'`, `DELETE FROM galleries WHERE slug LIKE '${P}-%'`, `DELETE FROM venues WHERE slug LIKE '${P}-%'`,
      `DELETE FROM geo_regions WHERE slug LIKE '${P}-%'`, `DELETE FROM artworks WHERE slug LIKE '${P}-%'`, `DELETE FROM users WHERE email LIKE '${P}-%'`,
    ]) await db.$executeRawUnsafe(sql);
  }

  beforeAll(async () => {
    db = new PrismaService();
    await db.$connect();
    const [{ name }] = await db.$queryRaw<[{ name: string }]>`SELECT DATABASE() AS name`;
    if (name !== 'arteuction_test') throw new Error(`Refusing to write to database "${name}"`);
    await cleanup();
    panel = new PlacesPanelService(db);
    id.owner = (await db.user.create({ data: { name: 'Owner', email: `${P}-owner@test.invalid`, password: 'x', role: 'artist' } as any })).id;
    id.region = (await db.geo_regions.create({ data: { name: 'Region', slug: `${P}-region`, code: 'zzpp' } })).id;
    id.municipality = (await db.geo_municipalities.create({ data: { name: 'Вършец', slug: `${P}-m`, code: 'zzpp1', geo_region_id: id.region } })).id;
    id.town = (await db.geo_localities.create({ data: { name: `${P} town`, slug: `${P}-town`, ekatte: 'zzpp2', geo_municipality_id: id.municipality } })).id;
    id.hall = (await db.venues.create({ data: { name: `${P} hall`, slug: `${P}-hall`, geo_locality_id: id.town, is_active: false, latitude: '43.5' } })).id;
    id.gallery = (await db.galleries.create({ data: { name: `${P} gallery`, slug: `${P}-gallery`, venue_id: id.hall, status: 'inactive', stripe_account_id: 'acct_hidden' } })).id;
    await db.gallery_staff.createMany({ data: [{ gallery_id: id.gallery, user_id: id.owner, role: 'owner', status: 'active' }, { gallery_id: id.gallery, user_id: id.owner, role: 'sales', status: 'revoked' }] });
    id.show = (await db.exhibitions.create({ data: { title: `${P} show`, slug: `${P}-show`, venue_id: id.hall, starts_at: new Date('2027-01-01'), ends_at: new Date('2027-02-01') } })).id;
    const work = async (slug: string, data: object = {}) => (await db.artworks.create({ data: { user_id: id.owner, title: slug, slug: `${P}-${slug}`, status: 'listed', ...data } as any })).id;
    id.sea = await work('sea'); id.gone = await work('gone', { deleted_at: new Date() }); id.old = await work('old', { status: 'archived' });
    id.route = (await db.artmetro_routes.create({ data: { title: `${P} route`, slug: `${P}-route`, walking_distance_km: '2.50' } })).id;
    await db.artmetro_route_stops.create({ data: { route_id: id.route, venue_id: id.hall, sort_order: 1, notes: 'Start' } });
  }, 60_000);
  afterAll(async () => { await cleanup(); await db.$disconnect(); }, 60_000);

  it('shows also what the public does not see, and never the payment account', async () => {
    expect((await panel.galleries({ q: P })).data).toMatchObject([{ id: id.gallery, status: 'inactive', venue: { id: id.hall }, staff: 1 }]);
    const { data: gallery } = await panel.gallery(n('gallery'));
    expect(gallery).toMatchObject({ venue: { id: id.hall }, staff: [{ user_id: id.owner, role: 'owner', name: 'Owner', email: `${P}-owner@test.invalid` }] });
    expect(gallery.staff).toHaveLength(1);
    expect(gallery).not.toHaveProperty('stripe_account_id');
    expect((await panel.venues({ q: P })).data).toMatchObject([{ id: id.hall, is_active: false, latitude: 43.5, longitude: null, locality: { id: id.town } }]);
    expect((await panel.localities({ q: P })).data).toEqual([{ id: id.town, name: `${P} town (Вършец)` }]);
    expect((await panel.localities({ q: 'town' })).data.map((row) => row.id)).not.toContain(id.town);
    expect((await panel.routes({ q: P })).data).toMatchObject([{ id: id.route, is_published: false, walking_distance_km: 2.5, stops: [{ sort_order: 1, notes: 'Start', venue: { id: id.hall } }] }]);
    expect((await panel.venue(n('hall'))).data).toMatchObject({ latitude: 43.5, locality: { id: id.town } });
    expect((await panel.route(n('route'))).data.stops).toHaveLength(1);
    for (const missing of ['gallery', 'exhibition', 'venue', 'route'] as const) await expect(panel[missing](NO_ID)).rejects.toThrow(NotFoundException);
  });

  it('a label gets a code that opens its work, until it is hidden or removed', async () => {
    const { data: made } = await panel.addLabel(n('show'), { artwork_id: n('sea') });
    const read = async () => (await panel.exhibition(n('show'))).data.labels;
    const [label] = await read();
    expect(label).toMatchObject({ id: made.id, title: 'sea', is_active: true, artwork: { id: id.sea, slug: `${P}-sea`, status: 'listed', artist: { name: 'Owner' } }, address: expect.stringMatching(/\/metro\/scan\?token=[0-9a-f]{48}$/) });
    expect((await panel.exhibitions({ q: P })).data).toMatchObject([{ id: id.show, labels: 1, venue: { id: id.hall } }]);
    const site = new ArtmetroService(db); const token = label.address.split('token=')[1];
    expect(await site.artifact(token)).toMatchObject({ artwork: { slug: `${P}-sea` } });
    expect((await panel.labelCode(Number(made.id))).svg).toMatch(/^<svg/);

    await panel.updateLabel(Number(made.id), { title: 'The sea', description: 'Oil', is_active: false });
    await expect(site.artifact(token)).rejects.toThrow(NotFoundException);
    await panel.updateLabel(Number(made.id), { is_active: true });
    expect(await read()).toMatchObject([{ title: 'The sea', description: 'Oil', address: label.address }]);

    await panel.removeLabel(Number(made.id));
    expect(await read()).toEqual([]);
    await expect(site.artifact(token)).rejects.toThrow(NotFoundException);
    for (const again of [() => panel.removeLabel(Number(made.id)), () => panel.updateLabel(Number(made.id), {}), () => panel.labelCode(Number(made.id))]) await expect(again()).rejects.toThrow(NotFoundException);
  });

  it('two clicks make one label, and nonsense is refused', async () => {
    const both = await Promise.allSettled([1, 2].map(() => panel.addLabel(n('show'), { artwork_id: n('sea') })));
    expect(both.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
    for (const artwork_id of [undefined, 'x', NO_ID, n('gone'), n('old')]) await refused(panel.addLabel(n('show'), { artwork_id }), /^artwork_id/);
    await expect(panel.addLabel(NO_ID, { artwork_id: n('sea') })).rejects.toThrow(NotFoundException);
    const [label] = (await panel.exhibition(n('show'))).data.labels;
    for (const [change, field] of [[{ title: '' }, /^title/], [{ sort_order: -1 }, /^sort_order/], [{ is_active: 1 }, /^is_active/]] as const) await refused(panel.updateLabel(Number(label.id), change), field);
  });
});
