import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import * as fontkit from 'fontkit';
import PDFDocument from 'pdfkit';
import { moneyText } from '../common/money-text';

export interface SettlementStatement {
  stripe_payment_intent_id: string; status: string; currency: string; created_at: Date | null; book_purchase_id: bigint | null;
  profile_key: string; profile_version: number;
  artist_bps: number; fund_bps: number; ops_bps: number;
  gross_cents: number; artist_cents: number; fund_cents: number; ops_cents: number;
  settlement_lines: { recipient_type: string; name: string | null; amount_cents: number; currency: string; status: string }[];
  refunds: { stripe_refund_id: string; amount_cents: number; currency: string; refund_status: string; created_at: Date | null }[];
}

// The tests run as ES modules, which have no `require`.
const resolve = (typeof require === 'function' ? require : createRequire(join(process.cwd(), 'package.json'))).resolve;

/** Read once and shared by all documents: PDFKit would read a path again for each cell of a table, for seconds. */
const fonts = new Map<string, any>();
function font(name: string) {
  if (!fonts.has(name)) fonts.set(name, fontkit.create(readFileSync(resolve(`dejavu-fonts-ttf/ttf/${name}.ttf`))));
  return fonts.get(name);
}

const MARGIN = 48;
const [DARK, GREY, LINE, SHADE] = ['#0d1117', '#6b7280', '#e5e7eb', '#f3f4f6'];

const when = (date: Date | null) => (date ? `${date.toISOString().slice(0, 16).replace('T', ' ')} UTC` : '—');
const percent = (bps: number) => `${Math.floor(bps / 100)}.${String(bps % 100).padStart(2, '0')}%`;
const words = (value: string) => value.replaceAll('_', ' ');

/** `columns` are shares of the width. `amount` is the column with money, and `total` marks the last row as a sum. */
interface Table { title: string; columns: number[]; rows: string[][]; amount?: number; total?: boolean }

export function statementTables(s: SettlementStatement): Table[] {
  return [
    { title: 'Summary', columns: [0.3, 0.7], rows: [
      ['Field', 'Value'],
      ['Payment', s.stripe_payment_intent_id],
      ['Gross amount', moneyText(s.gross_cents, s.currency)],
      ['Split profile', `${s.profile_key} (version ${s.profile_version})`],
      ['Status', words(s.status)],
      ['Created', when(s.created_at)],
    ] },
    { title: 'Split', columns: [0.5, 0.2, 0.3], amount: 2, total: true, rows: [
      ['Share', 'Percent', 'Amount'],
      [s.book_purchase_id === null ? 'Artist' : 'Author', percent(s.artist_bps), moneyText(s.artist_cents, s.currency)],
      ['Fund or institution', percent(s.fund_bps), moneyText(s.fund_cents, s.currency)],
      ['Operations', percent(s.ops_bps), moneyText(s.ops_cents, s.currency)],
      ['Total', '', moneyText(s.gross_cents, s.currency)],
    ] },
    { title: 'Recipients', columns: [0.08, 0.36, 0.16, 0.2, 0.2], amount: 3, rows: [
      ['#', 'Name', 'Role', 'Amount', 'Status'],
      ...s.settlement_lines.map((l, i) => [String(i + 1), l.name ?? '—', words(l.recipient_type), moneyText(l.amount_cents, l.currency), words(l.status)]),
    ] },
    { title: 'Refunds', columns: [0.38, 0.27, 0.2, 0.15], amount: 2, rows: [
      ['Refund', 'Date', 'Amount', 'Status'],
      ...s.refunds.map((r) => [r.stripe_refund_id, when(r.created_at), moneyText(r.amount_cents, r.currency), words(r.refund_status)]),
    ] },
  ].filter((table) => table.rows.length > 1);
}

/**
 * The statement of one settlement, for accounting. It shows what was recorded and calculates nothing.
 * The font is embedded, because names can be Cyrillic.
 */
export function settlementStatementPdf(s: SettlementStatement, now = new Date()): Promise<Buffer> {
  const doc = new PDFDocument({
    size: 'A4', margins: { top: MARGIN, left: MARGIN, right: MARGIN, bottom: 64 }, bufferPages: true, lang: 'en',
    info: { Title: `Settlement statement ${s.stripe_payment_intent_id}`, Author: 'ARTeuCtion', CreationDate: now },
  });
  doc.registerFont('text', font('DejaVuSans')).registerFont('bold', font('DejaVuSans-Bold'));
  const width = doc.page.width - 2 * MARGIN;

  const section = ({ title, columns, rows, amount, total }: Table) => {
    const last = (row: number) => total === true && row === rows.length - 1;
    if (doc.y + 80 > doc.page.height - doc.page.margins.bottom) doc.addPage(); // no heading alone at the end of a page
    doc.font('bold').fontSize(9).fillColor(GREY).text(title.toUpperCase(), MARGIN, doc.y, { characterSpacing: 0.6 }).moveDown(0.5);
    doc.font('text').fontSize(9).fillColor(DARK).table({
      columnStyles: columns.map((share) => share * width),
      rowStyles: (row) => ({
        border: [last(row) ? 1.2 : 0, 0, 0.5, 0], borderColor: last(row) ? DARK : LINE,
        backgroundColor: row === 0 ? SHADE : undefined, padding: 5,
      }),
      data: rows.map((row, i) => row.map((text, column) => ({
        text, align: { x: column === amount ? 'right' as const : 'left' as const, y: 'top' as const },
        font: { src: i === 0 || last(i) ? 'bold' : 'text', size: 9 },
      }))),
    });
    doc.x = MARGIN;
    doc.moveDown(1.8);
  };

  doc.rect(0, 0, doc.page.width, 84).fill(DARK);
  doc.font('bold').fontSize(16).fillColor('#ffffff').text('ARTeuCtion — Settlement statement', MARGIN, 26);
  doc.font('text').fontSize(8).fillColor('#9ca3af').text(`Reference: ${s.stripe_payment_intent_id}  ·  Generated: ${when(now)}`, MARGIN, 52);
  doc.y = 112;

  for (const table of statementTables(s)) section(table);

  const { start, count } = doc.bufferedPageRange();
  for (let page = start; page < start + count; page++) {
    doc.switchToPage(page);
    doc.page.margins.bottom = 0; // the footer is below the text area
    doc.font('text').fontSize(7).fillColor(GREY).text(
      `From the settlement records of ARTeuCtion. For information only: this is not a tax invoice. Page ${page - start + 1} of ${count}`,
      MARGIN, doc.page.height - 40, { width, lineBreak: false },
    );
  }

  return new Promise((done, fail) => {
    const parts: Buffer[] = [];
    doc.on('data', (part: Buffer) => parts.push(part)).on('end', () => done(Buffer.concat(parts))).on('error', fail);
    doc.end();
  });
}
