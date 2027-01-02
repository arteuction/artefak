import fastifyCookie from '@fastify/cookie';
import { NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { normalizePaging } from './common/list-query';
import { readOnly } from './common/read-only';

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

/** The scan page and other clients call ArtMetro at its Laravel address. */
export const laravelUrl = (url: string): string => url.replace(/^\/api\/(artifacts|routes)(?=[/?]|$)/, '/api/v1/artmetro/$1');

/** Settings that every running instance needs, whoever starts it. */
export async function configureApp(app: NestFastifyApplication): Promise<void> {
  serializeBigIntAsNumber();
  await app.register(fastifyCookie as any); // the auth controller sets HTTP-only cookies
  if (readOnly()) app.getHttpAdapter().getInstance().addHook('onRequest', async (request: any) => {
    if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method)) throw new ServiceUnavailableException('This instance only reads.');
  });
  app.getHttpAdapter().getInstance().addHook('preValidation', async (request: any) => {
    normalizePaging(request.query ?? {});
    request.body ??= {}; // without a body, the checks of the route name the field that is missing
    // No row has a number of 19 digits, and MariaDB could not even compare it.
    if (Object.values(request.params ?? {}).some((value) => /^\d{19,}$/.test(String(value)))) throw new NotFoundException();
  });
  app.setGlobalPrefix('api/v1');
}
