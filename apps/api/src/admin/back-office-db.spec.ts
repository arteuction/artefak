/**
 * The admin area on a real MariaDB: roles, audit log, rulesets, split profiles, reconciliation,
 * evidence, API keys, ArtMetro routes and the operations reports.
 *
 * Requires DATABASE_URL pointing to a migrated database named exactly arteuction_test.
 */
import { ForbiddenException, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { createHash } from 'crypto';
import { PrismaService } from '../prisma.service';
import { AdminService } from './admin.service';
import { ApiClientsService } from './api-clients.service';
import { ArtmetroAdminService } from './artmetro-admin.service';
import { BackOfficeService } from './back-office.service';
import { OpsService } from './ops.service';

const describeWithDb = process.env.DATABASE_URL ? describe : describe.skip;
const P = 'office'; // prefix of every row this suite creates
const YEAR = 1987; // no other suite writes here

describeWithDb('Admin area on MariaDB', () => {
  let db: PrismaService; let office: BackOfficeService; let clients: ApiClientsService; let artmetro: ArtmetroAdminService;
  let users: AdminService; let ops: OpsService;
  let admin: { id: number; role: string }; let buyer: number;

  beforeAll(async () => {
    db = new PrismaService();
    await db.$connect();
    const [{ name }] = await db.$queryRaw<[{ name: string }]>`SELECT DATABASE() AS name`;
    if (name !== 'arteuction_test') throw new Error(`Refusing to write to database "${name}"`);
    await cleanup();
    office = new BackOfficeService(db); clients = new ApiClientsService(db); artmetro = new ArtmetroAdminService(db);
    users = new AdminService(db); ops = new OpsService(db);
    const user = async (key: string, role: string) =>
      Number((await db.user.create({ data: { name: key, email: `${P}-${key}@test.invalid`, password: 'x', role } as any })).id);
    admin = { id: await user('admin', 'admin'), role: 'admin' };
    buyer = await user('buyer', 'buyer');
  }, 60_000);
  afterAll(async () => { await cleanup(); await db.$disconnect(); }, 60_000);

  const withoutForeignKeys = <T>(work: (tx: any) => Promise<T>) => db.$transaction(async (tx) => {
    await tx.$executeRawUnsafe('SET FOREIGN_KEY_CHECKS = 0');
    try { return await work(tx); } finally { await tx.$executeRawUnsafe('SET FOREIGN_KEY_CHECKS = 1'); }
  });

  async function cleanup() {
    const ids = `(SELECT id FROM users WHERE email LIKE '${P}-%')`;
    await db.$transaction(async (tx) => {
      await tx.$executeRawUnsafe('SET FOREIGN_KEY_CHECKS = 0');
      for (const sql of [
        `DELETE FROM admin_audit_log WHERE actor_id IN ${ids}`,
        `DELETE m FROM reconciliation_mismatches m JOIN reconciliation_runs r ON r.id = m.reconciliation_run_id WHERE r.run_by IN ${ids}`,
        `DELETE FROM reconciliation_runs WHERE run_by IN ${ids}`,
        `DELETE FROM settlements WHERE stripe_payment_intent_id LIKE 'pi_${P}%'`,
        `DELETE FROM evidence WHERE issuer = '${P}'`,
        `DELETE FROM api_clients WHERE name LIKE '${P}%'`,
        `DELETE FROM institutions WHERE slug LIKE '${P}-%'`,
        `DELETE FROM split_profiles WHERE profile_key LIKE '${P}-%'`,
        `DELETE FROM auctions WHERE slug LIKE '${P}-%'`,
        `DELETE FROM auction_rulesets WHERE name LIKE '${P}-%'`,
        `DELETE s FROM artmetro_route_stops s JOIN artmetro_routes r ON r.id = s.route_id WHERE r.slug LIKE '${P}-%'`,
        `DELETE FROM artmetro_routes WHERE slug LIKE '${P}-%'`,
        `DELETE FROM venues WHERE slug LIKE '${P}-%'`,
        `DELETE FROM donations WHERE donor_id IN ${ids}`,
        `DELETE FROM impact_projects WHERE slug LIKE '${P}-%'`,
        `DELETE FROM donor_fiscal_years WHERE donor_id IN ${ids}`,
        `DELETE FROM users WHERE email LIKE '${P}-%'`,
      ]) await tx.$executeRawUnsafe(sql);
      await tx.$executeRawUnsafe('SET FOREIGN_KEY_CHECKS = 1');
    }, { timeout: 30_000 });
  }

  it('only an admin changes a role, never their own, and it is logged', async () => {
    await expect(users.updateUser(buyer, { role: 'admin' }, { id: buyer, role: 'operator' })).rejects.toThrow(ForbiddenException);
    await expect(users.updateUser(admin.id, { role: 'buyer' }, admin)).rejects.toThrow(UnprocessableEntityException);
    await expect(users.updateUser(buyer, { role: 'king' }, admin)).rejects.toThrow(UnprocessableEntityException);
    await expect(users.updateUser(999_999_999, { role: 'artist' }, admin)).rejects.toThrow(NotFoundException);
    const ended: number[] = [];
    const live = new AdminService(db, { disconnectUser: async (id: number) => { ended.push(id); } } as any);
    expect((await live.updateUser(buyer, { role: 'artist' }, admin)).role).toBe('artist');
    await live.updateUser(buyer, { role: 'artist' }, admin); // nothing changes
    expect(ended).toEqual([buyer]);
    const log = await office.auditLog({ subject_id: String(buyer), action: 'user.role_changed' });
    expect(log.data).toMatchObject([{ actor_id: BigInt(admin.id), payload: { from: 'buyer', to: 'artist' }, users: { name: 'admin' } }]);
    expect((await office.auditEntry(Number(log.data[0].id))).data.subject_type).toBe('App\\Models\\User');
  });

  it('a ruleset is frozen once its auction is live', async () => {
    for (const bad of [{}, { name: 'x', tie_policy: 'reject_tie' }, { name: 'x', default_bid_increment_cents: 99 }, { name: 'x', reserve_enabled: 'yes' }])
      await expect(office.createRuleset(bad)).rejects.toThrow(UnprocessableEntityException);
    const { data } = await office.createRuleset({ name: `${P}-rules`, default_bid_increment_cents: 500 });
    expect(data).toMatchObject({ default_bid_increment_cents: 500n, tie_policy: 'first_wins' });
    expect((await office.updateRuleset(Number(data.id), { extension_seconds: 60 })).data.extension_seconds).toBe(60);
    await db.auction.create({ data: { title: 'A', slug: `${P}-a`, status: 'live', ruleset_id: data.id, starts_at: new Date(), ends_at: new Date() } });
    await expect(office.updateRuleset(Number(data.id), { extension_seconds: 0 })).rejects.toThrow(UnprocessableEntityException);
  });

  it('split profile shares add up to 100%, and versions count up', async () => {
    const dto = { profile_key: `${P}-split`, artist_bps: 7000, fund_bps: 2000, ops_bps: 1000, effective_from: '2027-01-01' };
    await expect(office.createSplitProfile(admin.id, { ...dto, ops_bps: 999 })).rejects.toThrow('got 9999');
    await expect(office.createSplitProfile(admin.id, { ...dto, effective_from: '2027-02-30' })).rejects.toThrow(UnprocessableEntityException);
    await office.createSplitProfile(admin.id, dto);
    const { data } = await office.createSplitProfile(admin.id, dto);
    expect(data.version).toBe(2);
    expect((await office.deprecateSplitProfile(admin.id, Number(data.id))).data.status).toBe('deprecated');
    expect((await office.splitProfiles({ profile_key: dto.profile_key, status: 'active' })).data).toMatchObject([{ version: 1 }]);
  });

  it('reconciliation compares whole days with exact cents', async () => {
    const at = (iso: string, cents: bigint, n: number) => db.settlements.create({ data: {
      stripe_payment_intent_id: `pi_${P}_${n}`, stripe_event_id: `evt_${P}_${n}`, profile_key: 'social_pilot_45_45_10',
      profile_version: 1, artist_bps: 4500, fund_bps: 4500, ops_bps: 1000, artist_cents: 0, fund_cents: 0, ops_cents: 0,
      gross_cents: Number(cents), currency: 'EUR', created_at: new Date(iso) } });
    await at(`${YEAR}-03-01T00:00:00Z`, 100n, 1);
    await at(`${YEAR}-03-02T23:59:59Z`, 233n, 2);
    await at(`${YEAR}-03-03T00:00:00Z`, 999n, 3);
    const dto = { period_start: `${YEAR}-03-01`, period_end: `${YEAR}-03-02`, stripe_received_cents: 333, stripe_transferred_cents: 0 };
    expect((await office.reconcile(admin.id, dto)).data).toMatchObject({ internal_gross_cents: 333n, internal_settlement_count: 2, delta_received_cents: 0n, status: 'matched' });
    const { data } = await office.reconcile(admin.id, { ...dto, stripe_received_cents: 334 });
    expect(data).toMatchObject({ delta_received_cents: -1n, status: 'mismatched' });
    await expect(office.reconcile(admin.id, { ...dto, period_end: `${YEAR}-02-01` })).rejects.toThrow(UnprocessableEntityException);

    const { id } = await db.reconciliation_mismatches.create({ data: { reconciliation_run_id: data.id, check_type: 'payment', delta_cents: -1n } });
    await office.updateMismatch(Number(id), { resolution_status: 'investigating' });
    expect((await office.updateMismatch(Number(id), { resolution_status: 'resolved', resolution_notes: 'ok' })).data.resolved_at).not.toBeNull();
    await expect(office.updateMismatch(Number(id), { resolution_status: 'investigating' })).rejects.toThrow("from 'resolved'");
    expect((await office.mismatches({ reconciliation_run_id: String(data.id) })).meta.total).toBe(1);
  });

  it('the statement of a settlement names its recipients and refunds', async () => {
    const money = { amount_cents: 4500, currency: 'EUR' };
    const settlement = await db.settlements.create({ data: {
      stripe_payment_intent_id: `pi_${P}_statement`, stripe_event_id: 'e', profile_key: 'k', profile_version: 1, artist_bps: 4500, fund_bps: 4500, ops_bps: 1000,
      gross_cents: 10000, artist_cents: 4500, fund_cents: 4500, ops_cents: 1000, status: 'partially_refunded',
      settlement_lines: { create: [{ ...money, recipient_type: 'artist', user_id: BigInt(buyer) }, { ...money, recipient_type: 'fund', entity_name: 'Фонд' }] },
      refunds: { create: [{ stripe_refund_id: `re_${P}`, amount_cents: 100 }] },
    } });
    try {
      const { name, pdf } = await users.settlementStatement(Number(settlement.id));
      expect(name).toBe(`settlement-pi_${P}_statement.pdf`);
      expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
      await expect(users.settlementStatement(999_999_999)).rejects.toMatchObject({ status: 404 });
    } finally {
      await db.refunds.deleteMany({ where: { settlement_id: settlement.id } });
      await db.settlement_lines.deleteMany({ where: { settlement_id: settlement.id } });
    }
  });

  it('evidence is judged once', async () => {
    const { id } = await db.evidence.create({ data: { subject_type: 'x', subject_id: 1n, type: 'photo', issuer: P } });
    expect(await office.verifyEvidence(admin.id, Number(id), { status: 'rejected', notes: 'blurred' }))
      .toMatchObject({ verification_status: 'rejected', verified_by: BigInt(admin.id), notes: 'blurred' });
    await expect(office.verifyEvidence(admin.id, Number(id), { status: 'verified' })).rejects.toThrow('already rejected');
  });

  it('an API key is shown once and stored only as a hash', async () => {
    const { data, key } = await clients.create(admin.id, { name: `${P} key`, scopes: ['lots:read'] });
    expect(data).toMatchObject({ scopes: ['lots:read'], key_prefix: key.slice(0, 12), is_active: true });
    expect(data).not.toHaveProperty('key_hash');
    const row = await db.api_clients.findUniqueOrThrow({ where: { id: data.id } });
    expect(row.key_hash).toBe(createHash('sha256').update(key).digest('hex'));
    const listed = await clients.list({ per_page: 100 });
    expect(JSON.stringify(listed, (_k, v) => (typeof v === 'bigint' ? Number(v) : v))).not.toContain(row.key_hash);
    await clients.revoke(admin.id, Number(data.id));
    await expect(clients.revoke(admin.id, Number(data.id))).rejects.toThrow(NotFoundException);
    expect((await office.auditLog({ subject_id: String(data.id), subject_type: 'App\\Models\\ApiClient' })).data).toHaveLength(2);
  });

  it('a partner gets an institution and a key, or neither', async () => {
    const dto = { name: `${P} Музей`, type: 'museum', country_code: 'bg' };
    const result = await clients.onboardPartner(admin.id, dto);
    expect(result).toMatchObject({ institution: { type: 'museum', country_code: 'BG' }, api_client: { rate_limit_per_minute: 60, scopes: ['artworks:read', 'lots:read', 'provenance:read'] } });
    expect(result.api_key).toMatch(/^artk_[0-9a-f]{40}$/);
    await expect(clients.onboardPartner(admin.id, dto)).rejects.toThrow('already exists');
    expect(await db.api_clients.count({ where: { name: { startsWith: `${P} Музей` } } })).toBe(1);
  });

  it('ArtMetro routes start unpublished, and a venue stops once', async () => {
    const route = await artmetro.createRoute({ title: `${P} walk`, walking_distance_km: 2.5 });
    expect(route).toMatchObject({ is_published: false, difficulty: 'easy' });
    const id = Number(route.id);
    expect((await artmetro.togglePublish(id)).is_published).toBe(true);
    expect((await artmetro.togglePublish(id, { is_published: true })).is_published).toBe(true);
    const venue = await withoutForeignKeys((tx) => tx.venues.create({ data: { name: 'V', slug: `${P}-venue`, geo_locality_id: 0n } })) as { id: bigint };
    const stop = await artmetro.addStop(id, { venue_id: Number(venue.id), sort_order: 1 });
    await expect(artmetro.addStop(id, { venue_id: Number(venue.id), sort_order: 2 })).rejects.toThrow('already on this route');
    await expect(artmetro.removeStop(id + 1, Number(stop.id))).rejects.toThrow(NotFoundException);
    await artmetro.removeStop(id, Number(stop.id));
    await expect(artmetro.updateRoute(id, { difficulty: 'deadly' })).rejects.toThrow(UnprocessableEntityException);
  });

  it('the tax report adds up a year of donors', async () => {
    for (const [basis, cents] of [['individual', 1001n], ['corporate', 2002n]] as const)
      await db.donor_fiscal_years.create({ data: {
        donor_id: BigInt(buyer), fiscal_year: YEAR, eligibility_basis: basis, aggregate_donated_cents: cents, aggregate_max_deductible_cents: 10n, donation_count: 1 } });
    await withoutForeignKeys(async (tx) => {
      const project = await tx.impact_projects.create({ data: { title: 'Well', slug: `${P}-well` } });
      for (const [n, type, status, cents, year] of [
        [1, 'donation', 'confirmed', 1001n, YEAR], [2, 'donation', 'confirmed', 2002n, YEAR], [3, 'donation', 'pending', 5n, YEAR],
        [4, 'reversal', 'confirmed', 7n, YEAR], [5, 'donation', 'confirmed', 9n, YEAR + 1],
      ]) await tx.donations.create({ data: {
        donation_recipient_id: 0n, impact_project_id: project.id, donor_id: BigInt(buyer), donated_cents: cents, eligibility_basis: 'x',
        deduction_bps: 1000, max_deductible_cents: 0n, type, status, idempotency_key: `${P}-${n}`, created_at: new Date(`${year}-06-01`),
      } });
    });
    expect(await ops.zkpoReport(String(YEAR))).toMatchObject({
      fiscal_year: YEAR, total_donated_cents: 3003n, total_deductible_cents: 20n, total_donations: 2, total_donors: 1, documentation_status: { incomplete: 2 },
      per_project: [{ slug: `${P}-well`, total_donated_cents: 3003n, donation_count: 2n }],
    });
    expect((await ops.fiscalYear(String(YEAR), {})).meta.total).toBe(2);
    expect(() => ops.fiscalYear('87', {})).toThrow(UnprocessableEntityException);
    expect(Array.isArray((await ops.consumerLag()).data)).toBe(true);
    expect((await ops.activeConsignments({})).meta.current_page).toBe(1);
    expect(await office.connectedPayouts({})).toHaveProperty('summary');
    expect((await office.domainEvents({ status: 'failed' })).data).toEqual(expect.any(Array));
  });
});
