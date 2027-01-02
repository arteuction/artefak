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

/** Keeps the non-empty filters of a query string. */
export function filters(query: Record<string, unknown>, ...fields: string[]): Record<string, string> {
  return Object.fromEntries(fields.filter((f) => typeof query[f] === 'string' && query[f] !== '').map((f) => [f, query[f] as string]));
}
