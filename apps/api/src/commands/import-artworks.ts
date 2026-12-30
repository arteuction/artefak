/**
 * Adds many artworks at once from a CSV file (Laravel catalogue:import-csv). Every work starts as a draft.
 *
 *   node dist/commands/import-artworks.js works.csv --dry-run     checks the file and writes nothing
 *   node dist/commands/import-artworks.js works.csv
 *
 * Columns: title, artist_email, and if wanted medium, dimensions, description, year_created, provenance,
 * is_original, edition_number, edition_total, slug. The artist must have an account with the role artist.
 *
 * All rows are saved or none: after a mistake is corrected, the same file can be used again without doubles.
 */
import 'reflect-metadata';
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import type { Prisma } from '@prisma/client';
import { artworkInput, artworkSlug } from '../artwork/artwork-view';
import { loggedCreate } from '../common/activity-log';
import { optionalText } from '../common/input';
import { PrismaService } from '../prisma.service';

const COLUMNS = ['title', 'artist_email', 'medium', 'dimensions', 'description', 'year_created', 'provenance', 'is_original', 'edition_number', 'edition_total', 'slug'];
const YES = ['', 'true', '1', 'yes', 'да'];
const NO = ['false', '0', 'no', 'не'];

/** The rows of a CSV file. A quoted cell may contain the separator, line ends, and "" for a quote. Some versions of Excel separate with semicolons. */
export function parseCsv(text: string): string[][] {
  const separator = /^[^\r\n,]*;/.test(text) ? ';' : ',';
  const cell = new RegExp(`(?:"([^"]*(?:""[^"]*)*)"|([^"${separator}\\r\\n]*))(${separator}|\\r?\\n|$)`, 'y');
  const rows: string[][] = [];
  let row: string[] = [];
  while (cell.lastIndex < text.length) {
    const found = cell.exec(text);
    if (!found) throw new Error(`Row ${rows.length + 1}: a quote is missing or in the wrong place.`);
    row.push((found[1]?.replaceAll('""', '"') ?? found[2]).trim());
    if (found[3] !== separator) { rows.push(row); row = []; }
  }
  if (row.length > 0) rows.push([...row, '']); // the file ends with a separator
  return rows;
}

const number = (value: string | undefined) => (value && /^\d{1,9}$/.test(value) ? Number(value) : value);

export interface ImportResult { works: number; ignored: string[]; errors: string[] }

export async function importArtworks(prisma: PrismaService, text: string, { dryRun = false } = {}): Promise<ImportResult> {
  const [header = [], ...rows] = parseCsv(text.replace(/^\uFEFF/, ''));
  for (const name of ['title', 'artist_email']) if (!header.includes(name)) throw new Error(`The column "${name}" is missing in the first row.`);
  const twice = header.find((name, i) => name !== '' && header.indexOf(name) !== i);
  if (twice) throw new Error(`The column "${twice}" is there twice.`);

  const records = rows
    .map((cells, i) => ({ row: i + 2, cells, get: Object.fromEntries(header.map((name, at) => [name, cells[at]])) as Record<string, string | undefined> }))
    .filter(({ cells }) => cells.some((value) => value !== ''));
  const values = (name: string) => [...new Set(records.map(({ get }) => get[name]).filter((value): value is string => !!value))];
  const artists = new Map((await prisma.user.findMany({ where: { email: { in: values('artist_email') }, role: 'artist' }, select: { id: true, email: true } }))
    .map(({ id, email }) => [email.toLowerCase(), id]));
  const taken = new Set((await prisma.artworks.findMany({ where: { slug: { in: values('slug') } }, select: { slug: true } })).map(({ slug }) => slug));

  const errors: string[] = [];
  const works: Prisma.artworksUncheckedCreateInput[] = [];
  for (const { row, cells, get } of records) {
    try {
      if (cells.length > header.length) throw new Error('there are more cells than columns.');
      const artist = artists.get(get.artist_email?.toLowerCase() ?? '');
      if (!artist) throw new Error(`no artist has the e-mail "${get.artist_email ?? ''}".`);
      const original = (get.is_original ?? '').toLowerCase();
      if (![...YES, ...NO].includes(original)) throw new Error('is_original must be true or false.');
      const { title, ...data } = artworkInput({
        title: get.title ?? '', medium: get.medium, dimensions: get.dimensions, description: get.description, year_created: number(get.year_created),
        is_original: YES.includes(original), edition_number: number(get.edition_number), edition_total: number(get.edition_total),
      }) as Prisma.artworksUncheckedCreateInput;
      const slug = artworkSlug(get.slug, title);
      if (taken.has(slug)) throw new Error(`the slug "${slug}" is already used.`);
      taken.add(slug);
      const now = new Date();
      works.push({ medium: 'other', ...data, title, slug, provenance: optionalText(get.provenance, 'provenance', 255), user_id: artist, status: 'draft', created_at: now, updated_at: now });
    } catch (error) {
      errors.push(`Row ${row}: ${(error as Error).message}`);
    }
  }

  if (!dryRun && errors.length === 0) {
    await prisma.$transaction(async (all) => {
      for (const data of works) await loggedCreate(all, 'artworks', (tx) => tx.artworks.create({ data, select: { id: true } }));
    }, { isolationLevel: 'ReadCommitted', timeout: 600_000 });
  }
  return { works: works.length, ignored: header.filter((name) => name !== '' && !COLUMNS.includes(name)), errors };
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { 'dry-run': { type: 'boolean', default: false } } });
  if (positionals.length !== 1) throw new Error('Usage: node dist/commands/import-artworks.js <file.csv> [--dry-run]');
  let text: string;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(positionals[0])); } catch (error) {
    throw error instanceof TypeError ? new Error('The file is not in UTF-8. In Excel choose "CSV UTF-8".') : error;
  }

  const prisma = new PrismaService();
  try {
    const { works, ignored, errors } = await importArtworks(prisma, text, { dryRun: values['dry-run'] });
    if (ignored.length > 0) console.log(`Ignored columns: ${ignored.join(', ')}`);
    for (const error of errors) console.error(error);
    if (errors.length > 0) throw new Error(`${errors.length} row(s) have a mistake. Nothing was imported.`);
    console.log(values['dry-run'] ? `The file is right. It would import ${works} artwork(s). Nothing was written.` : `Imported ${works} artwork(s) as drafts.`);
  } finally { await prisma.$disconnect(); }
}

if (/import-artworks(\.js)?$/.test(process.argv[1] ?? '')) main().catch((error: Error) => { console.error(error.message); process.exitCode = 1; });
