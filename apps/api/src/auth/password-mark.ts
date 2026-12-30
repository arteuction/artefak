import { createHmac } from 'node:crypto';

/** Stands for the stored password in an access token, so that the token stops working when the password changes. It tells nobody the hash. */
export const passwordMark = (hash: string): string =>
  createHmac('sha256', process.env.JWT_SECRET ?? 'change-me-in-production').update(`password-mark\n${hash}`).digest('base64url').slice(0, 22);
