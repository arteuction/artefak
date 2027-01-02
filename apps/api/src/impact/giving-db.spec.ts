/**
 * Donations and their recipients, impact projects and events, and what an artist says about a work
 * (goals of the United Nations, rights, revisions), on a real MariaDB.
 *
 * Requires DATABASE_URL pointing to a migrated database named exactly arteuction_test.
 */
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { ArtworkService } from '../artwork/artwork.service';
import { DonationService } from '../donation/donation.service';
import { DonationRecipientService } from '../donation-recipient/donation-recipient.service';
import { PrismaService } from '../prisma.service';
import { ImpactEventService } from './impact-event.service';
import { ImpactProjectService } from './impact-project.service';

const describeWithDb = process.env.DATABASE_URL ? describe : describe.skip;
const P = 'givingdb'; // prefix of every row this suite creates
const NO_ID = 999_999_999;
const YEAR = new Date().getUTCFullYear();
const ADMIN = { role: 'admin' };

describeWithDb('Donations and impact on MariaDB', () => {
  let db: PrismaService; let donations: DonationService; let recipients: DonationRecipientService; let projects: ImpactProjectService; let events: ImpactEventService; let artworks: ArtworkService;
  const id = {} as Record<'artist' | 'donor' | 'other' | 'admin' | 'operator' | 'sea', bigint>;
  const n = (key: keyof typeof id) => Number(id[key]);
  const refused = (work: Promise<unknown>, field: string | RegExp) => expect(work).rejects.toThrow(expect.objectContaining({ status: 422, message: expect.stringMatching(field) }));
  const recipient = (key: string, fields: object = {}) =>
    recipients.createRecipient({ name: `${P} ${key}`, eik: `${P}-${key}`, legal_type: 'ngo', eligibility_basis: 'ZKPO_ART31_1', deduction_bps: 1000, ...fields });

  async function cleanup() {
    const users = `(SELECT id FROM users WHERE email LIKE '${P}-%')`;
    const works = `(SELECT id FROM artworks WHERE slug LIKE '${P}-%')`;
    const claims = `(SELECT id FROM artwork_sdg_claims WHERE artwork_id IN ${works})`;
    const wells = `(SELECT id FROM impact_projects WHERE slug LIKE '${P}-%')`;
    await db.$transaction(async (tx) => {
      await tx.$executeRawUnsafe('SET FOREIGN_KEY_CHECKS = 0');
      try {
        for (const sql of [
          `DELETE FROM domain_events WHERE idempotency_key LIKE 'impact.recorded:${P}-%' OR (aggregate_type = 'Donation' AND aggregate_id IN (SELECT id FROM donations WHERE donor_id IN ${users}))`,
          `DELETE FROM impact_evidence WHERE uploaded_by IN ${users}`, `DELETE FROM impact_events WHERE artwork_sdg_claim_id IN ${claims}`,
          `DELETE FROM donations WHERE donor_id IN ${users}`, `DELETE FROM donor_fiscal_years WHERE donor_id IN ${users}`, `DELETE FROM donation_recipients WHERE eik LIKE '${P}-%'`,
          `DELETE FROM evidence WHERE impact_project_id IN ${wells}`, `DELETE FROM impact_project_partners WHERE impact_project_id IN ${wells}`, `DELETE FROM impact_projects WHERE slug LIKE '${P}-%'`,
          `DELETE FROM admin_audit_log WHERE actor_id IN ${users}`, `DELETE FROM activity_log WHERE subject_type = 'App\\\\Models\\\\Artwork' AND subject_id IN ${works}`,
          `DELETE FROM artwork_sdg_claims WHERE artwork_id IN ${works}`, `DELETE FROM artwork_revisions WHERE artwork_id IN ${works}`, `DELETE FROM artwork_evidence WHERE artwork_id IN ${works}`,
          `DELETE FROM artworks WHERE slug LIKE '${P}-%'`, `DELETE FROM users WHERE email LIKE '${P}-%'`,
        ]) await tx.$executeRawUnsafe(sql);
      } finally { await tx.$executeRawUnsafe('SET FOREIGN_KEY_CHECKS = 1'); }
    }, { timeout: 30_000 });
  }

  beforeAll(async () => {
    db = new PrismaService();
    await db.$connect();
    const [{ name }] = await db.$queryRaw<[{ name: string }]>`SELECT DATABASE() AS name`;
    if (name !== 'arteuction_test') throw new Error(`Refusing to write to database "${name}"`);
    await cleanup();
    donations = new DonationService(db); recipients = new DonationRecipientService(db); projects = new ImpactProjectService(db); events = new ImpactEventService(db);
    artworks = new ArtworkService(db);
    for (const [key, role] of [['artist', 'artist'], ['donor', 'buyer'], ['other', 'buyer'], ['admin', 'admin'], ['operator', 'operator']] as const)
      id[key] = (await db.user.create({ data: { name: `Name of ${key}`, email: `${P}-${key}@test.invalid`, password: 'x', role } as any })).id;
    id.sea = (await db.artworks.create({ data: { user_id: id.artist, title: 'Sea', slug: `${P}-sea`, status: 'listed' } })).id;
  }, 60_000);
  afterAll(async () => { await cleanup(); await db.$disconnect(); }, 60_000);

  describe('recipients', () => {
    it('are created and changed with checked data, and only staff see where their money goes', async () => {
      const made = await recipient('school', { stripe_account_id: 'acct_school', name: '  Училище  ' });
      expect(made).toMatchObject({ name: 'Училище', eik: `${P}-school`, legal_type: 'ngo', deduction_bps: 1000, status: 'active', stripe_account_id: 'acct_school', created_at: expect.any(Date), updated_at: expect.any(Date) });
      for (const viewer of [null, { role: 'buyer' }]) expect(await recipients.getRecipient(Number(made.id), viewer)).not.toHaveProperty('stripe_account_id');
      expect(await recipients.getRecipient(Number(made.id), { role: 'operator' })).toMatchObject({ stripe_account_id: 'acct_school' });

      expect(await recipients.updateRecipient(Number(made.id), { eligibility_basis: 'ZKPO_ART31_3_PATRONAGE', deduction_bps: 1500, stripe_account_id: null }))
        .toMatchObject({ name: 'Училище', eligibility_basis: 'ZKPO_ART31_3_PATRONAGE', deduction_bps: 1500, stripe_account_id: null });
      await expect(recipients.updateRecipient(NO_ID, { name: 'x' })).rejects.toThrow(NotFoundException);
      await refused(recipient('school'), 'eik is already used');
    });

    it('refuses anything that the table cannot keep', async () => {
      for (const [field, value] of [['name', undefined], ['name', 'x'.repeat(201)], ['eik', ''], ['legal_type', 'company'], ['eligibility_basis', 'art31'], ['deduction_bps', 10_001], ['deduction_bps', 1.5], ['status', 'suspended']] as const)
        await refused(recipient('wrong', { [field]: value }), field);
      const { id: kept } = await recipient('kept');
      for (const wrong of [{ name: null }, { deduction_bps: '10' }, { status: 'gone' }]) await refused(recipients.updateRecipient(Number(kept), wrong), Object.keys(wrong)[0]!);
    });

    it('one that is not active is listed only for staff', async () => {
      const { id: closed } = await recipient('closed', { status: 'inactive' });
      const listed = async (query: object, viewer: { role: string } | null) => (await recipients.listRecipients({ per_page: 100, ...query }, viewer)).data.map((row) => row.id);
      expect(await listed({}, null)).not.toContain(closed);
      expect(await listed({ status: 'inactive' }, null)).not.toContain(closed);
      expect(await listed({}, ADMIN)).toContain(closed);
      expect(await listed({ status: 'inactive' }, ADMIN)).toContain(closed);
      expect(await listed({ status: 'active' }, ADMIN)).not.toContain(closed);
      await refused(recipients.listRecipients({ status: 'x' }, ADMIN), 'status');
    });
  });

  describe('donations', () => {
    it('take the tax data from the recipient and the law, and write to no other ledger', async () => {
      // The number stored with the recipient is not the one of the law. The law counts.
      const child = await recipient('child', { eligibility_basis: 'ZKPO_ART31_2_NHI_CHILD_TREATMENT', deduction_bps: 1 });
      const before = [await db.ledger_entries.count(), await db.impact_events.count()];
      const made = await donations.createDonation(n('donor'), {
        donation_recipient_id: Number(child.id), donated_cents: 12_345, currency: 'USD', deduction_bps: 10_000, eligibility_basis: 'voluntary', status: 'confirmed', idempotency_key: 'mine', donor_id: n('other'),
      });
      expect(made).toMatchObject({ donor_id: id.donor, donated_cents: 12_345n, currency: 'EUR', deduction_bps: 5000, eligibility_basis: 'ZKPO_ART31_2_NHI_CHILD_TREATMENT', type: 'donation', status: 'pending', created_at: expect.any(Date) });
      const row = await db.donations.findUniqueOrThrow({ where: { id: made.id } });
      expect(row).toMatchObject({ max_deductible_cents: 12_345n, idempotency_key: expect.stringMatching(/^donation_[0-9a-f-]{36}$/) });
      const event = await db.domain_events.findUniqueOrThrow({ where: { idempotency_key: `donation.recorded:${row.idempotency_key}` } });
      expect(event).toMatchObject({ aggregate_type: 'Donation', aggregate_id: made.id });
      expect(JSON.parse(event.payload)).toEqual({
        recipient_id: Number(child.id), donor_id: n('donor'), donated_cents: 12_345, eligibility_basis: 'ZKPO_ART31_2_NHI_CHILD_TREATMENT', max_deductible_cents: 12_345, currency: 'EUR',
      });
      expect([await db.ledger_entries.count(), await db.impact_events.count()]).toEqual(before);

      await recipients.updateRecipient(Number(child.id), { eligibility_basis: 'ZKPO_ART31_1' });
      expect(await donations.getDonation(Number(made.id), n('donor'), 'buyer')).toMatchObject({ deduction_bps: 5000, eligibility_basis: 'ZKPO_ART31_2_NHI_CHILD_TREATMENT' });
    });

    it('each legal basis has its own rate', async () => {
      for (const [basis, bps] of [['ZKPO_ART31_1', 1000], ['ZKPO_ART31_3_PATRONAGE', 1500], ['ZKPO_ART31_2_NHI_CHILD_TREATMENT', 5000], ['ZKPO_ART31_2_ASSISTED_REPRODUCTION', 5000]] as const) {
        const { id: to } = await recipient(`b${bps}${basis.length}`, { eligibility_basis: basis });
        expect(await donations.createDonation(n('donor'), { donation_recipient_id: Number(to), donated_cents: 100 })).toMatchObject({ deduction_bps: bps });
      }
    });

    it('are refused below one euro, for a recipient that is not active, and for a source that does not exist', async () => {
      const [open, closed] = [await recipient('open'), await recipient('shut', { status: 'inactive' })];
      const give = (fields: object) => donations.createDonation(n('donor'), { donation_recipient_id: Number(open.id), donated_cents: 500, ...fields });
      for (const [fields, field] of [
        [{ donated_cents: 99 }, 'donated_cents'], [{ donated_cents: 100.5 }, 'donated_cents'], [{ donated_cents: '500' }, 'donated_cents'], [{ donation_recipient_id: undefined }, 'donation_recipient_id'],
        [{ donation_recipient_id: NO_ID }, 'does not exist'], [{ donation_recipient_id: Number(closed.id) }, 'not active'], [{ impact_project_id: NO_ID }, 'does not exist'],
        [{ source: { art_lot_id: NO_ID } }, 'does not exist'], [{ source: { art_lot_id: 1, auction_item_id: 1 } }, 'at most one'], [{ source: { art_lot_id: 'x' } }, 'source.art_lot_id'],
      ] as const) await refused(give(fields), field);
      await refused(donations.createDonation(n('donor'), undefined as any), 'donation_recipient_id');
      expect(await db.donations.count({ where: { donation_recipient_id: { in: [open.id, closed.id] } } })).toBe(0);
      expect(await give({ source: {} })).toMatchObject({ status: 'pending' }); // a gift of its own, without a sale
    });

    it('a donor sees their own, an operator too, and an administrator all', async () => {
      const { id: to } = await recipient('list');
      const mine = await donations.createDonation(n('donor'), { donation_recipient_id: Number(to), donated_cents: 700 });
      const theirs = await donations.createDonation(n('operator'), { donation_recipient_id: Number(to), donated_cents: 800 });
      const seen = async (who: 'donor' | 'operator' | 'admin' | 'other', role: string, query: object = {}) =>
        (await donations.listDonations(n(who), role, { donation_recipient_id: String(to), ...query })).data.map((row) => row.id);
      expect(await seen('donor', 'buyer')).toEqual([mine.id]);
      expect(await seen('operator', 'operator')).toEqual([theirs.id]);
      expect(await seen('other', 'buyer')).toEqual([]);
      expect(await seen('admin', 'admin')).toEqual([theirs.id, mine.id]);
      expect(await seen('admin', 'admin', { status: 'confirmed' })).toEqual([]);
      expect((await donations.listDonations(n('donor'), 'buyer', { donation_recipient_id: Number(to) })).data[0]).toMatchObject({ recipient: { id: to, name: `${P} list` } });
      for (const [who, role] of [['other', 'buyer'], ['operator', 'operator']] as const) await expect(donations.getDonation(Number(mine.id), n(who), role)).rejects.toThrow(NotFoundException);
      expect(await donations.getDonation(Number(mine.id), n('admin'), 'admin')).toMatchObject({ id: mine.id });
      await refused(donations.listDonations(n('donor'), 'buyer', { status: 'x' }), 'status');
    });

    it('the receipt has the confirmed donations of a year, or of this one', async () => {
      const { id: to } = await recipient('receipt');
      const { id: paid } = await donations.createDonation(n('other'), { donation_recipient_id: Number(to), donated_cents: 5000 });
      await donations.createDonation(n('other'), { donation_recipient_id: Number(to), donated_cents: 6000 }); // stays pending
      await db.donations.update({ where: { id: paid }, data: { status: 'confirmed' } });
      for (const year of [undefined, '0', String(YEAR)])
        expect(await donations.taxReceipt(n('other'), year)).toMatchObject({ fiscal_year: YEAR, summary: null, donations: [{ id: paid, donated_cents: 5000n, recipient: { eik: `${P}-receipt` } }] });
      expect(await donations.taxReceipt(n('other'), '2001')).toMatchObject({ fiscal_year: 2001, donations: [] });
      for (const wrong of ['abc', '1900', '2156', '20.5']) await refused(donations.taxReceipt(n('other'), wrong), 'year');
    });
  });

  describe('impact projects', () => {
    const project = (key: string, fields: object = {}) => projects.createProject({ title: `Well ${key}`, slug: `${P}-${key}`, sdg_number: 6, ...fields });

    it('start as planned, with money that nobody sets by hand', async () => {
      const made = await project('well', { funding_target_cents: 50_000, funding_actual_cents: 49_000, currency: 'USD', starts_on: '2026-01-01', ends_on: '2026-12-31', description: 'Water' });
      expect(made).toMatchObject({ status: 'planned', funding_target_cents: 50_000n, funding_actual_cents: 0n, currency: 'EUR', sdg_number: 6, starts_on: new Date('2026-01-01T00:00:00Z'), created_at: expect.any(Date) });
      expect(await projects.updateProject(`${P}-well`, { status: 'active', description: null, funding_actual_cents: 5 })).toMatchObject({ status: 'active', description: null, funding_actual_cents: 0n, title: 'Well well' });
      await refused(projects.updateProject(`${P}-well`, { ends_on: '2025-12-31' }), 'ends_on'); // compared with the stored start
      await expect(projects.updateProject(`${P}-none`, { status: 'active' })).rejects.toThrow(NotFoundException);
      await refused(project('well'), 'slug is already used');
      for (const [field, value] of [['title', ''], ['slug', '123'], ['sdg_number', 18], ['sdg_number', undefined], ['funding_target_cents', -1], ['status', 'done'], ['starts_on', '2026-02-30']] as const)
        await refused(project('wrong', { [field]: value }), field);
      await refused(project('wrong', { starts_on: '2026-02-01', ends_on: '2026-01-01' }), 'ends_on');
    });

    it('are counted, filtered and shown with the partners that work on them now', async () => {
      const before = await projects.getStats();
      const { id: school } = await project('school', { status: 'active', sdg_number: 4, funding_target_cents: 1000 });
      for (const [organization_name, status] of [['Община', 'active'], ['Left', 'ended']])
        await db.impact_project_partners.create({ data: { impact_project_id: school, organization_name: organization_name!, role: 'funder', status: status! } });
      await projects.addEvidence(`${P}-school`, { type: 'impact' });
      const verified = await projects.addEvidence(String(school), { type: 'impact' });
      await db.evidence.update({ where: { id: verified.id }, data: { verification_status: 'verified' } });

      const listed = async (query: object) => (await projects.listProjects({ per_page: 100, ...query })).data.find((row) => row.id === school);
      for (const query of [{}, { status: 'active' }, { sdg: '4' }]) expect(await listed(query)).toMatchObject({ evidence_count: 2, active_partners_count: 1 });
      for (const query of [{ status: 'planned' }, { sdg: '5' }]) expect(await listed(query)).toBeUndefined();
      for (const query of [{ status: 'x' }, { sdg: 'x' }, { sdg: '18' }]) await refused(projects.listProjects(query), Object.keys(query)[0]!);
      for (const key of [`${P}-school`, String(school)]) expect((await projects.showProject(key)).active_partners).toMatchObject([{ organization_name: 'Община', role: 'funder' }]);
      await expect(projects.showProject(`${P}-none`)).rejects.toThrow(NotFoundException);

      const after = await projects.getStats();
      expect([after.total_projects - before.total_projects, after.active_projects - before.active_projects, after.total_target_cents - before.total_target_cents, after.verified_evidence - before.verified_evidence])
        .toEqual([1, 1, 1000n, 1]);
      expect(after.total_funded_cents).toBe(before.total_funded_cents);
    });
  });

  describe('what an artist says about a work', () => {
    const slug = `${P}-sea`;

    it('there is one claim for each goal; staff decide once and the artist can send a better one', async () => {
      const claim = (who: 'artist' | 'donor' | 'operator', role: string, fields: object = {}) => artworks.createSdgClaim(slug, n(who), role, { sdg_number: 14, rationale: 'Clean sea', ...fields });
      const first = await claim('artist', 'artist', { evidence: 'https://example.com' });
      expect(first).toMatchObject({ sdg_number: 14, status: 'pending', evidence: 'https://example.com', created_at: expect.any(Date) });
      await expect(claim('donor', 'artist')).rejects.toThrow(ForbiddenException);
      for (const [field, value] of [['sdg_number', 0], ['sdg_number', 18], ['sdg_number', '14'], ['rationale', undefined], ['rationale', 5], ['evidence', 'x'.repeat(5001)]] as const) await refused(claim('artist', 'artist', { [field]: value }), field);

      const review = (body: object, role = 'operator', number = Number(first.id)) => artworks.reviewSdgClaim(slug, number, n('operator'), role, body as any);
      for (const wrong of [{}, { approved: true }, { decision: 'pending' }]) await refused(review(wrong), 'decision');
      await expect(review({ decision: 'approved' }, 'artist')).rejects.toThrow(ForbiddenException);
      await expect(review({ decision: 'approved' }, 'admin', NO_ID)).rejects.toThrow(NotFoundException);
      expect(await review({ decision: 'rejected', review_note: 'How?' })).toMatchObject({ status: 'rejected', review_note: 'How?', reviewed_by: id.operator, reviewed_at: expect.any(Date) });
      await refused(review({ decision: 'approved' }), "already 'rejected'");
      const audit = await db.admin_audit_log.findMany({ where: { actor_id: id.operator } });
      expect(audit).toMatchObject([{ action: 'sdg_claim.rejected', subject_type: 'App\\Models\\ArtworkSdgClaim', subject_id: first.id }]);

      expect(await claim('operator', 'operator', { rationale: 'Clean sea, with numbers' })).toMatchObject({ id: first.id, status: 'pending', rationale: 'Clean sea, with numbers', evidence: null });
      expect(await db.artwork_sdg_claims.findUnique({ where: { id: first.id } })).toMatchObject({ reviewed_by: null, reviewed_at: null, review_note: null, created_at: first.created_at });
      expect(await review({ decision: 'approved' })).toMatchObject({ status: 'approved', review_note: null });
      expect(await artworks.getSdgClaim(slug, Number(first.id), null)).toMatchObject({ rationale: 'Clean sea, with numbers' });
    });

    it('a claim that was sent twice at once is saved once, and a text that nobody read is not approved', async () => {
      const send = (rationale: string) => artworks.createSdgClaim(slug, n('artist'), 'artist', { sdg_number: 13, rationale });
      const [first, second] = await Promise.all([send('Clean air'), send('Clean air')]);
      expect(second.id).toBe(first.id);

      const read = new Date(Date.now() - 60_000);
      await db.artwork_sdg_claims.update({ where: { id: first.id }, data: { updated_at: read } });
      const shown = await artworks.getSdgClaim(slug, Number(first.id), { id: n('operator'), role: 'operator' });
      const approve = () => artworks.reviewSdgClaim(slug, Number(first.id), n('operator'), 'operator', { decision: 'approved', updated_at: (shown as any).updated_at.toISOString() });
      await send('Something else');
      await expect(approve()).rejects.toThrow('The text was changed after you read it.');
      await db.artwork_sdg_claims.update({ where: { id: first.id }, data: { updated_at: (shown as any).updated_at } });
      expect(await approve()).toMatchObject({ status: 'approved' });
    });

    it('evidence of an impact event is safe to open, and staff see what an event is based on', async () => {
      const claim = await artworks.createSdgClaim(slug, n('artist'), 'artist', { sdg_number: 4, rationale: 'School' });
      await artworks.reviewSdgClaim(slug, Number(claim.id), n('admin'), 'admin', { decision: 'approved' });
      const event = await events.record(Number(claim.id), { metric: 'donors_count', magnitude: 3, idempotency_key: `${P}-event`, note: 'for staff' });
      const add = (fields: object) => events.createEventEvidence(Number(event.id), n('admin'), { type: 'report', url: 'https://example.com/a.pdf', ...fields });
      for (const url of ['https://example.com/a.pdf', 'ipfs://bafy', 'evidence/2026/a.pdf']) expect(await add({ url, description: 'Report' })).toMatchObject({ url, description: 'Report', created_at: expect.any(Date) });
      for (const [field, value] of [['url', 'javascript:alert(1)'], ['url', ' JavaScript:alert(1)'], ['url', 'data:text/html,x'], ['url', ''], ['type', 'video'], ['description', 'x'.repeat(513)]] as const) await refused(add({ [field]: value }), field);
      expect(await events.getEventEvidence(Number(event.id))).toHaveLength(3);
      await expect(events.createEventEvidence(NO_ID, n('admin'), { type: 'report', url: 'https://example.com' })).rejects.toThrow(NotFoundException);

      for (const viewer of [null, { role: 'artist' }]) expect(Object.keys(await events.getEvent(Number(event.id), viewer))).not.toEqual(expect.arrayContaining(['note']));
      expect(await events.getEvent(Number(event.id), { role: 'operator' })).toMatchObject({ note: 'for staff', idempotency_key: `${P}-event` });
      const listed = async (query: object) => (await events.listEvents({ per_page: 100, ...query })).data.some((row) => row.id === event.id);
      expect([await listed({}), await listed({ sdg_number: '4', metric: 'donors_count' }), await listed({ sdg_number: '5' }), await listed({ metric: 'books_sold' }), await listed({ art_lot_id: '1' })]).toEqual([true, true, false, false, false]);
      for (const query of [{ sdg_number: '0' }, { metric: 'likes' }, { art_lot_id: 'x' }]) await refused(events.listEvents(query), Object.keys(query)[0]!);
    });

    it('rights are changed by the artist or an administrator, one field at a time', async () => {
      const change = (body: object, who: 'artist' | 'admin' | 'operator' = 'artist', role: string = who) => artworks.updateRights(slug, n(who), role, body as any);
      expect(await change({ license_spdx: 'CC-BY-4.0', resale_royalty_bps: 500, rights_statement: '© the artist' })).toMatchObject({ license_spdx: 'CC-BY-4.0', resale_royalty_bps: 500, rights_statement: '© the artist' });
      expect(await change({ rights_statement: null }, 'admin')).toMatchObject({ rights_statement: null, license_spdx: 'CC-BY-4.0' });
      expect(await artworks.getRights(slug, null)).toMatchObject({ license_spdx: 'CC-BY-4.0', resale_royalty_bps: 500, rights_statement: null });
      expect(await change({ license_spdx: 'GPL-2.0-only WITH Classpath-exception-2.0' })).toMatchObject({ license_spdx: 'GPL-2.0-only WITH Classpath-exception-2.0' });
      await expect(change({ license_spdx: 'MIT' }, 'operator')).rejects.toThrow(ForbiddenException);
      for (const [field, value] of [['license_spdx', 'CC BY NC'], ['license_spdx', 5], ['resale_royalty_bps', 5001], ['resale_royalty_bps', 2.5], ['rights_statement', 'x'.repeat(513)], ['provenance', 'x'.repeat(256)]] as const)
        await refused(change({ [field]: value }), field);
    });

    it('revisions get the next version, also when two people save at once', async () => {
      const revise = (fields: object = {}) => artworks.createRevision(slug, n('artist'), 'artist', { title: 'Sea', reason: 'correction', ...fields });
      expect(await revise({ year_created: 1990, medium: 'oil', dimensions_notes: '30 x 40', edition_info: '1/1', description: 'Blue' }))
        .toMatchObject({ version: 1, status: 'draft', year_created: 1990, dimensions_notes: '30 x 40', edition_info: '1/1', revised_by: id.artist, effective_from: null, created_at: expect.any(Date) });
      const both = await Promise.all([revise(), revise({ reason: 'restoration_documented' })]);
      expect(both.map((row) => row.version).sort()).toEqual([2, 3]);
      expect((await artworks.listRevisions(slug, null)).map((row) => row.version)).toEqual([3, 2, 1]);
      for (const [field, value] of [['title', undefined], ['reason', undefined], ['reason', 'typo'], ['year_created', 999], ['medium', 'x'.repeat(201)]] as const) await refused(revise({ [field]: value }), field);
      await expect(artworks.createRevision(slug, n('donor'), 'artist', { title: 'x', reason: 'correction' })).rejects.toThrow(ForbiddenException);
      expect(await artworks.createRevision(slug, n('operator'), 'operator', { title: 'Sea', reason: 'correction' })).toMatchObject({ version: 4 });
    });
  });
});
