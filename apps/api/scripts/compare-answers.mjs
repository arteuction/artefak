/**
 * Asks both applications the same questions about the same rows and says where the answers differ.
 * It sends only GET requests. Of the database it changes one thing: the tokens for Laravel, which it deletes at the end.
 *
 * Both servers must already run on the throwaway database, for example:
 *   cd public && php -S 127.0.0.1:8100 ../vendor/laravel/framework/src/Illuminate/Foundation/resources/server.php
 *   PORT=3000 node dist/main.js
 * Then, from apps/api and with the same DATABASE_URL and JWT_SECRET as NestJS:
 *   node scripts/compare-answers.mjs [--only=artworks] [--values] [--json=report.json]
 *
 * The answers can contain what only some people may see. Do not publish a report before you have read it.
 */
import { execFileSync } from 'node:child_process';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { PrismaService } = require('../dist/prisma.service.js');
const jwt = require('jsonwebtoken');

const LARAVEL = process.env.LARAVEL_URL ?? 'http://127.0.0.1:8100';
const NEST = process.env.NEST_URL ?? 'http://127.0.0.1:3000';
const ROOT = resolve(fileURLToPath(new URL('.', import.meta.url)), '../../..');
const option = (name) => process.argv.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
const only = option('only'); const values = process.argv.includes('--values');
const secret = process.env.JWT_SECRET;
if (!secret) throw new Error('Set JWT_SECRET to the one of the NestJS server.');

const db = new PrismaService();
const [{ name }] = await db.$queryRaw`SELECT DATABASE() AS name`;
if (name !== 'arteuction_test') throw new Error(`Refusing to work with database "${name}"`);

// ── One example row for every {parameter} ───────────────────────────────────

const PUBLIC_LOT = `('catalogued', 'scheduled', 'active', 'sold')`;
/** The newest row of a table for each parameter. With its id, unless the applications want the slug. */
const EXAMPLES = {
  artwork: `SELECT slug FROM artworks WHERE status = 'listed' AND deleted_at IS NULL ORDER BY id DESC`,
  artLot: `SELECT id FROM art_lots WHERE status IN ${PUBLIC_LOT} ORDER BY id DESC`,
  auction: `SELECT auction_id FROM auction_items i JOIN auctions a ON a.id = i.auction_id WHERE a.status <> 'draft' ORDER BY i.id DESC`,
  item: `SELECT i.id FROM auction_items i JOIN auctions a ON a.id = i.auction_id WHERE a.status <> 'draft' ORDER BY i.id DESC`,
  book: `SELECT id FROM books WHERE status = 'published' ORDER BY id DESC`, category: 'SELECT id FROM book_categories ORDER BY id DESC',
  gallery: 'SELECT id FROM galleries ORDER BY id DESC', venue: 'SELECT id FROM venues ORDER BY id DESC', exhibition: 'SELECT id FROM exhibitions ORDER BY id DESC',
  'artists/{slug}': `SELECT slug FROM artist_profiles WHERE status = 'approved' AND deleted_at IS NULL ORDER BY id DESC`,
  claim: 'SELECT id FROM artwork_sdg_claims ORDER BY id DESC', application: 'SELECT id FROM artist_applications ORDER BY id DESC', user: 'SELECT id FROM users ORDER BY id DESC',
  adminAuditLog: 'SELECT id FROM admin_audit_log ORDER BY id DESC', collection: 'SELECT id FROM collections ORDER BY id DESC', consignment: 'SELECT id FROM consignments ORDER BY id DESC',
  dispute: 'SELECT id FROM disputes ORDER BY id DESC', donation: 'SELECT id FROM donations ORDER BY id DESC', donationRecipient: 'SELECT id FROM donation_recipients ORDER BY id DESC',
  evidence: 'SELECT id FROM evidence ORDER BY id DESC', impactEvent: 'SELECT id FROM impact_events ORDER BY id DESC', impactProject: 'SELECT id FROM impact_projects ORDER BY id DESC',
  institution: 'SELECT slug FROM institutions WHERE deleted_at IS NULL ORDER BY id DESC', ownershipTransfer: 'SELECT id FROM ownership_transfers ORDER BY id DESC', reserve: 'SELECT id FROM reserves ORDER BY id DESC',
  ruleset: 'SELECT id FROM auction_rulesets ORDER BY id DESC', reconciliationRun: 'SELECT id FROM reconciliation_runs ORDER BY id DESC', reconciliationMismatch: 'SELECT id FROM reconciliation_mismatches ORDER BY id DESC',
  'settlements/{id}': 'SELECT id FROM settlements ORDER BY id DESC', 'connected-payouts/{id}': 'SELECT id FROM connected_account_payouts ORDER BY id DESC', 'transfer-outbox/{id}': 'SELECT id FROM transfer_outbox ORDER BY id DESC',
};
const found = new Map();
async function example(uri, parameter) {
  if (parameter === 'year') return new Date().getFullYear();
  const key = Object.keys(EXAMPLES).find((k) => (k.includes('/') ? uri.includes(k) : k === parameter));
  if (!key) return undefined;
  if (!found.has(key)) {
    const [row] = await db.$queryRawUnsafe(`${EXAMPLES[key]} LIMIT 1`).catch(() => []); // a table that does not exist has no example
    found.set(key, row && Object.values(row)[0]);
  }
  return found.get(key);
}
/** The address with real rows in it, or null when the database has no example. */
async function fill(uri) {
  let path = uri;
  for (const [whole, parameter] of uri.matchAll(/\{(\w+)\??\}/g)) {
    const value = await example(uri, parameter);
    if (value === undefined || value === null) return null;
    path = path.replace(whole, encodeURIComponent(String(value)));
  }
  return `/${path}`;
}

// ── Who asks ────────────────────────────────────────────────────────────────

const LABEL = `compare-${randomBytes(4).toString('hex')}`;
const passwordMark = (hash) => createHmac('sha256', secret).update(`password-mark\n${hash}`).digest('base64url').slice(0, 22);
const people = [{ role: 'guest' }];
for (const role of ['buyer', 'artist', 'admin']) {
  const user = await db.user.findFirst({ where: { role, email: { endsWith: '@test.invalid' } }, orderBy: { id: 'desc' } });
  if (!user) continue;
  const plain = randomBytes(20).toString('hex');
  const { id } = await db.personal_access_tokens.create({ data: {
    tokenable_type: 'App\\Models\\User', tokenable_id: user.id, name: LABEL, token: createHash('sha256').update(plain).digest('hex'), abilities: '["*"]', created_at: new Date(), updated_at: new Date(),
  } });
  people.push({ role, laravel: `${id}|${plain}`, nest: jwt.sign({ sub: Number(user.id), email: user.email, role, pwd: passwordMark(user.password) }, secret, { expiresIn: '1h' }) });
}

async function ask(base, path, token) {
  const answer = await fetch(base + path, { headers: { accept: 'application/json', ...(token && { authorization: `Bearer ${token}` }) }, redirect: 'manual' });
  const body = await answer.text();
  try { return { status: answer.status, body: JSON.parse(body) }; } catch { return { status: answer.status, body: answer.headers.get('content-type')?.split(';')[0] ?? null }; }
}

// ── What differs ────────────────────────────────────────────────────────────

const kind = (value) => (value === null ? 'null' : Array.isArray(value) ? 'list' : typeof value);
const DATE = /^\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d/;
/** Both applications keep UTC, so a time without a zone is UTC too. */
const moment = (text) => Date.parse(/(Z|[+-]\d\d:?\d\d)$/.test(text) ? text : `${text.replace(' ', 'T')}Z`);
/** The same moment can be written in several ways. */
const same = (a, b) => a === b || (typeof a === 'string' && typeof b === 'string' && DATE.test(a) && DATE.test(b) && Math.abs(moment(a) - moment(b)) < 1000);

function differences(old, next, path = '', out = []) {
  if (kind(old) !== kind(next)) { out.push([old === null || next === null ? 'empty' : 'type', path || '(whole)', `${kind(old)} → ${kind(next)}`]); return out; }
  if (Array.isArray(old)) {
    if (old.length !== next.length) out.push(['length', path || '(whole)', `${old.length} → ${next.length}`]);
    // The same row in both lists, because the order can differ.
    const pair = old.map((row, i) => [row, row?.id === undefined ? next[i] : next.find((other) => String(other?.id) === String(row.id))]).find(([, other]) => other !== undefined);
    if (pair) differences(pair[0], pair[1], `${path}[]`, out);
  } else if (kind(old) === 'object') {
    for (const key of new Set([...Object.keys(old), ...Object.keys(next)])) {
      const at = path ? `${path}.${key}` : key;
      if (!(key in next)) out.push(['missing', at, '']);
      else if (!(key in old)) out.push(['new', at, '']);
      else differences(old[key], next[key], at, out);
    }
  } else if (!same(old, next)) out.push(['value', path || '(whole)', '']);
  return out;
}

const PAGES = new Set(['current_page', 'first_page_url', 'from', 'last_page', 'last_page_url', 'links', 'next_page_url', 'path', 'page', 'per_page', 'prev_page_url', 'to', 'total', 'meta']);
/** The rows or the object of an answer, how it is wrapped, and what stands beside it. */
function unwrap(body) {
  if (kind(body) !== 'object' || !('data' in body)) return { shape: kind(body), value: body, beside: {} };
  const beside = Object.fromEntries(Object.entries(body).filter(([key]) => key !== 'data' && !PAGES.has(key)));
  if (Array.isArray(body.data)) return { shape: `{data: [], ${'meta' in body ? 'meta' : 'current_page' in body ? 'current_page …' : 'total' in body ? 'total' : 'no pages'}}`, value: body.data, beside };
  if (kind(body.data) === 'object' && Array.isArray(body.data.data)) return { shape: '{data: {data: [], current_page …}}', value: body.data.data, beside };
  return { shape: `{data: ${kind(body.data)}}`, value: body.data, beside };
}
/** First how the answers are wrapped, then what is in them. */
function compare(old, next) {
  const [a, b] = [unwrap(old), unwrap(next)];
  return [...(a.shape === b.shape ? [] : [['shape', `${a.shape} → ${b.shape}`, '']]), ...differences(a.value, b.value), ...differences(a.beside, b.beside, '(beside)')];
}

const report = [];
try {
  // Laravel knows this token only when it works on the same database.
  const known = people.find((person) => person.laravel);
  if (!known) throw new Error('The database has no example people (role buyer, artist or admin with an address @test.invalid).');
  const me = await ask(LARAVEL, '/api/v1/me', known.laravel);
  if (me.status !== 200) throw new Error(`Laravel at ${LARAVEL} does not know a token from this database (${me.status}). It may work on another one.`);
  const itself = await ask(NEST, '/api/v1/me', known.nest);
  if (itself.status !== 200) throw new Error(`NestJS at ${NEST} refuses a token (${itself.status}). Has it the same JWT_SECRET?`);

  const routes = JSON.parse(execFileSync('php', ['artisan', 'route:list', '--path=api/v1', '--method=GET', '--json'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 1e8 }))
    .map(({ uri }) => uri).filter((uri) => uri.startsWith('api/v1/') && (!only || uri.includes(only))).sort();
  for (const uri of routes) {
    const path = await fill(uri);
    if (!path) { report.push({ uri, skipped: 'no example row' }); continue; }
    for (const { role, laravel, nest } of people) {
      const [old, next] = await Promise.all([ask(LARAVEL, path, laravel), ask(NEST, path, nest)]);
      const entry = { uri, path, role, laravel: old.status, nest: next.status, differences: [] };
      if (old.status === 200 && next.status === 200) entry.differences = compare(old.body, next.body).filter(([what]) => values || what !== 'value');
      report.push(entry);
    }
  }
} finally {
  await db.personal_access_tokens.deleteMany({ where: { name: LABEL } });
  await db.$disconnect();
}

const asked = report.filter((entry) => !entry.skipped);
for (const uri of new Set(report.map((entry) => entry.uri))) {
  const entries = report.filter((entry) => entry.uri === uri);
  if (entries[0].skipped) continue;
  const lines = new Map(); // what differs → for whom
  for (const { role, laravel, nest, differences: found } of entries) {
    if (laravel !== nest) lines.set(`answer ${laravel} → ${nest}`, [...(lines.get(`answer ${laravel} → ${nest}`) ?? []), role]);
    for (const [what, at, more] of found) { const line = `${what} ${at}${more && ` (${more})`}`; lines.set(line, [...(lines.get(line) ?? []), role]); }
  }
  if (lines.size > 0) console.log(`\n${uri}`);
  for (const [line, roles] of lines) console.log(`  ${line}  [${roles.length === people.length ? 'everybody' : roles.join(', ')}]`);
}
const skipped = report.filter((entry) => entry.skipped).map((entry) => entry.uri);
const equal = asked.filter((entry) => entry.laravel === entry.nest && entry.differences.length === 0).length;
const onlyShape = asked.filter((entry) => entry.laravel === entry.nest && entry.differences.length > 0 && entry.differences.every(([what]) => what === 'shape')).length;
console.log(`\n${asked.length} questions, ${equal} answered alike, ${onlyShape} alike but wrapped differently, ${asked.length - equal - onlyShape} not. ${skipped.length} routes without an example row: ${skipped.join(', ') || 'none'}`);
if (option('json')) writeFileSync(option('json'), JSON.stringify(report, null, 1));
