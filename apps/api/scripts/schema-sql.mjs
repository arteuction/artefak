/**
 * The tables of a database as SQL, always in the same order and form.
 *
 * `prisma/migrations/0_laravel_baseline/migration.sql` holds what the Laravel migrations create, so that a new
 * database can be made without PHP. As long as Laravel has migrations of its own, CI compares both.
 *
 *   node scripts/schema-sql.mjs --check   # DATABASE_URL: made by the Laravel migrations only
 *   node scripts/schema-sql.mjs --write   # the same database, after a new Laravel migration
 *   node scripts/schema-sql.mjs           # prints any database, to compare two of them
 *
 * It only reads the database.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import mariadb from 'mariadb';

const FILE = new URL('../prisma/migrations/0_laravel_baseline/migration.sql', import.meta.url);
/** Tables whose rows come from migrations. Laravel reads in `migrations` what it does not have to do again. */
const WITH_ROWS = { migrations: 'id', split_profiles: 'id' };
/** Laravel writes in these by itself, also while it migrates. */
const OF_THE_FRAMEWORK = /^(pulse_\w+|cache|cache_locks|sessions|jobs|job_batches|failed_jobs)$/;
const HEADER = `-- Everything that the Laravel migrations create, made by scripts/schema-sql.mjs. Do not edit by hand.
-- A new database: npx prisma migrate deploy
-- A database that Laravel has made, once before that: npx prisma migrate resolve --applied 0_laravel_baseline
-- (without it deploy stops with P3005).
`;

const { hostname, port, username, password, pathname } = new URL(process.env.DATABASE_URL);
const db = await mariadb.createConnection({
  host: hostname, port: Number(port || 3306), user: decodeURIComponent(username), password: decodeURIComponent(password), database: pathname.slice(1),
  dateStrings: true, bigIntAsNumber: true, timezone: 'Z',
});
const name = (row) => '`' + row + '`';
/** These times say when somebody ran the migrations. */
const value = (column, stored) => (stored !== null && ['created_at', 'updated_at', 'effective_from'].includes(column) ? 'CURRENT_TIMESTAMP' : db.escape(stored));

async function schema() {
  const objects = await db.query('SELECT table_name AS name, table_type AS type FROM information_schema.tables WHERE table_schema = DATABASE() ORDER BY table_name');
  const others = await db.query(`SELECT 'trigger' AS type, trigger_name AS name FROM information_schema.triggers WHERE trigger_schema = DATABASE()
    UNION ALL SELECT routine_type, routine_name FROM information_schema.routines WHERE routine_schema = DATABASE()`);
  const unknown = [...objects.filter(({ type }) => type !== 'BASE TABLE'), ...others];
  if (unknown.length) throw new Error(`This script knows tables only, not: ${unknown.map((one) => `${one.type} ${one.name}`).join(', ')}`);

  const parts = [];
  for (const { name: table } of objects) {
    if (table === '_prisma_migrations') continue;
    if (process.argv.length > 2 && !WITH_ROWS[table] && !OF_THE_FRAMEWORK.test(table) && (await db.query(`SELECT 1 FROM ${name(table)} LIMIT 1`)).length)
      throw new Error(`The table ${table} has rows. If a migration makes them, add it to WITH_ROWS. Otherwise use an empty database.`);
    const [created] = await db.query(`SHOW CREATE TABLE ${name(table)}`);
    parts.push(`${created['Create Table'].replace(/ AUTO_INCREMENT=\d+/, '')};\n`);
  }
  for (const [table, order] of Object.entries(WITH_ROWS)) {
    const rows = (await db.query(`SELECT * FROM ${name(table)} ORDER BY ${name(order)}`)).map((row) => (table === 'migrations' ? { ...row, batch: 1 } : row));
    if (rows.length === 0) continue;
    const columns = Object.keys(rows[0]);
    parts.push(`INSERT INTO ${name(table)} (${columns.map(name).join(', ')}) VALUES\n${rows.map((row) => `  (${columns.map((column) => value(column, row[column])).join(', ')})`).join(',\n')};\n`);
  }
  // A table may point to one that comes later in the alphabet.
  return `SET FOREIGN_KEY_CHECKS = 0;\n\n${parts.join('\n')}\nSET FOREIGN_KEY_CHECKS = 1;\n`;
}

try {
  const now = `${HEADER}\n${await schema()}`;
  if (process.argv.includes('--write')) {
    writeFileSync(FILE, now);
    console.log(`Written: ${now.match(/^CREATE TABLE/gm).length} tables.`);
  } else if (process.argv.includes('--check')) {
    const lines = (text) => text.replaceAll('\r\n', '\n').split('\n');
    const [want, have] = [lines(now), lines(readFileSync(FILE, 'utf8'))];
    const [missing, extra] = [want.filter((line) => !have.includes(line)), have.filter((line) => !want.includes(line))];
    if (want.join('\n') === have.join('\n')) console.log('The baseline is what the Laravel migrations create.');
    else {
      console.error(`The baseline is not what the Laravel migrations create. Run "node scripts/schema-sql.mjs --write" on a database that only Laravel has made.\nOnly in the database:\n${missing.join('\n')}\nOnly in the file:\n${extra.join('\n')}`);
      process.exitCode = 1;
    }
  } else process.stdout.write(now);
} finally {
  await db.end();
}
