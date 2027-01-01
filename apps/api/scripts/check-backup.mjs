/**
 * Loses a whole installation and gets it back from a backup. Then it stops the database for a while.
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
const person = { email: `backup-${randomUUID().slice(0, 8)}@example.com`, password: randomUUID() };

const failures = [];
const check = (ok, label, detail = '') => { if (!ok) failures.push(label); console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${ok || !detail ? '' : `: ${detail}`}`); };
const compose = (...args) => execFileSync('docker', ['compose', '-f', 'docker-compose.nestjs.yml', ...args], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim();
const backup = (...args) => spawnSync('bash', ['deploy/nestjs/backup.sh', ...args], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const shell = (command) => execFileSync('bash', ['-euo', 'pipefail', '-c', command], { cwd: folder, encoding: 'utf8', maxBuffer: 1e9 }).trim();
const post = (path, body) => fetch(`${SITE}/api/v1/${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(20_000) });
/** The status of a page, and 0 when nobody answers in 20 seconds. */
const status = (path) => fetch(`${SITE}/api/v1/${path}`, { signal: AbortSignal.timeout(20_000) }).then((answer) => answer.status, () => 0);
const until = async (wanted, path, seconds) => {
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await new Promise((next) => { setTimeout(next, 1000); })) if (await status(path) === wanted) return true;
  return false;
};

try {
  check((await post('auth/register', { name: 'Защита', ...person })).status === 201, 'somebody registers');
  const saved = backup('save', join(folder, 'one'));
  check(saved.status === 0, 'a backup', saved.stderr);
  const refused = backup('restore', join(folder, 'one'));
  check(refused.status === 1 && refused.stderr.includes('people'), 'it does not replace an installation with people in it', refused.stderr);
  check((await post('auth/login', person)).status === 200, 'and nothing has changed');

  compose('down', '--volumes');
  const restored = backup('restore', join(folder, 'one'));
  check(restored.status === 0, 'the backup in an empty installation', restored.stderr.slice(-2000));
  console.log(restored.stdout.trim().replace(/^/gm, '     | '));

  const again = backup('save', join(folder, 'two'));
  check(again.status === 0, 'a backup of what came back', again.stderr);
  // The numbers for new rows are higher on purpose.
  const rows = (name) => shell(`gzip -dc ${name}/database.sql.gz | sed 's/ AUTO_INCREMENT=[0-9]*//' > ${name}.sql; wc -l < ${name}.sql`);
  rows('one'); rows('two');
  const difference = spawnSync('diff', ['one.sql', 'two.sql'], { cwd: folder, encoding: 'utf8' });
  check(difference.status === 0, 'every table and every row is the same', difference.stdout.slice(0, 1500));
  const list = (name) => shell(`mkdir ${name}.files && tar -C ${name}.files -xf ${name}/files.tar && cd ${name}.files && find . -type f -print0 | sort -z | xargs -0 sha256sum`);
  const files = list('one');
  check(files.includes('.webp') && files === list('two'), 'every file is the same', files.slice(0, 500));
  const picture = /\.\/arteuction\/(\S+\.webp)/.exec(files)?.[1];
  const shown = await fetch(`${STORAGE}/${picture}`);
  check(shown.ok && shown.headers.get('content-type') === 'image/webp', 'a visitor sees the pictures', `${shown.status} ${shown.headers.get('content-type')} ${picture}`);
  check((await post('auth/login', person)).status === 200, 'the same person signs in');

  check(compose('exec', '-T', 'api', 'printenv', 'SCHEDULER_ENABLED') === 'false', 'the background jobs wait');
  compose('up', '-d', '--wait', 'website');
  check(compose('exec', '-T', 'api', 'printenv', 'SCHEDULER_ENABLED') === 'true', 'and somebody can start them');

  // The database goes away, for an update for example. The API has to say so, stay, and go on.
  const container = () => compose('ps', '-q', 'api');
  const before = container();
  compose('stop', 'mariadb');
  check(await until(503, 'health', 40), 'without its database the API says that it is not well');
  const page = await status('artworks');
  check(page >= 500, 'a page answers with an error and does not wait for ever', String(page));
  compose('start', 'mariadb');
  check(await until(200, 'health', 90), 'it goes on by itself when the database is back');
  check(await status('artworks') === 200, 'and the pages too');
  const restarts = execFileSync('docker', ['inspect', '-f', '{{.RestartCount}}', before], { encoding: 'utf8' }).trim();
  check(container() === before && restarts === '0', 'without a new start', restarts);
} finally {
  rmSync(folder, { recursive: true, force: true });
}
console.log(failures.length ? `\n${failures.length} failed.` : '\nThe backup works.');
process.exitCode = failures.length ? 1 : 0;
