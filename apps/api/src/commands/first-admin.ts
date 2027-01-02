/**
 * Makes an account the first admin of a new installation. After that, admins give roles under /admin.
 *
 *   node dist/commands/first-admin.js somebody@example.com
 *
 * The person registers on the website first. Where an admin already exists, this refuses to do anything.
 */
import 'reflect-metadata';
import type { Prisma } from '@prisma/client';
import { recordAudit } from '../admin/audit';
import { PrismaService } from '../prisma.service';

export async function firstAdmin(tx: Prisma.TransactionClient, email: string): Promise<void> {
  if (await tx.user.count({ where: { role: 'admin' } }) > 0) throw new Error('There is already an admin. Admins change roles on the website, under /admin.');
  const user = await tx.user.findUnique({ where: { email }, select: { id: true, role: true } });
  if (!user) throw new Error(`Nobody has registered with the e-mail "${email}".`);
  await tx.user.update({ where: { id: user.id }, data: { role: 'admin', updated_at: new Date() } });
  await recordAudit(tx, Number(user.id), 'User', user.id, 'user.role_changed', { from: user.role, to: 'admin', by: 'first-admin command' });
}

async function main(): Promise<void> {
  const [email] = process.argv.slice(2);
  if (!email) throw new Error('Usage: node dist/commands/first-admin.js <e-mail>');
  const prisma = new PrismaService();
  try {
    await prisma.$transaction((tx) => firstAdmin(tx, email), { isolationLevel: 'Serializable' });
    console.log(`${email} is an admin now. Sign in again to see /admin.`);
  } finally {
    await prisma.$disconnect();
  }
}

if (/first-admin(\.js)?$/.test(process.argv[1] ?? '')) main().catch((error: Error) => { console.error(error.message); process.exitCode = 1; });
