import type { Prisma } from '@prisma/client';
import type { PrismaService } from '../prisma.service';
import { hashPassword, retryOnDeadlock } from './auth.service';

/**
 * Ends every session of an account, in both applications. The sessions are deleted, not revoked: a revoked token
 * that comes back means theft, and would end the sessions that are opened afterwards too.
 */
export async function endSessions(tx: Prisma.TransactionClient, id: bigint): Promise<void> {
  await tx.refresh_tokens.deleteMany({ where: { user_id: id } });
  await tx.sessions.deleteMany({ where: { user_id: id } });
  await tx.personal_access_tokens.deleteMany({ where: { tokenable_type: 'App\\Models\\User', tokenable_id: id } });
}

/**
 * Sets a new password and ends every session of the account, in both applications. Returns the stored hash, or
 * null when the password or the address has changed since `user` was read: of two requests only one succeeds.
 * Access tokens stop by themselves, because they carry a mark of the old password.
 */
export async function replacePassword(
  prisma: PrismaService, user: { id: bigint; email: string; password: string }, password: string, mailboxProven: boolean,
): Promise<string | null> {
  const hash = await hashPassword(password);
  const done = await retryOnDeadlock(() => prisma.$transaction(async (tx) => {
    const now = new Date();
    const { count } = await tx.user.updateMany({
      where: { id: user.id, email: user.email, password: user.password },
      data: { password: hash, remember_token: null, updated_at: now },
    });
    if (count === 0) return false;
    if (mailboxProven) await tx.user.updateMany({ where: { id: user.id, email_verified_at: null }, data: { email_verified_at: now } });
    await endSessions(tx, user.id);
    return true;
  }, { isolationLevel: 'ReadCommitted' }));
  return done ? hash : null;
}
