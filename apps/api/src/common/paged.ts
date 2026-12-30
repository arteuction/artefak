import { oneOf, whole } from './input';

export interface PageQuery { page?: number | string; per_page?: number | string }

interface Delegate { findMany(args: any): Promise<any[]>; count(args: any): Promise<number> }

/** One page of a table in the usual shape. `args` are Prisma findMany arguments. */
export async function paged<T = any>(table: Delegate, args: Record<string, unknown>, query: PageQuery = {}) {
  const page    = Math.max(1, Math.floor(Number(query.page)) || 1);
  const perPage = Math.min(100, Math.max(1, Math.floor(Number(query.per_page)) || 25));
  const [data, total] = await Promise.all([
    table.findMany({ ...args, skip: (page - 1) * perPage, take: perPage }),
    table.count({ where: args.where }),
  ]);
  return { data: data as T[], meta: { current_page: page, last_page: Math.max(1, Math.ceil(total / perPage)), per_page: perPage, total } };
}

/** One filter of a query string, checked against the values that the column can have. */
export function filterOf<F extends string, T extends string>(query: Record<string, unknown>, field: F, allowed: readonly T[]): { [K in F]?: T } {
  const value = query[field];
  return (value === undefined || value === '' ? {} : { [field]: oneOf(value, field, allowed) }) as { [K in F]?: T };
}

/** A filter by the number of another row. */
export function idOf<F extends string>(query: Record<string, unknown>, field: F): { [K in F]?: bigint } {
  const value = query[field];
  return (value === undefined || value === '' ? {} : { [field]: BigInt(whole(typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value, field, 1)) }) as { [K in F]?: bigint };
}

/** A filter by one of the 17 goals of the United Nations, whatever the parameter is called. */
export function sdgOf(query: Record<string, unknown>, parameter: string): { sdg_number?: number } {
  const value = query[parameter];
  return value === undefined || value === '' ? {} : { sdg_number: whole(Number(value), parameter, 1, 17) };
}

/** What somebody typed into the search field `q`, or null. */
export const searchText = ({ q }: Record<string, unknown>): string | null => (typeof q === 'string' && q.trim() !== '' ? q.trim().slice(0, 100) : null);

/** A condition for text that contains exactly this. Prisma would leave `%` and `_` as wildcards. */
export const containing = (part: string) => ({ contains: part.replace(/[\\%_]/g, '\\$&') });

/** Keeps the non-empty filters of a query string. */
export function filters(query: Record<string, unknown>, ...fields: string[]): Record<string, string> {
  return Object.fromEntries(fields.filter((f) => typeof query[f] === 'string' && query[f] !== '').map((f) => [f, query[f] as string]));
}
