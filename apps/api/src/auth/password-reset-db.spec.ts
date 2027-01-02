/**
 * A forgotten password on a real MariaDB: who gets a link, what the link can do, and what it ends.
 * Only the mail server is faked.
 *
 * Requires DATABASE_URL pointing to a migrated database named exactly arteuction_test.
 */
import { jest } from '@jest/globals';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcrypt';
import { PrismaService } from '../prisma.service';
import { AuthService } from './auth.service';
import { JwtStrategy } from './jwt.strategy';
import { PasswordResetService } from './password-reset.service';

const describeWithDb = process.env.DATABASE_URL ? describe : describe.skip;
const P = 'pwreset'; // prefix of every row this suite creates
const OLD = 'old-password'; const NEW = 'new-password';
const REFUSED = 'This link is wrong or too old, or it was used already.';
jest.setTimeout(30_000); // passwords are slow to hash, on purpose

describeWithDb('Forgotten password on MariaDB', () => {
  let db: PrismaService;
  let auth: AuthService;
  let passwords: PasswordResetService;
  const jwt = new JwtService({ secret: process.env.JWT_SECRET ?? 'change-me-in-production', signOptions: { expiresIn: '15m' } });
  const mail = { enabled: true, sendPasswordReset: jest.fn() as any, sendPasswordChanged: jest.fn() as any };
  // Jest cannot load the package of the real counter. This one follows its rules for a block of 0: a hit counts for `ttl`, a refused one never.
  const counts = new Map<string, number>();
  const hits = { increment: jest.fn(async (key: string, _ttl: number, limit: number, _block: number, _name: string) => {
    const isBlocked = (counts.get(key) ?? 0) >= limit;
    if (!isBlocked) counts.set(key, (counts.get(key) ?? 0) + 1);
    return { isBlocked, totalHits: counts.get(key)!, timeToExpire: 0, timeToBlockExpire: 0 };
  }) };
  const connections = { disconnectUser: jest.fn() as any };
  let n = 0;

  beforeAll(async () => {
    db = new PrismaService();
    await db.$connect();
    const [{ name }] = await db.$queryRaw<[{ name: string }]>`SELECT DATABASE() AS name`;
    if (name !== 'arteuction_test') throw new Error(`Refusing to write to database "${name}"`);
    await cleanup();
    auth = new AuthService(db, jwt, mail as any);
    passwords = new PasswordResetService(db, jwt, mail as any, connections as any, hits);
    (passwords as any).logger = { warn: jest.fn() };
  }, 60_000);

  beforeEach(() => {
    mail.enabled = true;
    mail.sendPasswordReset.mockReset().mockResolvedValue(undefined);
    mail.sendPasswordChanged.mockReset().mockResolvedValue(undefined);
    connections.disconnectUser.mockReset().mockResolvedValue(undefined);
  });
  afterAll(async () => { await cleanup(); await db.$disconnect(); }, 60_000);

  async function cleanup() {
    const ids = (await db.user.findMany({ where: { OR: [{ email: { startsWith: `${P}_` } }, { name: P }] }, select: { id: true } })).map(({ id }) => id);
    await db.refresh_tokens.deleteMany({ where: { user_id: { in: ids } } });
    await db.sessions.deleteMany({ where: { user_id: { in: ids } } });
    await db.personal_access_tokens.deleteMany({ where: { tokenable_id: { in: ids } } });
    await db.user.deleteMany({ where: { id: { in: ids } } });
  }

  const hash = bcrypt.hashSync(OLD, 4).replace('$2b$', '$2y$'); // as Laravel stores it
  const person = async (email = `${P}_${++n}@test.invalid`) =>
    db.user.create({ data: { name: P, email, password: hash, remember_token: 'r', created_at: new Date() } });
  const row = (id: bigint) => db.user.findUniqueOrThrow({ where: { id } });
  const live = (id: bigint) => db.refresh_tokens.count({ where: { user_id: id, expires_at: { gt: new Date() } } });
  const linkFor = async (email: string): Promise<string> => { await passwords.sendLink(email); return mail.sendPasswordReset.mock.lastCall[1]; };
  const signIn = async (email: string, password: string) => auth.issueTokenPair(await auth.validateCredentials(email, password));

  it('a link changes the password once, and ends every session of that account only', async () => {
    const [ana, bob] = [await person(), await person()];
    for (const { id, email } of [ana, bob]) {
      await signIn(email, OLD);
      await db.sessions.create({ data: { id: `${P}_${id}`, user_id: id, payload: '', last_activity: 0 } });
      await db.personal_access_tokens.create({ data: { tokenable_type: 'App\\Models\\User', tokenable_id: id, name: 'api', token: `${P}_${id}` } });
    }
    const link = await linkFor(ana.email);
    expect((await row(ana.id)).password).toBe(hash); // asking changes nothing
    expect(await live(ana.id)).toBe(1);

    expect(await passwords.reset(link, NEW)).toBe(Number(ana.id));
    expect(await row(ana.id)).toMatchObject({ password: expect.stringMatching(/^\$2y\$12\$/), remember_token: null, email_verified_at: expect.any(Date) });
    await expect(signIn(ana.email, OLD)).rejects.toThrow('Invalid credentials');
    const left = async (id: bigint) => [await live(id), await db.sessions.count({ where: { user_id: id } }), await db.personal_access_tokens.count({ where: { tokenable_id: id } })];
    expect(await left(ana.id)).toEqual([0, 0, 0]);
    expect(await left(bob.id)).toEqual([1, 1, 1]);
    expect(await row(bob.id)).toMatchObject({ password: hash, remember_token: 'r', email_verified_at: null });
    expect(mail.sendPasswordChanged.mock.calls).toEqual([[ana.email, true]]);

    await expect(passwords.reset(link, 'third-password')).rejects.toThrow(REFUSED);
    await signIn(ana.email, NEW);
    expect(await live(ana.id)).toBe(1);
  });

  it('ends what was open before, and lets the old devices do no harm to the new session', async () => {
    const { id, email } = await person();
    const strategy = new JwtStrategy(db);
    const allowed = ({ accessToken }: { accessToken: string }) => strategy.validate(jwt.verify(accessToken) as any).then(() => true, () => false);
    const laptop = await signIn(email, OLD);
    const phone = await signIn(email, OLD);
    const renewed = await auth.rotateRefreshToken(phone.refreshToken);
    expect(await Promise.all([laptop, renewed].map(allowed))).toEqual([true, true]);

    connections.disconnectUser.mockRejectedValue(new Error('no server')); // cannot undo the change
    await passwords.reset(await linkFor(email), NEW);
    expect(connections.disconnectUser.mock.calls).toEqual([[Number(id)]]);
    expect(await Promise.all([laptop, renewed].map(allowed))).toEqual([false, false]);

    const fresh = await signIn(email, NEW);
    for (const { refreshToken } of [laptop, phone, renewed]) await expect(auth.rotateRefreshToken(refreshToken)).rejects.toMatchObject({ status: 401 });
    expect(await live(id)).toBe(1);
    expect(await Promise.all([fresh, await auth.rotateRefreshToken(fresh.refreshToken)].map(allowed))).toEqual([true, true]);
  });

  it('two requests with one link at the same moment change the password once', async () => {
    const { email } = await person();
    const link = await linkFor(email);
    const results = await Promise.allSettled(['password-a', 'password-b'].map((password) => passwords.reset(link, password)));
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    await signIn(email, results[0].status === 'fulfilled' ? 'password-a' : 'password-b');
  });

  it('a sign-in with the old password that began before the change opens no session', async () => {
    const { id, email } = await person();
    const checked = await auth.validateCredentials(email, OLD);
    await passwords.reset(await linkFor(email), NEW);
    await expect(auth.issueTokenPair(checked)).rejects.toThrow('Invalid credentials');
    expect(await live(id)).toBe(0);
  });

  it('refuses every other link', async () => {
    const [ana, bob] = [await person(), await person()];
    const link = await linkFor(ana.email);
    const [head, payload, signature] = link.split('.');
    const body = (claims: object) => Buffer.from(JSON.stringify(claims)).toString('base64url');
    const { exp } = jwt.decode(link) as { exp: number };
    expect(exp - Date.now() / 1000).toBeGreaterThan(3500);
    expect(exp - Date.now() / 1000).toBeLessThanOrEqual(3600);

    for (const bad of [
      'x', 'a.b.c', `${head}.abc.${signature}`, `${head}.${payload.slice(1)}.${signature}`, link.slice(0, -5), `${head}.${body({ sub: Number(bob.id), exp })}.${signature}`, `${body({ alg: 'none' })}.${body({ sub: Number(ana.id), exp })}.`,
      (await signIn(ana.email, OLD)).accessToken, jwt.sign({ sub: '1 OR 1=1' }), jwt.sign({ sub: -1 }), jwt.sign({ sub: 999_999_999 }),
    ]) await expect(passwords.reset(bad, NEW)).rejects.toThrow(REFUSED);
    expect(() => jwt.verify(link)).toThrow(); // and a link is not an access token

    const later = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 3_601_000);
    try { await expect(passwords.reset(link, NEW)).rejects.toThrow(REFUSED); } finally { later.mockRestore(); }

    await db.user.update({ where: { id: ana.id }, data: { email: `${P}_moved@test.invalid` } });
    await expect(passwords.reset(link, NEW)).rejects.toThrow(REFUSED); // it was sent to a mailbox that is no longer theirs
    expect((await row(ana.id)).password).toBe(hash);
  });

  it('sends the link to the stored address, also when the database finds it by a similar one', async () => {
    const { email } = await person(`${P}_ana@test.invalid`);
    await passwords.sendLink(`${P.toUpperCase()}_ána@test.invalid`);
    expect(mail.sendPasswordReset.mock.calls).toEqual([[email, expect.any(String)]]);
  });

  it('says nothing about who has an account, and writes to no erased one', async () => {
    const erased = await person(`${P}_x@erased.invalid`);
    for (const email of [`${P}_nobody@test.invalid`, erased.email]) expect(await passwords.sendLink(email)).toBeUndefined();
    expect(mail.sendPasswordReset).not.toHaveBeenCalled();

    const { email } = await person();
    mail.sendPasswordReset.mockRejectedValue(new Error('mail server away'));
    expect(await passwords.sendLink(email)).toBeUndefined();

    mail.enabled = false;
    for (const address of [email, `${P}_nobody@test.invalid`]) await expect(passwords.sendLink(address)).rejects.toThrow('E-mail cannot be sent right now.');
  });

  it('one account gets at most five links an hour', async () => {
    const [ana, bob] = [await person(), await person()];
    for (let i = 0; i < 7; i++) await passwords.sendLink(ana.email);
    await passwords.sendLink(bob.email);
    expect(mail.sendPasswordReset.mock.calls.map(([to]: [string]) => to)).toEqual([...Array(5).fill(ana.email), bob.email]);
    expect(hits.increment).toHaveBeenLastCalledWith(expect.stringMatching(/^password-reset:[0-9a-f]{64}$/), 3_600_000, 5, 0, 'default');
    await passwords.reset(mail.sendPasswordReset.mock.calls[0][1], NEW); // the oldest of them still works

    // The other four stopped with it, so the count starts again.
    await passwords.reset(await linkFor(ana.email), 'third-password');
    await signIn(ana.email, 'third-password');
  });
});
