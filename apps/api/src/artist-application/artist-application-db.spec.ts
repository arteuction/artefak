/**
 * How somebody becomes an artist, on a real MariaDB. Only the mail server is faked.
 *
 * Requires DATABASE_URL pointing to a migrated database named exactly arteuction_test.
 */
import { jest } from '@jest/globals';
import type { AuthenticatedUser } from '../auth/auth.types';
import { EmailService } from '../email/email.service';
import { PrismaService } from '../prisma.service';
import { ProfileService } from '../profile/profile.service';
import { EventMailsService } from '../scheduler/event-mails.service';
import { ArtistApplicationService } from './artist-application.service';

const describeWithDb = process.env.DATABASE_URL ? describe : describe.skip;
const P = 'appldb'; // prefix of every row this suite creates

describeWithDb('Artist applications on MariaDB', () => {
  let db: PrismaService;
  let applications: ArtistApplicationService;
  let profiles: ProfileService;
  let admin: AuthenticatedUser; let operator: AuthenticatedUser;
  let n = 0;
  const sendMail = jest.fn() as any;

  const person = async (role = 'buyer') => {
    const key = `${P}-${++n}`;
    const { id } = await db.user.create({ data: { name: `Person ${key}`, email: `${key}@test.invalid`, password: 'x', role } as any });
    return { id: Number(id), email: `${key}@test.invalid`, role, emailVerifiedAt: null } as AuthenticatedUser;
  };
  const cleanup = () => db.$transaction(async (tx) => {
    const users = `(SELECT id FROM users WHERE email LIKE '${P}-%')`;
    const mine = `(SELECT id FROM artist_profiles WHERE user_id IN ${users})`;
    for (const sql of [
      `DELETE FROM notification_records WHERE user_id IN ${users}`, `DELETE FROM admin_audit_log WHERE actor_id IN ${users}`,
      `DELETE FROM domain_events WHERE aggregate_type = 'ArtistApplication' AND aggregate_id IN (SELECT id FROM artist_applications WHERE artist_profile_id IN ${mine})`,
      `DELETE FROM artist_applications WHERE artist_profile_id IN ${mine}`, `DELETE FROM artist_profiles WHERE user_id IN ${users}`, `DELETE FROM users WHERE email LIKE '${P}-%'`,
    ]) await tx.$executeRawUnsafe(sql);
  });

  beforeAll(async () => {
    db = new PrismaService();
    await db.$connect();
    const [{ name }] = await db.$queryRaw<[{ name: string }]>`SELECT DATABASE() AS name`;
    if (name !== 'arteuction_test') throw new Error(`Refusing to write to database "${name}"`);
    await cleanup();
    applications = new ArtistApplicationService(db); profiles = new ProfileService(db);
    admin = await person('admin'); operator = await person('operator');
  }, 60_000);
  afterAll(async () => { if (!db) return; await cleanup(); await db.$disconnect(); });
  beforeEach(() => { sendMail.mockReset(); });

  /** Somebody whose application waits. */
  async function applicant(role?: string) {
    const user = await person(role);
    await profiles.createArtistProfile(user.id, { display_name: `Ана ${n}` });
    return { user, id: Number((await applications.createApplication(user.id, { motivation: 'I paint.' })).id) };
  }
  const roleOf = async (user: AuthenticatedUser) => (await db.user.findUniqueOrThrow({ where: { id: BigInt(user.id) } })).role;
  const audit = async (user: AuthenticatedUser, action: string) => db.admin_audit_log.findMany({ where: { actor_id: BigInt(user.id), action }, orderBy: { id: 'asc' } });

  it('a profile gets its address from the name, and is made once', async () => {
    const user = await person();
    const [made, again] = await Promise.all([1, 2].map(() => profiles.createArtistProfile(user.id, {
      display_name: '  Ана Петрова ', slug: 'somebody-else', status: 'approved', bio: '', website: 'https://ana.test', instagram_handle: '@ana.art', terms_version: '1',
    })));
    expect(made).toMatchObject({ display_name: 'Ана Петрова', slug: `ана-петрова-${user.id}`, status: 'pending', bio: null, website: 'https://ana.test/', instagram_handle: 'ana.art', applications: [] });
    expect(made.terms_accepted_at).toBeInstanceOf(Date);
    expect(again.id).toBe(made.id);
    expect((await profiles.createArtistProfile(user.id, { display_name: 'Other' })).display_name).toBe('Ана Петрова');

    expect(await profiles.updateArtistProfile(user.id, { display_name: 'Ana P.', status: 'approved', user_id: 1, slug: 'x' })).toMatchObject({ display_name: 'Ana P.', slug: `ана-петрова-${user.id}`, status: 'pending', website: 'https://ana.test/' });
    expect((await profiles.updateArtistProfile(user.id, { website: null })).website).toBeNull();
    for (const [wrong, message] of [
      [{ display_name: ' ' }, 'display_name is required'], [{ display_name: null }, 'display_name is required'], [{ display_name: 'x'.repeat(201) }, 'at most 200'], [{ bio: 5 }, 'bio is required'],
      [{ website: 'javascript:alert(1)' }, 'website must be a web address'], [{ website: 'ana.test' }, 'website must be a web address'], [{ website: `https://a.test/${'ж'.repeat(300)}` }, 'website must be a web address'],
      [{ instagram_handle: 'a/../b' }, 'instagram_handle must be the name'],
    ] as [object, string][]) await expect(profiles.updateArtistProfile(user.id, wrong as any)).rejects.toThrow(message);
    await expect(profiles.createArtistProfile((await person()).id, {})).rejects.toThrow('display_name is required');
    await expect(profiles.updateArtistProfile((await person()).id, { bio: 'x' })).rejects.toThrow('Artist profile not found');
  });

  it('one application waits at a time, and nobody applies without a profile', async () => {
    const user = await person();
    await expect(applications.createApplication(user.id, {})).rejects.toThrow('Please create your artist profile');
    await profiles.createArtistProfile(user.id, { display_name: 'Ana' });
    await expect(applications.createApplication(user.id, { portfolio_url: 'data:text/html,x' })).rejects.toThrow('portfolio_url must be a web address');
    const both = await Promise.allSettled([1, 2].map(() => applications.createApplication(user.id, { portfolio_url: 'https://ana.test/works', motivation: 'I paint.', status: 'approved' })));
    expect(both.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
    expect((both.find(({ status }) => status === 'rejected') as PromiseRejectedResult).reason.message).toBe('Your application is already waiting for an answer.');
    expect(await profiles.getArtistProfile(user.id)).toMatchObject({ status: 'under_review', applications: [{ status: 'submitted', version: 1, portfolio_url: 'https://ana.test/works' }] });
    expect(await audit(user, 'application.submitted')).toHaveLength(1);
  });

  it('an approval publishes the profile, makes the buyer an artist and writes to them', async () => {
    const { user, id } = await applicant();
    expect(await applications.reviewApplication(id, operator, 'approved')).toMatchObject({ status: 'approved', artist_profile: { status: 'approved', user: { role: 'artist' } } });
    expect(await roleOf(user)).toBe('artist');
    expect((await audit(operator, 'user.role_changed')).map(({ payload }) => JSON.parse(payload!))).toEqual([{ from: 'buyer', to: 'artist', application_id: id }]);
    expect((await audit(operator, 'artist.approved')).map(({ payload }) => JSON.parse(payload!))).toEqual([{ application_id: id }]);
    await expect(applications.reviewApplication(id, admin, 'rejected', 'No')).rejects.toThrow('Cannot review application in status [approved].');
    await expect(applications.createApplication(user.id, {})).rejects.toThrow('Your application has already been approved.');

    const event = await db.domain_events.findFirstOrThrow({ where: { aggregate_type: 'ArtistApplication', aggregate_id: BigInt(id) } });
    const email = new EmailService();
    Object.assign(email, { enabled: true, transport: { sendMail } });
    for (let i = 0; i < 2; i++) await new EventMailsService(db, email).handle(event as any); // once, also when the event comes again
    expect(sendMail.mock.calls.map(([mail]: any) => [mail.to, mail.subject])).toEqual([[user.email, 'You can now sell your art on ARTeuCtion']]);
    expect(sendMail.mock.calls[0][0].text).toContain('/dashboard/artworks/new');
  });

  it('a refusal needs a reason, which the artist gets, and they can try again', async () => {
    const { user, id } = await applicant();
    await expect(applications.reviewApplication(id, admin, 'rejected', ' ')).rejects.toThrow('note is required');
    await applications.reviewApplication(id, admin, 'rejected', 'Please add <pictures>.');
    expect(await roleOf(user)).toBe('buyer');
    const event = await db.domain_events.findFirstOrThrow({ where: { aggregate_type: 'ArtistApplication', aggregate_id: BigInt(id) } });
    const email = new EmailService();
    Object.assign(email, { enabled: true, transport: { sendMail } });
    await new EventMailsService(db, email).handle(event as any);
    expect(sendMail.mock.calls[0][0]).toMatchObject({ to: user.email, text: expect.stringContaining('Reason: Please add <pictures>.'), html: expect.stringContaining('&#60;pictures&#62;') });

    expect(await applications.createApplication(user.id, { motivation: 'With pictures' })).toMatchObject({ status: 'submitted', version: 2, artist_profile: { status: 'under_review' } });
    expect((await profiles.getArtistProfile(user.id)).applications.map(({ version, review_note }) => [version, review_note])).toEqual([[2, null], [1, 'Please add <pictures>.']]);
  });

  it('one answer closes everything that a person has sent, and an old application does not change an approved artist', async () => {
    const { user, id } = await applicant();
    const profile = await db.artist_profiles.findUniqueOrThrow({ where: { user_id: BigInt(user.id) } });
    const older = async (version: number) => Number((await db.artist_applications.create({ data: { artist_profile_id: profile.id, status: 'submitted', version, created_at: new Date() } })).id);
    const second = await older(2);
    await applications.reviewApplication(id, admin, 'approved');
    expect((await profiles.getArtistProfile(user.id)).applications.map(({ status }) => status)).toEqual(['approved', 'approved']);
    await expect(applications.reviewApplication(second, admin, 'rejected', 'No')).rejects.toThrow('Cannot review application in status [approved].');

    const left = await older(3); // waited when the artist was approved elsewhere
    expect(await applications.reviewApplication(left, admin, 'rejected', 'Sent twice')).toMatchObject({ status: 'rejected', artist_profile: { status: 'approved', user: { role: 'artist' } } });
    expect(await db.domain_events.count({ where: { aggregate_type: 'ArtistApplication', aggregate_id: BigInt(left) } })).toBe(0); // no e-mail
  });

  it('two decisions at the same moment: one counts', async () => {
    const { user, id } = await applicant();
    const both = await Promise.allSettled([applications.reviewApplication(id, admin, 'approved'), applications.reviewApplication(id, operator, 'rejected', 'No')]);
    expect(both.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
    const { status } = await profiles.getArtistProfile(user.id);
    expect(status).toBe(both[0].status === 'fulfilled' ? 'approved' : 'rejected');
    expect(await roleOf(user)).toBe(status === 'approved' ? 'artist' : 'buyer');
  });

  it('nobody decides about themselves, other roles stay, and a suspended profile is not published', async () => {
    const own = await applicant('operator');
    await expect(applications.reviewApplication(own.id, own.user, 'approved')).rejects.toThrow('Nobody decides about their own application.');
    await applications.reviewApplication(own.id, admin, 'approved');
    expect(await roleOf(own.user)).toBe('operator');

    // The role of a curator cannot add works, so the e-mail does not promise it.
    const curator = await applicant('curator');
    await applications.reviewApplication(curator.id, admin, 'approved');
    const event = await db.domain_events.findFirstOrThrow({ where: { aggregate_type: 'ArtistApplication', aggregate_id: BigInt(curator.id) } });
    const email = new EmailService();
    Object.assign(email, { enabled: true, transport: { sendMail } });
    await new EventMailsService(db, email).handle(event as any);
    expect(sendMail.mock.calls[0][0]).toMatchObject({ to: curator.user.email, subject: 'Your profile as an artist is public', text: expect.not.stringContaining('/artworks/new') });

    const { user, id } = await applicant();
    await db.artist_profiles.update({ where: { user_id: BigInt(user.id) }, data: { status: 'suspended' } });
    await expect(applications.reviewApplication(id, admin, 'approved')).rejects.toThrow('This artist profile is suspended.');
    await applications.reviewApplication(id, admin, 'rejected', 'No');
    await expect(applications.createApplication(user.id, {})).rejects.toThrow('Your artist profile is suspended.');
    expect((await profiles.getArtistProfile(user.id)).status).toBe('suspended');
    await expect(applications.reviewApplication(999_999_999, admin, 'approved')).rejects.toThrow('not found');
  });

  it('the staff finds every application, everybody else only their own', async () => {
    const [first, second] = [await applicant(), await applicant()];
    const seen = async (user: AuthenticatedUser, query: object = {}) => (await applications.listApplications(user, query as any)).data.map(({ id }) => Number(id));
    expect(await seen(admin)).toEqual(expect.arrayContaining([first.id, second.id]));
    expect(await seen(operator, { q: second.user.email, status: 'submitted' })).toEqual([second.id]);
    expect(await seen(admin, { q: second.user.email, status: 'approved' })).toEqual([]);
    expect(await seen(first.user)).toEqual([first.id]);
    expect(await seen(first.user, { q: second.user.email })).toEqual([first.id]); // the search is for the staff
    await expect(seen(admin, { status: 'x' })).rejects.toThrow('status must be one of');
    expect(Number((await applications.getApplication(first.id, first.user)).id)).toBe(first.id);
    await expect(applications.getApplication(first.id, second.user)).rejects.toThrow('Access denied');
    await expect(applications.getApplication(999_999_999, admin)).rejects.toThrow('not found');
  });
});
