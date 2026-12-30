import { settlementStatementPdf, statementTables, type SettlementStatement } from './settlement-statement';

const LINE = { recipient_type: 'artist', name: 'Златина Цветкова', amount_cents: 4501, currency: 'EUR', status: 'reversal_pending' };
const SALE: SettlementStatement = {
  stripe_payment_intent_id: 'pi_1', status: 'partially_refunded', currency: 'EUR', created_at: new Date('2026-12-30T10:05:00Z'), book_purchase_id: null,
  profile_key: 'social_pilot_45_45_10', profile_version: 2, artist_bps: 4525, fund_bps: 4475, ops_bps: 1000,
  gross_cents: 10001, artist_cents: 4501, fund_cents: 4500, ops_cents: 1000,
  settlement_lines: [LINE, { ...LINE, recipient_type: 'fund', name: null, amount_cents: 5, status: 'pending' }],
  refunds: [{ stripe_refund_id: 're_1', amount_cents: 1000, currency: 'EUR', refund_status: 'succeeded', created_at: null }],
};
const table = (s: SettlementStatement, title: string) => statementTables(s).find((t) => t.title === title);
const pages = (pdf: Buffer) => pdf.toString('latin1').match(/\/Type \/Page\b(?!s)/g)?.length;

describe('Settlement statement', () => {
  it('shows the recorded amounts to the cent', () => {
    expect(table(SALE, 'Summary')!.rows.slice(1)).toEqual([
      ['Payment', 'pi_1'], ['Gross amount', 'EUR 100.01'], ['Split profile', 'social_pilot_45_45_10 (version 2)'],
      ['Status', 'partially refunded'], ['Created', '2026-12-30 10:05 UTC'],
    ]);
    expect(table(SALE, 'Split')!.rows.slice(1)).toEqual([
      ['Artist', '45.25%', 'EUR 45.01'], ['Fund or institution', '44.75%', 'EUR 45.00'], ['Operations', '10.00%', 'EUR 10.00'], ['Total', '', 'EUR 100.01'],
    ]);
    expect(table(SALE, 'Recipients')!.rows.slice(1)).toEqual([
      ['1', 'Златина Цветкова', 'artist', 'EUR 45.01', 'reversal pending'], ['2', '—', 'fund', 'EUR 0.05', 'pending'],
    ]);
    expect(table(SALE, 'Refunds')!.rows.slice(1)).toEqual([['re_1', '—', 'EUR 10.00', 'succeeded']]);
  });

  it('leaves out what does not exist, and calls the author of a book so', () => {
    const book = { ...SALE, book_purchase_id: 3n, settlement_lines: [], refunds: [] };
    expect(statementTables(book).map((t) => t.title)).toEqual(['Summary', 'Split']);
    expect(table(book, 'Split')!.rows[1][0]).toBe('Author');
  });

  it('makes a PDF with the font inside, on more pages when needed', async () => {
    const short = await settlementStatementPdf(SALE);
    expect(short.subarray(0, 5).toString()).toBe('%PDF-');
    expect(short.toString('latin1')).toContain('/FontFile2');
    expect(pages(short)).toBe(1);
    const long = await settlementStatementPdf({ ...SALE, settlement_lines: Array.from({ length: 60 }, () => LINE) });
    expect(pages(long)).toBeGreaterThan(1);
  });
});
