/** "1234.5" is 123450 cents, without floating point. `null` when the text is not an amount with whole cents. */
export function toCents(text: string): number | null {
    const [, units, fraction = ''] = /^(\d{1,12})(?:[.,](\d{1,2}))?$/.exec(text.trim()) ?? [];
    return units === undefined ? null : Number(units) * 100 + Number(fraction.padEnd(2, '0'));
}
