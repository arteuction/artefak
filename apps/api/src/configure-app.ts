import fastifyCookie from '@fastify/cookie';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';

/**
 * Prisma returns every id and amount as BigInt, which JSON.stringify refuses to serialize.
 * Laravel sends them as numbers, so we do too. A value beyond 2^53 becomes a string, never a rounded number.
 */
export function serializeBigIntAsNumber(): void {
  (BigInt.prototype as any).toJSON = function (this: bigint) {
    const n = Number(this);
    return Number.isSafeInteger(n) ? n : this.toString();
  };
}

/** Settings that every running instance needs, whoever starts it. */
export async function configureApp(app: NestFastifyApplication): Promise<void> {
  serializeBigIntAsNumber();
  await app.register(fastifyCookie as any); // the auth controller sets HTTP-only cookies
  app.setGlobalPrefix('api/v1');
}
