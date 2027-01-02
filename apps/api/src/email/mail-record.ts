import type { PrismaClient } from '@prisma/client';

type Db = Pick<PrismaClient, 'notification_records'>;
/** Longer than sending can take, shorter than the lease of a domain event. */
const STALE_MS = 3 * 60_000;

/**
 * An e-mail goes out once, also with several instances and after a failure: `notification_records` remembers it by its key.
 * `mine`: send it now with `sendClaimed`. `sent`: it was sent before. `busy`: another process is sending it.
 */
export async function claimMail(prisma: Db, idempotency_key: string, user_id: bigint, type: string): Promise<'mine' | 'sent' | 'busy'> {
  const now = new Date();
  const { count } = await prisma.notification_records.createMany({ data: { idempotency_key, user_id, type, created_at: now, updated_at: now }, skipDuplicates: true });
  if (count > 0) return 'mine';
  const again = await prisma.notification_records.updateMany({
    where: { idempotency_key, OR: [{ status: 'failed' }, { status: 'queued', updated_at: { lt: new Date(now.getTime() - STALE_MS) } }] },
    data: { status: 'queued', error: null, updated_at: now },
  });
  if (again.count > 0) return 'mine';
  const record = await prisma.notification_records.findUnique({ where: { idempotency_key }, select: { status: true } });
  return record?.status === 'sent' ? 'sent' : 'busy';
}

/** Sends what `claimMail` gave to this process, and remembers how it went. */
export async function sendClaimed(prisma: Db, keys: string[], send: () => Promise<void>): Promise<void> {
  const record = (status: 'sent' | 'failed', error: string | null) =>
    prisma.notification_records.updateMany({ where: { idempotency_key: { in: keys } }, data: { status, error, updated_at: new Date() } });
  try {
    await send();
  } catch (err) {
    // The text of a mail server often repeats the address, and this one goes to the log.
    const { code, responseCode } = err as { code?: string; responseCode?: number };
    const reason = `The e-mail was not sent (${[code, responseCode].filter(Boolean).join(' ') || 'unknown error'}).`;
    await record('failed', reason);
    throw new Error(reason);
  }
  await record('sent', null);
}
