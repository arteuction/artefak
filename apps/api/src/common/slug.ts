import { randomBytes } from 'node:crypto';

/** Lower case words of any alphabet with dashes between them. */
export const slugify = (value: string) =>
  value.normalize('NFKD').toLowerCase().replace(/\p{M}/gu, '').replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '');

/** The address of a new row. The random ending lets two rows have the same title, and nobody can guess it. */
export const freshSlug = (title: string, fallback: string) => `${slugify(title).slice(0, 200) || fallback}-${randomBytes(4).toString('hex')}`;

/** A row is addressed by id, as in Laravel, or by slug, as the website does. */
export const byIdOrSlug = (key: string) => (/^\d{1,18}$/.test(key) ? { id: BigInt(key) } : { slug: key });
