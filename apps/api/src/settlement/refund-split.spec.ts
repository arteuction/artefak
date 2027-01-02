import { refundParts } from './refund-split';

const sum = (cents: number[]) => cents.reduce((a, b) => a + b, 0);

describe('refundParts', () => {
  it('takes one refund in the proportion of the lines', () => {
    expect(refundParts([4500, 4500, 1000], [0, 0, 0], 0, 1000)).toEqual([450, 450, 100]);
  });

  it('gives back no more than the refund when rounding would take a cent from a line again', () => {
    const first = refundParts([45, 45, 10], [0, 0, 0], 0, 5);
    expect(first).toEqual([2, 2, 1]);
    expect(refundParts([45, 45, 10], first, 5, 1)).toEqual([1, 0, 0]);
  });

  it('a cent too much from before is made good with the last refund', () => {
    expect(refundParts([45, 45, 10], [3, 3, 1], 6, 94)).toEqual([42, 42, 9]);
    expect(refundParts([45, 45, 10], [45, 45, 9], 98, 2)).toEqual([0, 0, 1]);
  });

  it('every refund is divided to the cent, and together they are the sale', () => {
    let seed = 7;
    const random = (limit: number) => { seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648; return 1 + (seed % limit); };
    for (let round = 0; round < 400; round++) {
      const gross = random(round % 2 ? 300 : 90_000);
      const artist = Math.trunc((gross * 45) / 100);
      const lines = round % 3 ? [artist, artist, gross - 2 * artist] : [Math.trunc(artist / 3), artist - Math.trunc(artist / 3), artist, gross - 2 * artist];
      let before = lines.map(() => 0);
      while (sum(before) < gross) {
        const left = gross - sum(before);
        const amount = Math.min(left, random(round % 5 ? 12 : gross) + (round % 2 ? 0 : Math.trunc(gross / 20)));
        const parts = refundParts(lines, before, sum(before), amount);
        expect(sum(parts)).toBe(amount);
        expect(parts.every((part) => part >= 0)).toBe(true);
        before = before.map((cents, i) => cents + parts[i]!);
        expect(before.every((cents, i) => cents <= lines[i]!)).toBe(true);
      }
      expect(before).toEqual(lines);
    }
  });
});
