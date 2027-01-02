import { randomUUID } from 'node:crypto';
import { ConflictException } from '@nestjs/common';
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

/** As `oneAtATime`, but waits until the other one is ready. */
export async function inTurn<T>(prisma: PrismaService, name: string, seconds: number, work: () => Promise<T>): Promise<T> {
  let result: T | undefined;
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await new Promise((next) => { setTimeout(next, 150); }))
    if (await oneAtATime(prisma, name, seconds, async () => { result = await work(); })) return result as T;
  throw new ConflictException('The same request is still being processed. Please look at the result in a moment.');
}
