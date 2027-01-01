/**
 * Loses a whole installation and gets it back from a backup, puts a backup in place of an installation that is in use, and
 * ends a restore that was interrupted. Then it stops the database for a while.
 * It DELETES the installation of docker-compose.nestjs.yml on this computer, so it starts only with --delete-everything.
 *
 *   docker compose -f docker-compose.nestjs.yml up -d --build --wait website
 *   node apps/api/scripts/check-installation.mjs        makes the rows and the files that have to come back
 *   node apps/api/scripts/check-backup.mjs --delete-everything
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

if (!process.argv.includes('--delete-everything')) {
  console.error('This deletes the installation of docker-compose.nestjs.yml on this computer. Add --delete-everything when that is right.');
  process.exit(2);
}
const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const SITE = 'http://localhost:8080';
const STORAGE = 'http://localhost:9000/arteuction';
const folder = mkdtempSync(join(tmpdir(), 'arteuction-backup-'));

const failures = [];
const check = (ok, label, detail = '') => { if (!ok) failures.push(label); console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${ok || !detail ? '' : `: ${detail}`}`); };
const compose = (...args) => execFileSync('docker', ['compose', '-f', 'docker-compose.nestjs.yml', ...args], { cwd: ROOT, encoding: 'utf8', maxBuffer: 1e8, stdio: ['ignore', 'pipe', 'inherit'] }).trim();
const backup = (...args) => spawnSync('bash', ['deploy/nestjs/backup.sh', ...args], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const post = (path, body) => {
  const ask = () => fetch(`${SITE}/api/v1/${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(20_000) });
  return ask().catch(ask); // the connection that was kept open can be one to a website that has been stopped
};
/** The status of a page, and 0 when nobody answers in 20 seconds. */
const status = (path) => fetch(`${SITE}/api/v1/${path}`, { signal: AbortSignal.timeout(20_000) }).then((answer) => answer.status, () => 0);
const until = async (wanted, path, seconds) => {
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await new Promise((next) => { setTimeout(next, 1000); })) if (await status(path) === wanted) return true;
  return false;
};

/** What is there, read without backup.sh: a sum of every table and of every file. */
const inside = (command) => compose('run', '--rm', '--no-deps', '-T', 'backup', command);
const database = (query) => compose('exec', '-T', 'mariadb', 'sh', '-c', 'exec mariadb -N -u"$MARIADB_USER" -p"$MARIADB_PASSWORD" "$MARIADB_DATABASE" -e "$1"', 'sh', query);
const facts = () => {
  const tables = database("SELECT table_name FROM information_schema.tables WHERE table_schema = DATABASE() AND table_type = 'BASE TABLE' ORDER BY table_name").split(/\s+/);
  return { tables: database(`CHECKSUM TABLE ${tables.map((name) => `\`${name}\``).join(', ')}`), people: Number(database('SELECT COUNT(*) FROM users')), files: inside('cd /data && find . -type f -print0 | sort -z | xargs -0 sha256sum') };
};
const jobsWait = () => compose('exec', '-T', 'api', 'sh', '-c', "tr '\\0' '\\n' < /proc/1/environ").split('\n').includes('SCHEDULER_ENABLED=false');
const signsIn = async (who) => (await post('auth/login', { email: who.email, password: who.password })).status === 200;
const register = async (who) => (await post('auth/register', { name: 'Защита', ...who })).status === 201;
const someone = () => ({ email: `backup-${randomUUID().slice(0, 8)}@example.com`, password: randomUUID() });
const [person, late] = [someone(), someone()];
const one = join(folder, 'one');

try {
  check(await register(person), 'somebody registers');
  compose('stop', 'website', 'api'); // nobody writes meanwhile
  const before = facts();
  check(before.people > 1 && before.files.includes('.webp'), 'there are people and pictures', `${before.people} people`);
  const saved = backup('save', one);
  check(saved.status === 0, 'a backup', saved.stderr);
  compose('up', '-d', '--wait', 'website');
  const refused = backup('restore', one);
  check(refused.status === 1 && refused.stderr.includes(`${before.people} people`), 'it does not replace an installation with people in it', refused.stderr);
  check(await signsIn(person), 'and nothing has changed');

  compose('down', '--volumes');
  const restored = backup('restore', one);
  check(restored.status === 0, 'the backup in an empty installation', restored.stderr.slice(-2000));
  console.log(restored.stdout.trim().replace(/^/gm, '     | '));
  const after = facts();
  check(after.tables === before.tables, 'every table and every row is the same', after.tables.split('\n').filter((line) => !before.tables.includes(line)).join(', '));
  check(after.files === before.files, 'every file is the same');
  const picture = /\.\/arteuction\/(\S+\.webp)/.exec(after.files)?.[1];
  const shown = await fetch(`${STORAGE}/${picture}`);
  check(shown.ok && shown.headers.get('content-type') === 'image/webp', 'a visitor sees the pictures', `${shown.status} ${shown.headers.get('content-type')} ${picture}`);
  check(await signsIn(person), 'the same person signs in');

  check(jobsWait(), 'the background jobs wait');
  compose('up', '-d', '--wait', 'website');
  compose('restart', 'api');
  check(await until(200, 'health', 90) && jobsWait(), 'also after a new start');
  const started = backup('start-jobs');
  check(started.status === 0 && !jobsWait(), 'and somebody can start them', started.stderr);

  check(await until(200, 'health', 90) && await register(late), 'somebody registers after the backup');
  const replaced = backup('restore', one, '--replace');
  check(replaced.status === 0, 'the backup in place of an installation that is in use', replaced.stderr.slice(-2000));
  check(await signsIn(person) && !(await signsIn(late)), 'the people are those of the backup');

  // As if the computer had stopped in the middle of a restore.
  inside('echo restoring > /secrets/state');
  compose('restart', 'api');
  check(!(await until(200, 'health', 15)), 'the API does not start with half of the data');
  check(backup('save', join(folder, 'half')).status === 1 && backup('start-jobs').status === 1, 'nobody can save it or go on with it');
  const repeated = backup('restore', one);
  check(repeated.status === 0 && await signsIn(person), 'the same restore once more puts it right', repeated.stderr.slice(-2000));
  check(backup('start-jobs').status === 0 && await until(200, 'health', 90), 'and everything runs again');

  // The database goes away, for an update for example. The API has to say so, stay, and go on.
  const container = () => compose('ps', '-q', 'api');
  const running = container();
  compose('stop', 'mariadb');
  check(await until(503, 'health', 40), 'without its database the API says that it is not well');
  const page = await status('artworks');
  check(page >= 500, 'a page answers with an error and does not wait for ever', String(page));
  compose('start', 'mariadb');
  check(await until(200, 'health', 90), 'it goes on by itself when the database is back');
  check(await status('artworks') === 200, 'and the pages too');
  const restarts = execFileSync('docker', ['inspect', '-f', '{{.RestartCount}}', running], { encoding: 'utf8' }).trim();
  check(container() === running && restarts === '0', 'without a new start', restarts);
} finally {
  rmSync(folder, { recursive: true, force: true });
}
console.log(failures.length ? `\n${failures.length} failed.` : '\nThe backup works.');
process.exitCode = failures.length ? 1 : 0;
