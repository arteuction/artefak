/** Cents as text with exact arithmetic, for example "EUR 1500.05". */
export function moneyText(cents: bigint | number, currency: string): string {
  const amount = BigInt(cents);
  return `${currency.toUpperCase()} ${amount / 100n}.${String(amount % 100n).padStart(2, '0')}`;
}
