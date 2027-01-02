import { Money } from './money';

const sum = (cents: number[]) => cents.reduce((a, b) => a + b, 0);

/**
 * What each line of a sale gives back for one more refund.
 *
 * The refunds of a sale are divided together, so that several small ones take the same as one large one.
 * `before` is what each line has given back already, `refunded` what the buyer got back before.
 */
export function refundParts(lines: number[], before: number[], refunded: number, amount: number): number[] {
  const parts = Money.fromCents(refunded + amount).allocate(lines).map(({ cents }, i) => cents - before[i]!);
  if (parts.every((part) => part >= 0)) return parts;
  // With a few cents more, rounding can give a line less than it has given back already. Nobody gets
  // that cent again, so this refund is divided over what the lines still have.
  const left = lines.map((cents, i) => cents - before[i]!);
  return Money.fromCents(Math.min(amount, sum(left))).allocate(left).map(({ cents }) => cents);
}
