import { UnprocessableEntityException } from '@nestjs/common';

/** Checks of request values. Each throws 422 with the name of the field. */
const fail = (message: string): never => { throw new UnprocessableEntityException(message); };
const missing = (value: unknown) => value === undefined || value === null || value === '';

export function text(value: unknown, field: string, max: number): string {
  if (typeof value !== 'string' || value.trim() === '' || value.trim().length > max)
    return fail(`${field} is required, with at most ${max} characters.`);
  return value.trim();
}
export const optionalText = (value: unknown, field: string, max: number): string | null =>
  missing(value) ? null : text(value, field, max);

/** The address of a web page. Any other kind, such as `javascript:`, could run in the browser of whoever opens it. */
export function optionalUrl(value: unknown, field: string, max = 500): string | null {
  const typed = optionalText(value, field, max);
  if (typed === null) return null;
  const url = URL.canParse(typed) ? new URL(typed) : null;
  return url && /^https?:$/.test(url.protocol) && url.href.length <= max ? url.href : fail(`${field} must be a web address such as https://example.com.`);
}

export function optionalEmail(value: unknown, field: string, max: number): string | null {
  const address = optionalText(value, field, max);
  return address === null || /^\S+@\S+$/.test(address) ? address : fail(`${field} must be an email address.`);
}

export function whole(value: unknown, field: string, min: number, max = Number.MAX_SAFE_INTEGER): number {
  if (!Number.isSafeInteger(value) || (value as number) < min || (value as number) > max)
    return fail(`${field} must be a whole number from ${min} to ${max}.`);
  return value as number;
}
export const optionalWhole = (value: unknown, field: string, min: number, max?: number): number | null =>
  missing(value) ? null : whole(value, field, min, max);

export function oneOf<T extends string>(value: unknown, field: string, allowed: readonly T[]): T {
  return allowed.includes(value as T) ? (value as T) : fail(`${field} must be one of: ${allowed.join(', ')}.`);
}

export function flag(value: unknown, field: string): boolean {
  return typeof value === 'boolean' ? value : fail(`${field} must be true or false.`);
}

/** A calendar day (YYYY-MM-DD) at midnight UTC. */
export function day(value: unknown, field: string): Date {
  const date = typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? new Date(`${value}T00:00:00Z`) : null;
  return date && !isNaN(date.getTime()) && date.toISOString().startsWith(value as string) ? date : fail(`${field} must be a date (YYYY-MM-DD).`);
}
export const optionalDay = (value: unknown, field: string): Date | null => (missing(value) ? null : day(value, field));

/** A moment in ISO format. Without a time zone it is UTC, as everywhere in the database. */
export function moment(value: unknown, field: string): Date {
  const [, date, time = '00:00', zone = 'Z'] = /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?)(Z|[+-]\d{2}:\d{2})?)?$/.exec(typeof value === 'string' ? value : '') ?? [];
  if (date) day(date, field); // 30 February would become 2 March
  const result = date ? new Date(`${date}T${time}${zone}`) : null;
  // A TIMESTAMP column of MariaDB ends in January 2038.
  return result && !isNaN(result.getTime()) && result.getUTCFullYear() >= 1971 && result.getUTCFullYear() < 2038 ? result : fail(`${field} must be a date and time (YYYY-MM-DDTHH:MM:SSZ).`);
}

/** Only sales in euro can be settled, so another currency is refused before anybody pays. */
export function euro(value: unknown, field = 'currency'): 'EUR' {
  if (value === undefined || value === null || value === 'EUR') return 'EUR';
  throw new UnprocessableEntityException(`${field} must be EUR.`);
}
