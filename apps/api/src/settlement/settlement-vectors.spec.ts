/**
 * This application and Laravel must divide the same money in the same way, to the cent.
 * Laravel wrote the file and checks it too (tests/Unit/Settlement/SettlementVectorsTest.php).
 */
import { readFileSync } from 'node:fs';
import { CoAuthorSplit } from './co-author-split';
import { Money } from './money';
import { SettlementCalculator } from './settlement-calculator';
import { SplitProfile } from './split-profile';

type Vectors = {
  sales: [profile: string, gross: number, parts: number[]][];
  books: [splitBase: number, parts: number[]][];
  authors: [pool: number, weights: number[], parts: number[]][];
  refunds: [lines: number[], refund: number, parts: number[]][];
};
const vectors: Vectors = JSON.parse(readFileSync('../../tests/Fixtures/settlement-vectors.json', 'utf8'));

const sale = (profile: string, gross: number) => {
  const { artist, fund, ops } = new SettlementCalculator().calculate(Money.fromCents(gross), SplitProfile.fromKey(profile));
  return [artist.cents, fund.cents, ops.cents];
};
const cents = (parts: Money[]) => parts.map((part) => part.cents);

describe('The same amounts as Laravel', () => {
  it('sales', () => {
    expect(vectors.sales.length).toBeGreaterThanOrEqual(400);
    expect(vectors.sales.map(([profile, gross]) => [profile, gross, sale(profile, gross)])).toEqual(vectors.sales);
  });

  it('books', () => {
    expect(vectors.books.map(([base]) => [base, sale('library_80_10_10', base)])).toEqual(vectors.books);
  });

  it('co-authors', () => {
    const split = (pool: number, weights: number[]) => cents(Object.values(CoAuthorSplit.split(Money.fromCents(pool), Object.fromEntries(weights.map((weight, i) => [`author-${i}`, weight])))));
    expect(vectors.authors.map(([pool, weights]) => [pool, weights, split(pool, weights)])).toEqual(vectors.authors);
  });

  it('refunds, divided over the lines of the sale', () => {
    expect(vectors.refunds.map(([lines, refund]) => [lines, refund, cents(Money.fromCents(refund).allocate(lines))])).toEqual(vectors.refunds);
  });
});
