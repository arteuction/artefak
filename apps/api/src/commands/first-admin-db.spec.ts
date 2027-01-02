import { PrismaService } from '../prisma.service';
import { firstAdmin } from './first-admin';

const describeDb = process.env.DATABASE_URL ? describe : describe.skip;
const EMAIL = 'first-admin@test.invalid';

describeDb('first-admin on MariaDB', () => {
  let db: PrismaService;
  const undo = new Error('undo');
  /** Other tests leave admins, so everything happens in a transaction that is taken back. */
  const alone = (work: (tx: Parameters<typeof firstAdmin>[0]) => Promise<void>) => expect(db.$transaction(async (tx) => {
    await tx.user.updateMany({ where: { role: 'admin' }, data: { role: 'buyer' } });
    await tx.user.create({ data: { name: 'First', email: EMAIL, password: 'x', role: 'buyer' } });
    await work(tx);
    throw undo;
  }, { timeout: 20_000 })).rejects.toBe(undo);

  beforeAll(async () => {
    db = new PrismaService();
    const [{ name }] = await db.$queryRaw<{ name: string }[]>`SELECT DATABASE() AS name`;
    if (name !== 'arteuction_test') throw new Error(`Refusing to write to database "${name}"`);
  });
  afterAll(() => db.$disconnect());

  it('makes a registered person the first admin, and writes it down', () => alone(async (tx) => {
    await expect(firstAdmin(tx, 'nobody@test.invalid')).rejects.toThrow('Nobody has registered');
    await firstAdmin(tx, EMAIL);
    const user = await tx.user.findUniqueOrThrow({ where: { email: EMAIL } });
    expect(user.role).toBe('admin');
    const [entry] = await tx.admin_audit_log.findMany({ where: { actor_id: user.id } });
    expect(entry).toMatchObject({ action: 'user.role_changed', subject_id: user.id });
    expect(JSON.parse(entry.payload!)).toMatchObject({ from: 'buyer', to: 'admin' });
  }));

  it('does nothing where an admin exists', () => alone(async (tx) => {
    await tx.user.create({ data: { name: 'Boss', email: `boss-${EMAIL}`, password: 'x', role: 'admin' } });
    await expect(firstAdmin(tx, EMAIL)).rejects.toThrow('There is already an admin.');
    expect((await tx.user.findUniqueOrThrow({ where: { email: EMAIL } })).role).toBe('buyer');
  }));
});
