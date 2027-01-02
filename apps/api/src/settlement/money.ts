/**
 * Money value object — integer cents only, currency-tagged, no float arithmetic.
 * Mirrors PHP Money exactly: allocate() uses largest-remainder, earliest-index bias.
 */
export class Money {
  private constructor(
    public readonly cents: number,
    public readonly currency: string,
  ) {}

  static fromCents(cents: number, currency = 'EUR'): Money {
    if (!Number.isInteger(cents)) throw new Error(`cents must be integer, got ${cents}`);
    return new Money(cents, currency);
  }

  plus(other: Money): Money {
    this.assertSame(other);
    return new Money(this.cents + other.cents, this.currency);
  }

  minus(other: Money): Money {
    this.assertSame(other);
    return new Money(this.cents - other.cents, this.currency);
  }

  equals(other: Money): boolean {
    return this.cents === other.cents && this.currency === other.currency;
  }

  isNegative(): boolean {
    return this.cents < 0;
  }

  /**
   * Split into parts proportional to weights, losing no cents.
   * Largest-remainder method; ties break toward earliest index.
   * Parts always sum exactly to this.cents.
   */
  allocate(weights: number[]): Money[] {
    // BigInt: cents * weight can exceed 2^53, and remainders must be compared exactly.
    const total = BigInt(this.cents);
    const w     = weights.map((x) => BigInt(x));
    const sumW  = w.reduce((a, b) => a + b, 0n);
    if (sumW === 0n) return weights.map(() => new Money(0, this.currency));

    const result     = w.map((x) => Number((total * x) / sumW));
    const remainders = w.map((x) => (total * x) % sumW);
    const leftover   = this.cents - result.reduce((a, b) => a + b, 0);

    // Largest remainder first; ties go to the earliest index.
    const order = w.map((_, i) => i).sort((a, b) =>
      remainders[a] === remainders[b] ? a - b : remainders[b] > remainders[a] ? 1 : -1);
    for (let i = 0; i < leftover; i++) result[order[i]]++;

    return result.map((c) => new Money(c, this.currency));
  }

  private assertSame(other: Money): void {
    if (this.currency !== other.currency)
      throw new Error(`Currency mismatch: ${this.currency} vs ${other.currency}`);
  }
}
