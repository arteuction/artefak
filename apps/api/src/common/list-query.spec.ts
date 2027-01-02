import { ListQueryPipe, normalizePaging } from './list-query';

it.each([
  [{ page: '0', per_page: '0' }, { page: '1', per_page: '20' }],
  [{ page: '-3', per_page: '5000' }, { page: '1', per_page: '100' }],
  [{ page: 'x', per_page: '1.9' }, { page: '1', per_page: '1' }],
  [{ page: ['2', '3'] }, { page: '1' }],
  [{ page: '1e30' }, { page: '100000' }],
  [{ q: 'sea' }, { q: 'sea' }],
])('an impossible page never reaches the database: %j', (query: Record<string, any>, expected) => {
  normalizePaging(query);
  expect(query).toEqual(expected);
});

it('list filters keep their text and pages become numbers', () => {
  expect(new ListQueryPipe().transform({ page: '2', per_page: '12', medium: 'painting' })).toEqual({ page: 2, perPage: 12, medium: 'painting' });
  expect(new ListQueryPipe().transform()).toEqual({ page: 1, perPage: 20 });
});
