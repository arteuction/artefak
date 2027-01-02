/**
 * What people change about their own account, on a real MariaDB: the password and the e-mail address.
 * Only the mail server and the live connections are faked.
 *
 * Requires DATABASE_URL pointing to a migrated database named exactly arteuction_test.
 */
import { jest } from '@jest/globals';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcrypt';
import { PrismaService } from '../prisma.service';
import { AccountService } from './account.service';
import { AuthService } from './auth.service';
import { JwtStrategy } from './jwt.strategy';
import { PasswordResetService } from './password-reset.service';

const describeWithDb = process.env.DATABASE_URL ? describe : describe.skip;
const P = 'account'; // prefix of every row this suite creates
const OLD = 'old-password'; const NEW = 'new-password';
const REFUSED = 'This link is wrong or too old, or it was used already.';
jest.setTimeout(30_000); // passwords are slow to hash, on purpose

describeWithDb('Own account on MariaDB', () => {
  let db: PrismaService; let auth: AuthService; let accounts: AccountService; let passwords: PasswordResetService;
  const jwt = new JwtService({ secret: process.env.JWT_SECRET ?? 'change-me-in-production', signOptions: { expiresIn: '15m' } });
  const mail = { enabled: true, sendPasswordChanged: jest.fn() as any, sendPasswordReset: jest.fn() as any, sendEmailChange: jest.fn() as any, sendEmailChanged: jest.fn() as any };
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
    accounts = new AccountService(db, jwt, mail as any, connections as any, hits);
    passwords = new PasswordResetService(db, jwt, mail as any, connections as any, hits);
    (accounts as any).logger = { warn: jest.fn() };
  }, 60_000);
  beforeEach(() => {
    mail.enabled = true;
    for (const send of [mail.sendPasswordChanged, mail.sendPasswordReset, mail.sendEmailChange, mail.sendEmailChanged, connections.disconnectUser]) send.mockReset().mockResolvedValue(undefined);
  });
  afterAll(async () => { await cleanup(); await db.$disconnect(); }, 60_000);

  async function cleanup() {
    const ids = (await db.user.findMany({ where: { name: P }, select: { id: true } })).map(({ id }) => id);
    await db.refresh_tokens.deleteMany({ where: { user_id: { in: ids } } });
    await db.sessions.deleteMany({ where: { id: `${P}-session` } });
    await db.personal_access_tokens.deleteMany({ where: { token: `${P}-token` } });
    await db.password_reset_tokens.deleteMany({ where: { email: { startsWith: `${P}_` } } });
    await db.user.deleteMany({ where: { id: { in: ids } } });
  }

  const hash = bcrypt.hashSync(OLD, 4).replace('$2b$', '$2y$'); // as Laravel stores it
  const address = () => `${P}_${++n}@test.invalid`;
  const person = () => db.user.create({ data: { name: P, email: address(), password: hash, created_at: new Date() } });
  const row = (id: bigint) => db.user.findUniqueOrThrow({ where: { id } });
  const signIn = async (email: string, password: string) => auth.issueTokenPair(await auth.validateCredentials(email, password));
  const linkFor = async (user: { id: bigint }, email: string, password = OLD): Promise<string> => { await accounts.sendEmailLink(Number(user.id), password, email); return mail.sendEmailChange.mock.lastCall[1]; };

  it('a new password needs the current one, and ends every other session', async () => {
    const { id, email } = await person();
    const phone = await signIn(email, OLD);
    await expect(accounts.changePassword(Number(id), 'wrong', NEW)).rejects.toMatchObject({ status: 422 });
    await expect(accounts.changePassword(Number(id), undefined, NEW)).rejects.toMatchObject({ status: 400 });
    await expect(accounts.changePassword(Number(id), OLD, OLD)).rejects.toThrow('choose another one');
    expect((await row(id)).password).toBe(hash);

    const here = await auth.issueTokenPair(await accounts.changePassword(Number(id), OLD, NEW));
    expect(connections.disconnectUser.mock.calls).toEqual([[Number(id)]]);
    expect(mail.sendPasswordChanged.mock.calls).toEqual([[email, false]]);
    expect((await row(id)).email_verified_at).toBeNull(); // nobody opened a link
    const allowed = ({ accessToken }: { accessToken: string }) => new JwtStrategy(db).validate(jwt.verify(accessToken) as any).then(() => true, () => false);
    expect([await allowed(phone), await allowed(here)]).toEqual([false, true]);
    await expect(auth.rotateRefreshToken(phone.refreshToken)).rejects.toMatchObject({ status: 401 });
    await auth.rotateRefreshToken(here.refreshToken);
    await expect(signIn(email, OLD)).rejects.toThrow('Invalid credentials');
  });

  it('signing out everywhere ends every session in both applications, and not the ones that follow', async () => {
    const { id, email } = await person();
    const old = await signIn(email, OLD);
    await db.sessions.create({ data: { id: `${P}-session`, user_id: id, payload: '', last_activity: 1 } });
    await db.personal_access_tokens.create({ data: { name: P, token: `${P}-token`, tokenable_type: 'App\\Models\\User', tokenable_id: id } });
    await db.user.update({ where: { id }, data: { remember_token: 'r' } });
    await accounts.signOutEverywhere(Number(id));
    expect(await db.sessions.count({ where: { user_id: id } }) + await db.personal_access_tokens.count({ where: { token: `${P}-token` } })).toBe(0);
    expect((await row(id)).remember_token).toBeNull();
    expect(connections.disconnectUser.mock.calls).toEqual([[Number(id)]]);

    const next = await signIn(email, OLD);
    await expect(auth.rotateRefreshToken(old.refreshToken)).rejects.toMatchObject({ status: 401 }); // comes back later, from the other device
    await auth.rotateRefreshToken(next.refreshToken);
  });

  it('two changes at the same moment: one of them counts', async () => {
    const { id, email } = await person();
    const results = await Promise.allSettled(['password-a', 'password-b'].map((password) => accounts.changePassword(Number(id), OLD, password)));
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    await signIn(email, results[0].status === 'fulfilled' ? 'password-a' : 'password-b');
  });

  it('nobody can guess the current password at an open computer', async () => {
    const { id } = await person();
    for (let i = 0; i < 10; i++) await expect(accounts.confirm(Number(id), 'guess')).rejects.toMatchObject({ status: 422 });
    await expect(accounts.confirm(Number(id), OLD)).rejects.toMatchObject({ status: 429 });
    await accounts.confirm(Number((await person()).id), OLD); // other accounts are not affected
  });

  it('a new address counts only after its link was opened, once', async () => {
    const user = await person(); const next = address();
    const reset = await (async () => { await passwords.sendLink(user.email); return mail.sendPasswordReset.mock.lastCall[1]; })();
    await db.password_reset_tokens.create({ data: { email: user.email, token: 'x' } });
    await expect(linkFor(user, next, 'wrong')).rejects.toMatchObject({ status: 422 });
    await expect(linkFor(user, user.email)).rejects.toThrow('your address already');
    expect(mail.sendEmailChange).not.toHaveBeenCalled();

    const link = await linkFor(user, next);
    expect(mail.sendEmailChange.mock.calls).toEqual([[next, link]]);
    expect((await row(user.id)).email).toBe(user.email);
    // The link alone is not enough: with a typing mistake it is in the mailbox of a stranger.
    const stranger = await person();
    await expect(accounts.confirmEmail(Number(stranger.id), link)).rejects.toMatchObject({ status: 403 });
    expect((await row(user.id)).email).toBe(user.email);
    await accounts.confirmEmail(Number(user.id), link);
    expect(await row(user.id)).toMatchObject({ email: next, email_verified_at: expect.any(Date), password: hash });
    expect(mail.sendEmailChanged.mock.calls).toEqual([[user.email]]);
    expect(await db.password_reset_tokens.count({ where: { email: user.email } })).toBe(0);
    await signIn(next, OLD);

    await expect(accounts.confirmEmail(Number(user.id), link)).rejects.toThrow(REFUSED);
    await expect(passwords.reset(reset, NEW)).rejects.toThrow(REFUSED); // it went to the old mailbox
  });

  it('refuses a taken address, also when somebody takes it before the link is opened', async () => {
    const [ana, bob] = [await person(), await person()];
    await expect(linkFor(ana, bob.email.toUpperCase())).rejects.toMatchObject({ status: 409 });
    const next = address();
    const link = await linkFor(ana, next);
    await db.user.update({ where: { id: bob.id }, data: { email: next } });
    await expect(accounts.confirmEmail(Number(ana.id), link)).rejects.toMatchObject({ status: 409 });
    expect((await row(ana.id)).email).toBe(ana.email);
    // Two people with links to one address at the same moment.
    const [eva, tom] = [await person(), await person()]; const shared = address();
    const links = [await linkFor(eva, shared), await linkFor(tom, shared)];
    const results = await Promise.allSettled([eva, tom].map((user, i) => accounts.confirmEmail(Number(user.id), links[i])));
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
  });

  it('refuses every other link', async () => {
    const [ana, bob] = [await person(), await person()];
    const link = await linkFor(ana, address());
    await accounts.changePassword(Number(ana.id), OLD, NEW);
    const sign = (claims: object, secret?: string) => jwt.sign(claims, secret ? { secret } : {});
    for (const wrong of [link, 'x', 'a.b.c', sign({ sub: Number(bob.id), email: address() }), sign({ email: address() }), (await signIn(bob.email, OLD)).accessToken])
      await expect(accounts.confirmEmail(Number(ana.id), wrong)).rejects.toThrow(REFUSED);
    await db.user.update({ where: { id: ana.id }, data: { email: `${P}_gone@erased.invalid` } });
    await expect(accounts.confirm(Number(ana.id), NEW)).rejects.toMatchObject({ status: 422 });
    await expect(linkFor(bob, `${P}_x@erased.invalid`)).rejects.toThrow('cannot be used');
  });

  it('says when the e-mail cannot be sent', async () => {
    const user = await person();
    mail.sendEmailChange.mockRejectedValueOnce(new Error('no server'));
    await expect(linkFor(user, address())).rejects.toMatchObject({ status: 503 });
    mail.enabled = false;
    await expect(linkFor(user, address())).rejects.toMatchObject({ status: 503 });
  });
});
