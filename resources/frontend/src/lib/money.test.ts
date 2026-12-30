import { describe, expect, it } from 'vitest';
import { toCents } from './money';

describe('toCents', () => {
    it.each([['100', 10_000], ['1234.5', 123_450], ['0,05', 5], [' 19.99 ', 1_999], ['1.15', 115], ['999999999999.99', 99_999_999_999_999]])(
        '%s', (text, cents) => expect(toCents(text)).toBe(cents));
    it.each(['', '-5', '1.005', '1e3', 'abc', '1 000', '1.000,00'])('refuses "%s"', (text) => expect(toCents(text)).toBeNull());
});
