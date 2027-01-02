import { NotImplementedException } from '@nestjs/common';

/** For a route that exists but does not work yet: an honest 501 instead of a made-up success. */
export function notImplemented(what: string): never {
  throw new NotImplementedException(`${what} is not available in this application yet.`);
}
