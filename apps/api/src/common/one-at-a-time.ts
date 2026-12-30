import { randomUUID } from 'node:crypto';
import type { PrismaService } from '../prisma.service';

/**
 * Runs `work` unless another process runs it at this moment. Answers whether it ran.
 * The lock frees itself after `seconds`, in case the process stops in the middle.
 */
export async function oneAtATime(prisma: PrismaService, name: string, seconds: number, work: () => Promise<void>): Promise<boolean> {
  const key = `nestjs:${name}`;
  const owner = randomUUID();
  const now = Math.floor(Date.now() / 1000);
  await prisma.cache_locks.deleteMany({ where: { key, expiration: { lte: now } } });
  const { count } = await prisma.cache_locks.createMany({ data: { key, owner, expiration: now + seconds }, skipDuplicates: true });
  if (count === 0) return false;
  try {
    await work();
    return true;
  } finally {
    await prisma.cache_locks.deleteMany({ where: { key, owner } });
  }
}
