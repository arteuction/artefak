import { Injectable, PipeTransform } from '@nestjs/common';

type Query = Record<string, any>;
const between = (value: unknown, fallback: number, max: number) => Math.min(max, Math.max(1, Math.floor(Number(value)) || fallback));

/** Like Laravel: an impossible page is the first page, never an error. */
export function normalizePaging(query: Query): void {
  if (query.page !== undefined) query.page = String(between(query.page, 1, 100_000));
  if (query.per_page !== undefined) query.per_page = String(between(query.per_page, 20, 100));
}

/** For `@Query()` objects, where every value arrives as text: gives `page` and `perPage` as numbers. */
@Injectable()
export class ListQueryPipe implements PipeTransform {
  transform({ page, per_page, ...filters }: Query = {}) {
    return { ...filters, page: between(page, 1, 100_000), perPage: between(per_page, 20, 100) };
  }
}
