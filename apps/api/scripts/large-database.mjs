/**
 * Fills an empty throwaway database with as many rows as a busy platform has after some years,
 * and measures how long every GET route of the API needs with them.
 *
 *   DATABASE_URL=mysql://.../arteuction_test node scripts/large-database.mjs fill
 *   npm run build && DATABASE_URL=… node scripts/large-database.mjs measure [--slow=200] [--only=artworks]
 *
 *   DATABASE_URL=… node scripts/large-database.mjs jobs [--slow=2000]
 *
 * `jobs` runs each background job once, without Stripe and without a mail server.
 * `measure` ends with 1 when a route needs longer than --slow milliseconds. A slow one is asked twice more, and the middle time counts.
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { exampleRows } from './lib/example-rows.mjs';
import { tokenFor } from './lib/token.mjs';

const require = createRequire(import.meta.url);
const mariadb = require('mariadb');
const option = (name) => process.argv.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3);

const db = await mariadb.createConnection({ ...connection(process.env.DATABASE_URL), bigIntAsNumber: true, allowPublicKeyRetrieval: true });
function connection(address) {
  const { hostname: host, port, username: user, password, pathname } = new URL(address);
  return { host, port: Number(port || 3306), user, password, database: pathname.slice(1) };
}
const [{ name }] = await db.query('SELECT DATABASE() AS name');
if (name !== 'arteuction_test') throw new Error(`Refusing to work with database "${name}"`);

const ARTISTS = 2000, USERS = 20_000, WORKS = 30_000, AUCTIONS = 400, ITEMS = 16_000, BIDS = 320_000, SALES = 20_000;

async function fill() {
  const [{ users }] = await db.query('SELECT COUNT(*) AS users FROM users');
  if (users) throw new Error('The database is not empty.');
  const [{ place }] = await db.query('SELECT MIN(id) AS place FROM geo_localities');
  if (!place) throw new Error('Load the places first: node dist/commands/load-places.js');
  await db.query(`SET SESSION foreign_key_checks = 0, unique_checks = 0, time_zone = '+00:00'`); // in summer time an hour does not exist
  const word = (n, list) => `ELT(1 + (${n}) % ${list.length}, ${list.map((one) => `'${one}'`).join(', ')})`;
  const ago = (n, minutes) => `(UTC_TIMESTAMP() - INTERVAL (${n}) * ${minutes} MINUTE)`;
  const subject = (n) => word(n, ['Гора', 'Лодка', 'Портрет', 'Morning', 'Harbour', 'Nude', 'City', 'Window', 'Winter', 'Field', 'Bridge']);
  const colour = (n) => word(n, ['blue', 'червена', 'golden', 'тиха', 'black', 'зелена', 'silent']);
  /** One statement for each table: columns and values for the numbers 1 to `rows`. */
  const into = async (table, rows, values) => {
    const start = Date.now();
    await db.query(`INSERT INTO ${table} (${Object.keys(values).join(', ')}) SELECT ${Object.values(values).join(', ')} FROM seq_1_to_${rows} ORDER BY seq`);
    console.log(`${String(rows).padStart(7)} ${table} in ${((Date.now() - start) / 1000).toFixed(1)} s`);
  };
  const cents = '(1000 + (seq * 7919) % 900000)';
  const artist = `(2 + seq % ${ARTISTS})`, buyer = `(${ARTISTS + 2} + (seq * 31) % ${USERS - ARTISTS - 2})`, buyerOf = (n) => `(${ARTISTS + 2} + ((${n}) * 31) % ${USERS - ARTISTS - 2})`;

  await into('users', USERS, { id: 'seq', name: `CONCAT('Person ', seq)`, email: `CONCAT('person-', seq, '@test.invalid')`, role: `IF(seq = 1, 'admin', IF(seq <= ${ARTISTS + 1}, 'artist', 'buyer'))`, password: `'$2y$12$large.database.without.a.real.password.hash........'`, email_verified_at: 'UTC_TIMESTAMP()', created_at: ago('seq', 90), updated_at: 'UTC_TIMESTAMP()' });
  await into('artist_profiles', ARTISTS, { user_id: 'seq + 1', display_name: `CONCAT('Artist ', seq)`, slug: `CONCAT('artist-', seq)`, status: `IF(seq % 20, 'approved', 'pending')`, created_at: ago('seq', 900), updated_at: 'UTC_TIMESTAMP()' });
  await into('artist_applications', ARTISTS, { artist_profile_id: 'seq', created_at: ago('seq', 900), updated_at: 'UTC_TIMESTAMP()' });
  await into('artworks', WORKS, { user_id: artist, title: `CONCAT(${subject('seq')}, ' ', ${colour('seq DIV 11')}, ' ', seq)`, slug: `CONCAT('work-', seq)`, medium: word('seq', ['painting', 'sculpture', 'photography', 'digital', 'mixed']), year_created: '1950 + seq % 76',
    description: `CONCAT('A ', ${colour('seq')}, ' view. ', REPEAT('Oil on canvas, painted from life. ', 12))`, status: word('seq', ['listed', 'listed', 'listed', 'listed', 'listed', 'listed', 'sold', 'in_auction', 'draft', 'archived']), primary_image_key: `CONCAT('artworks/', seq, '/images/x.jpg')`, primary_image_status: `'confirmed'`,
    image_derivatives: `CONCAT('{"thumb":"artworks/', seq, '/thumb.webp","medium":"artworks/', seq, '/medium.webp"}')`, created_at: ago('seq', 60), updated_at: 'UTC_TIMESTAMP()' });
  await into('artwork_revisions', WORKS, { artwork_id: 'seq', version: '1', title: `CONCAT('Work ', seq)`, revised_by: artist, status: `'active'`, created_at: ago('seq', 60), updated_at: 'UTC_TIMESTAMP()' });
  await into('artwork_evidence', WORKS, { artwork_id: '1 + seq % 9000', type: word('seq', ['authenticity', 'provenance', 'condition']), created_at: ago('seq', 60), updated_at: 'UTC_TIMESTAMP()' });
  await into('artwork_sdg_claims', 9000, { artwork_id: 'seq', sdg_number: '1 + seq % 17', rationale: `'Because of it.'`, status: word('seq', ['pending', 'approved', 'rejected']), created_at: ago('seq', 60), updated_at: 'UTC_TIMESTAMP()' });
  await into('condition_reports', 9000, { artwork_id: 'seq', status: `'final'`, created_at: ago('seq', 60), updated_at: 'UTC_TIMESTAMP()' });
  await into('venues', 300, { name: `CONCAT('Venue ', seq)`, slug: `CONCAT('venue-', seq)`, geo_locality_id: `${place} + seq % 250`, created_at: 'UTC_TIMESTAMP()', updated_at: 'UTC_TIMESTAMP()' });
  await into('galleries', 200, { name: `CONCAT('Gallery ', seq)`, slug: `CONCAT('gallery-', seq)`, created_at: 'UTC_TIMESTAMP()', updated_at: 'UTC_TIMESTAMP()' });
  await into('exhibitions', 400, { title: `CONCAT('Exhibition ', seq)`, slug: `CONCAT('exhibition-', seq)`, venue_id: '1 + seq % 300', starts_at: ago('seq', 1440), ends_at: 'UTC_TIMESTAMP() + INTERVAL 30 DAY', created_at: 'UTC_TIMESTAMP()', updated_at: 'UTC_TIMESTAMP()' });
  await into('consignments', 8000, { artwork_id: 'seq', owner_id: artist, consignor_id: artist, gallery_id: '1 + seq % 200', status: word('seq', ['active', 'completed', 'expired']), created_at: ago('seq', 90), updated_at: 'UTC_TIMESTAMP()' });
  await into('art_lots', WORKS, { artwork_id: 'seq', consignor_id: artist, gallery_id: 'IF(seq % 3, NULL, 1 + seq % 200)', sale_mode: `IF(seq <= ${ITEMS}, 'auction', 'sell_now')`, status: `IF(seq <= ${ITEMS}, IF(seq > ${ITEMS - 400}, 'active', IF(seq % 3, 'sold', 'unsold')), ${word('seq', ['active', 'sold', 'approved', 'draft'])})`, starting_bid_cents: '1000', reserve_price_cents: '5000', buy_now_price_cents: cents, published_at: ago('seq', 60), created_at: ago('seq', 60), updated_at: 'UTC_TIMESTAMP()' });
  await into('auctions', AUCTIONS, { title: `CONCAT('Auction ', seq)`, slug: `CONCAT('auction-', seq)`, venue_id: '1 + seq % 300', status: `IF(seq > ${AUCTIONS - 10}, 'live', IF(seq > ${AUCTIONS - 20}, 'published', 'closed'))`, starts_at: ago(`${AUCTIONS} - seq`, 2880), ends_at: `IF(seq > ${AUCTIONS - 20}, UTC_TIMESTAMP() + INTERVAL 7 DAY, ${ago(`${AUCTIONS} - seq`, 2870)})`, created_at: ago(`${AUCTIONS} - seq`, 2900), updated_at: 'UTC_TIMESTAMP()' });
  await into('auction_items', ITEMS, { auction_id: '1 + (seq - 1) DIV 40', art_lot_id: 'seq', lot_number: '1 + (seq - 1) % 40', bid_increment_cents: '500', status: `IF(seq > ${ITEMS - 400}, 'open', IF(seq > ${ITEMS - 800}, 'pending', IF(seq % 3, 'sold', 'passed')))`, fulfillment_status: `IF(seq % 3, IF(seq % 50, 'paid', 'awaiting_payment'), 'none')`, created_at: ago('seq', 60), updated_at: 'UTC_TIMESTAMP()' });
  // One lot that everybody wants: the last one has 5,000 bids.
  await into('bids', BIDS, { auction_item_id: `IF(seq % 64 = 0, ${ITEMS}, 1 + seq % ${ITEMS})`, user_id: buyer, amount_cents: '1000 + seq', status: `'outbid'`, payment_status: `'canceled'`, stripe_payment_intent_id: `CONCAT('pi_large_bid_', seq)`, ip_address: `'192.0.2.1'`, created_at: ago(`${BIDS} - seq`, 5), updated_at: 'UTC_TIMESTAMP()' });
  await db.query(`UPDATE auction_items i JOIN (SELECT auction_item_id, MAX(id) AS top FROM bids GROUP BY auction_item_id) t ON t.auction_item_id = i.id JOIN bids b ON b.id = t.top SET b.status = IF(i.status = 'open', 'accepted', 'won'), b.payment_status = IF(i.status = 'sold', 'captured', 'authorized'), i.winning_bid_id = IF(i.status = 'sold', b.id, NULL), i.winner_user_id = IF(i.status = 'sold', b.user_id, NULL)`);
  await into('reserves', ITEMS, { auction_item_id: 'seq', reserve_price_cents: '5000', highest_bid_cents: '9000', created_at: ago('seq', 60), updated_at: 'UTC_TIMESTAMP()' });
  await into('sell_now_offers', 25_000, { art_lot_id: `${ITEMS + 1} + seq % ${WORKS - ITEMS}`, buyer_id: buyer, gallery_id: 'IF(seq % 3, NULL, 1 + seq % 200)', offered_price_cents: cents, agreed_price_cents: cents, status: word('seq', ['submitted', 'rejected', 'paid', 'closed', 'countered']), stripe_payment_intent_id: `CONCAT('pi_large_', seq)`, created_at: ago('seq', 60), updated_at: 'UTC_TIMESTAMP()' });
  const share = (of) => `(${of} * 45) DIV 100`;
  await into('settlements', SALES, { stripe_payment_intent_id: `CONCAT('pi_large_', seq)`, stripe_event_id: `CONCAT('evt_large_', seq)`, auction_id: `IF(seq % 2, 1 + seq % ${AUCTIONS}, NULL)`, gross_cents: cents, profile_key: `'social_pilot_45_45_10'`, profile_version: '1', artist_bps: '4500', fund_bps: '4500', ops_bps: '1000', artist_cents: share(cents), fund_cents: share(cents), ops_cents: `${cents} - 2 * (${share(cents)})`, status: `'completed'`, created_at: ago('seq', 90), updated_at: 'UTC_TIMESTAMP()' });
  for (const [kind, amount] of [['artist', 'artist_cents'], ['fund', 'fund_cents'], ['ops', 'ops_cents']])
    await db.query(`INSERT INTO settlement_lines (settlement_id, recipient_type, legal_entity_id, user_id, entity_name, amount_cents, status, created_at, updated_at) SELECT id, '${kind}', ${kind === 'artist' ? `2 + id % ${ARTISTS}, 2 + id % ${ARTISTS}, CONCAT('Artist ', id % ${ARTISTS})` : `NULL, NULL, '${kind}'`}, ${amount}, IF(id % 4, 'transferred', 'pending'), created_at, updated_at FROM settlements`);
  await db.query(`INSERT INTO ledger_entries (settlement_id, settlement_line_id, type, amount_cents, idempotency_key, created_at, updated_at) SELECT settlement_id, id, 'credit', amount_cents, CONCAT('settlement:', id, ':credit'), created_at, updated_at FROM settlement_lines`);
  await db.query(`INSERT INTO transfer_outbox (settlement_line_id, stripe_account_id, amount_cents, stripe_idempotency_key, status, created_at, updated_at) SELECT id, 'acct_large', amount_cents, CONCAT('large-', id), IF(id % 40, 'dispatched', 'failed'), created_at, updated_at FROM settlement_lines WHERE recipient_type = 'artist'`);
  await into('refunds', 3000, { stripe_refund_id: `CONCAT('re_large_', seq)`, settlement_id: 'seq', amount_cents: '100', refund_status: `'succeeded'`, created_at: ago('seq', 90), updated_at: 'UTC_TIMESTAMP()' });
  await into('connected_account_payouts', 5000, { stripe_payout_id: `CONCAT('po_large_', seq)`, stripe_account_id: `'acct_large'`, stripe_event_id: `CONCAT('evt_po_', seq)`, amount_cents: cents, currency: `'EUR'`, status: `'paid'`, created_at: ago('seq', 90), updated_at: 'UTC_TIMESTAMP()' });
  await into('auction_fulfillments', 8000, { auction_item_id: 'seq', winner_user_id: buyer, shipping_name: `'x'`, shipping_line1: `'x'`, shipping_city: `'x'`, shipping_postal_code: `'1000'`, shipping_country: `'BG'`, created_at: ago('seq', 90), updated_at: 'UTC_TIMESTAMP()' });
  await into('books', 4000, { owner_id: artist, title: `CONCAT('Book ', ${subject('seq')}, ' ', seq)`, slug: `CONCAT('book-', seq)`, description: `REPEAT('A book about painting. ', 20)`, price_cents: '1200', status: word('seq', ['published', 'published', 'published', 'pending_review']), created_at: ago('seq', 300), updated_at: 'UTC_TIMESTAMP()' });
  await into('book_categories', 40, { slug: `CONCAT('category-', seq)`, name: `CONCAT('Category ', seq)`, created_at: 'UTC_TIMESTAMP()', updated_at: 'UTC_TIMESTAMP()' });
  await into('book_category_book', 4000, { book_id: 'seq', book_category_id: '1 + seq % 40' });
  await into('book_authors', 4000, { book_id: 'seq', author_id: artist, share_bps: '10000' });
  await into('book_purchases', 20_000, { buyer_id: buyer, book_id: '1 + seq % 4000', status: `'paid'`, price_cents: '1200', gross_cents: '1200', split_base_cents: '1200', profile_key: `'library_80_10_10'`, profile_version: '1', author_bps: '8000', fund_bps: '1000', ops_bps: '1000', idempotency_key: `CONCAT('large-', seq)`, created_at: ago('seq', 60), updated_at: 'UTC_TIMESTAMP()' });
  await into('book_entitlements', 4000, { user_id: buyerOf('seq'), book_id: 'seq', book_purchase_id: 'seq', source: `'paid'`, granted_at: 'UTC_TIMESTAMP()' });
  await into('book_reviews', 12_000, { book_id: '1 + seq % 4000', user_id: `${ARTISTS + 2} + seq`, rating: '1 + seq % 5', created_at: ago('seq', 60), updated_at: 'UTC_TIMESTAMP()' });
  await into('donation_recipients', 50, { name: `CONCAT('Recipient ', seq)`, eik: `CONCAT('1000000', seq)`, legal_type: `'ngo'`, eligibility_basis: `'ZKPO_ART31_1'`, deduction_bps: '1000', created_at: 'UTC_TIMESTAMP()', updated_at: 'UTC_TIMESTAMP()' });
  await into('impact_projects', 60, { title: `CONCAT('Project ', seq)`, slug: `CONCAT('project-', seq)`, created_at: 'UTC_TIMESTAMP()', updated_at: 'UTC_TIMESTAMP()' });
  await into('donations', 8000, { donation_recipient_id: '1 + seq % 50', impact_project_id: '1 + seq % 60', donor_id: buyer, art_lot_id: 'seq', donated_cents: '500', eligibility_basis: `'ZKPO_ART31_1'`, deduction_bps: '1000', max_deductible_cents: '500', status: `'confirmed'`, idempotency_key: `CONCAT('large-', seq)`, created_at: ago('seq', 60), updated_at: 'UTC_TIMESTAMP()' });
  await into('impact_events', 20_000, { artwork_sdg_claim_id: '1 + seq % 9000', sdg_number: '1 + seq % 17', metric: word('seq', ['sale_amount_eur', 'donation_amount_eur', 'artworks_sold']), magnitude: '500', idempotency_key: `CONCAT('large-', seq)`, created_at: ago('seq', 60), updated_at: 'UTC_TIMESTAMP()' });
  await into('artmetro_artifacts', 2000, { exhibition_id: '1 + seq % 400', title: `CONCAT('Artifact ', seq)`, qr_token: `CONCAT('large-', seq)`, created_at: 'UTC_TIMESTAMP()', updated_at: 'UTC_TIMESTAMP()' });
  await into('artmetro_artifact_scans', 60_000, { artifact_id: '1 + seq % 2000', scanned_at: ago('seq', 10) });
  await into('artmetro_visits', 60_000, { artifact_id: '1 + seq % 2000', visited_at: ago('seq', 10) });
  await into('activity_log', 250_000, { log_name: `'default'`, description: `'updated'`, subject_type: word('seq', ['ArtLot', 'Artwork', 'Auction', 'User']), subject_id: '1 + seq % 15000', event: `'updated'`, causer_type: `'User'`, causer_id: buyer, attribute_changes: `'{"attributes":{"status":"active"},"old":{"status":"draft"}}'`, created_at: ago('250000 - seq', 5), updated_at: 'UTC_TIMESTAMP()' });
  await into('admin_audit_log', 60_000, { actor_id: '1', subject_type: word('seq', ['ArtLot', 'Artwork', 'User']), subject_id: 'seq', action: `'update'`, payload: `'{}'`, created_at: ago('60000 - seq', 10) });
  await into('domain_events', 60_000, { aggregate_type: `'ArtLot'`, aggregate_id: `1 + seq % ${WORKS}`, event_type: `'lot.updated'`, payload: `'{}'`, idempotency_key: `CONCAT('large-', seq)`, status: `IF(seq % 3000, 'dispatched', 'failed')`, created_at: ago('60000 - seq', 10), updated_at: 'UTC_TIMESTAMP()' });
  await into('webhook_events', 60_000, { stripe_event_id: `CONCAT('evt_large_', seq)`, type: word('seq', ['payment_intent.succeeded', 'checkout.session.completed', 'charge.refunded', 'payment_intent.created']), payload: `CONCAT('{"id":"evt_large_', seq, '","data":{"object":{"id":"pi_large_', seq, '","payment_intent":"pi_large_', seq, '","amount_refunded":100}},"rest":"', REPEAT('x', 2500), '"}')`, status: `'processed'`, created_at: ago('60000 - seq', 10), updated_at: 'UTC_TIMESTAMP()' });
  await into('notification_records', 80_000, { idempotency_key: `CONCAT('large-', seq)`, user_id: buyer, type: `'bid.outbid'`, status: `'sent'`, created_at: ago('80000 - seq', 10), updated_at: 'UTC_TIMESTAMP()' });
  await into('disputes', 3000, { type: `'other'`, description: `'x'`, opened_by: buyer, created_at: ago('seq', 90), updated_at: 'UTC_TIMESTAMP()' });
  await into('evidence', 9000, { subject_type: `'artwork'`, subject_id: 'seq', type: `'document'`, created_at: ago('seq', 90), updated_at: 'UTC_TIMESTAMP()' });
  await into('collections', 2000, { owner_id: buyer, title: `CONCAT('Collection ', seq)`, slug: `CONCAT('collection-', seq)`, created_at: 'UTC_TIMESTAMP()', updated_at: 'UTC_TIMESTAMP()' });
  await into('collection_artworks', 20_000, { collection_id: '1 + seq % 2000', artwork_id: 'seq' });
  await into('institutions', 100, { name: `CONCAT('Institution ', seq)`, slug: `CONCAT('institution-', seq)`, created_at: 'UTC_TIMESTAMP()', updated_at: 'UTC_TIMESTAMP()' });
  await into('institution_artworks', 10_000, { institution_id: '1 + seq % 100', artwork_id: 'seq' });
  await into('ownership_transfers', 10_000, { art_lot_id: 'seq', to_user_id: buyer, transfer_price_cents: cents, transferred_at: 'UTC_TIMESTAMP()', created_at: 'UTC_TIMESTAMP()', updated_at: 'UTC_TIMESTAMP()' });
  await into('reconciliation_runs', 800, { period_start: ago('seq', 1440), period_end: ago('seq', 1440), status: `'matched'`, created_at: ago('seq', 1440), updated_at: 'UTC_TIMESTAMP()' });
  await db.query('ANALYZE TABLE users, artworks, art_lots, auctions, auction_items, bids, sell_now_offers, settlements, settlement_lines, activity_log, domain_events, webhook_events');
}

/** The answers of a route that needs a setting this server does not have, such as the storage of pictures. */
const WITHOUT_SETTINGS = [501, 503];

async function measure() {
  const limit = Number(option('slow') ?? 200);
  const only = option('only');
  const port = 3986;
  const secret = randomBytes(32).toString('hex');
  const server = spawn(process.execPath, [fileURLToPath(new URL('../dist/main.js', import.meta.url))], {
    env: { ...process.env, NODE_ENV: 'test', PORT: String(port), SCHEDULER_ENABLED: 'false', THROTTLE_LIMIT: '1000000', JWT_SECRET: secret }, stdio: 'ignore',
  });
  const base = `http://127.0.0.1:${port}`;
  const slow = [];
  try {
    for (let i = 0; ; i++) {
      try { if ((await fetch(`${base}/api/v1/health`)).ok) break; } catch { /* not listening yet */ }
      if (i > 120 || server.exitCode !== null) throw new Error('The server does not start.');
      await new Promise((next) => { setTimeout(next, 500); });
    }
    const people = [{ role: 'guest' }];
    for (const role of ['buyer', 'artist', 'admin']) {
      const [user] = await db.query('SELECT id, email, role, password FROM users WHERE role = ? ORDER BY id LIMIT 1', [role]);
      people.push({ role, token: tokenFor(user, secret) });
    }
    const spec = await (await fetch(`${base}/api/docs-json`)).json();
    const fillIn = exampleRows(async (sql) => (await db.query(sql))[0]);
    const routes = [...Object.keys(spec.paths).filter((path) => spec.paths[path].get), '/api/v1/artworks?search=Лодка', '/api/v1/artworks?page=900', '/api/v1/auctions?page=15', `/api/v1/auctions/${AUCTIONS}`, `/api/v1/auctions/${AUCTIONS}/items/${ITEMS}/bids`];
    let asked = 0;
    for (const route of routes.filter((one) => !only || one.includes(only))) {
      const path = await fillIn(route);
      if (!path) { console.log(`      no example for ${route}`); continue; }
      for (const { role, token } of people) {
        const times = []; let status = 0; let size = 0;
        for (let i = 0; i < 3; i++) {
          const start = performance.now();
          const answer = await fetch(base + path, { headers: token ? { authorization: `Bearer ${token}` } : {}, signal: AbortSignal.timeout(60_000) });
          size = (await answer.arrayBuffer()).byteLength; status = answer.status;
          times.push(performance.now() - start);
          if (status >= 400 || (i === 0 && times[0] <= limit)) break;
        }
        asked++;
        if (status >= 500 && !WITHOUT_SETTINGS.includes(status)) slow.push({ path, role, status, time: 0, size });
        const time = times.sort((a, b) => a - b)[times.length >> 1];
        if (status < 400 && (time > limit || size > 500_000)) slow.push({ path, role, status, time, size });
      }
    }
    slow.sort((a, b) => b.time - a.time);
    for (const { path, role, status, time, size } of slow) console.log(`${String(Math.round(time)).padStart(6)} ms ${String(Math.round(size / 1024)).padStart(6)} KB  ${status} ${role.padEnd(6)} ${path}`);
    console.log(`${asked} questions, ${slow.length} slower than ${limit} ms, larger than 500 KB or failed`);
    if (slow.length) process.exitCode = 1;
  } finally { server.kill(); }
}

async function jobs() {
  const limit = Number(option('slow') ?? 2000);
  Object.assign(process.env, { NODE_ENV: 'test', SCHEDULER_ENABLED: 'false', STRIPE_SECRET_KEY: '', MAIL_HOST: '', JWT_SECRET: randomBytes(32).toString('hex') });
  const { NestFactory } = require('@nestjs/core');
  const { AppModule } = require('../dist/app.module.js');
  const app = await NestFactory.createApplicationContext(AppModule, { logger: false });
  const services = ['scheduler.service.js', 'operational-alerts.service.js', 'domain-events.service.js', 'nightly-reconciliation.service.js'].flatMap((file) => Object.values(require(`../dist/scheduler/${file}`))).filter((one) => typeof one === 'function' && one.prototype);
  try {
    for (const service of services) {
      for (const method of Object.getOwnPropertyNames(service.prototype)) {
        const job = Reflect.getMetadata('SCHEDULE_CRON_OPTIONS', service.prototype[method] ?? {});
        if (!job) continue;
        const start = performance.now();
        const failed = await app.get(service)[method]().then(() => null, (error) => error);
        const time = performance.now() - start;
        if (failed || time > limit) process.exitCode = 1;
        console.log(`${String(Math.round(time)).padStart(6)} ms  ${job.name}${failed ? ` FAILED: ${failed.message}` : ''}`);
      }
    }
  } finally { await app.close(); }
}

const commands = { fill, measure, jobs };
try {
  const command = commands[process.argv[2]];
  if (!command) throw new Error(`Use one of: ${Object.keys(commands).join(', ')}.`);
  await command();
} catch (error) {
  console.error(error.sqlMessage ?? error.stack);
  process.exitCode = 1;
} finally { await db.end(); }
