/**
 * Starts the built API (dist/main.js) and calls it over HTTP. Unit tests mock Swagger and never
 * boot the whole application, so only this catches a server that cannot start or answer.
 *
 *   npm run build && DATABASE_URL=mysql://.../arteuction_test node scripts/smoke-http.mjs
 *
 * Every GET route must answer without a 5xx, as staff and with id 1.
 */
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { PrismaService } = require('../dist/prisma.service.js');
const PORT = process.env.SMOKE_PORT ?? '3987';
const BASE = `http://127.0.0.1:${PORT}`;
const EMAIL = 'smoke@test.invalid';
const failures = [];
const check = (ok, label) => { if (!ok) failures.push(label); console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}`); };

const db = new PrismaService();
const [{ name }] = await db.$queryRaw`SELECT DATABASE() AS name`;
if (name !== 'arteuction_test') throw new Error(`Refusing to write to database "${name}"`);

async function cleanup() {
  await db.auction.deleteMany({ where: { slug: 'smoke-auction' } });
  await db.artworks.deleteMany({ where: { slug: 'smoke-artwork' } });
  const user = await db.user.findUnique({ where: { email: EMAIL } });
  if (!user) return;
  await db.refresh_tokens.deleteMany({ where: { user_id: user.id } });
  await db.admin_audit_log.deleteMany({ where: { actor_id: user.id } });
  await db.user.delete({ where: { id: user.id } });
}

const server = spawn(process.execPath, [fileURLToPath(new URL('../dist/main.js', import.meta.url))], {
  env: { ...process.env, NODE_ENV: 'test', PORT, SCHEDULER_ENABLED: 'false', THROTTLE_LIMIT: '100000', JWT_SECRET: 'smoke-test-only-secret-0123456789abcdef' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let output = '';
for (const stream of [server.stdout, server.stderr]) stream.on('data', (chunk) => { output += chunk; });

const call = (method, path, { body, headers = {} } = {}) => fetch(BASE + path, {
  method,
  headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
  body: body && JSON.stringify(body),
  signal: AbortSignal.timeout(10_000),
});

async function waitUntilReady() {
  for (let i = 0; i < 60; i++) {
    if (server.exitCode !== null) throw new Error('The server exited during startup');
    try { if ((await call('GET', '/api/v1/health')).ok) return; } catch { /* not listening yet */ }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error('The server was not ready after 30 s');
}

try {
  await cleanup();
  await waitUntilReady();
  check(true, 'the server starts and is healthy');

  // Session: register, refresh, and refuse a used refresh token.
  const password = 'smoke-test-password';
  const registered = await call('POST', '/api/v1/auth/register', { body: { name: 'Smoke', email: EMAIL, password } });
  check(registered.status === 201, `register: ${registered.status}`);
  const cookieOf = (res) => (res.headers.getSetCookie()[0] ?? '').split(';')[0];
  const first = cookieOf(registered);
  const refreshed = await call('POST', '/api/v1/auth/refresh', { headers: { cookie: first } });
  check(refreshed.status === 200, `refresh: ${refreshed.status}`);
  const reused = await call('POST', '/api/v1/auth/refresh', { headers: { cookie: first } });
  check(reused.status === 403, `a used refresh token is refused: ${reused.status}`);

  // Back office routes must refuse an ordinary user.
  const spec = await (await call('GET', '/api/docs-json')).json();
  const routes = Object.keys(spec.paths ?? {}).filter((path) => spec.paths[path].get);
  check(routes.length > 100, `${routes.length} GET routes in the OpenAPI document`);
  const { access_token: buyerToken } = await registered.json();
  for (const route of routes.filter((path) => /^\/api\/v1\/(admin|ops)\//.test(path))) {
    const { status } = await call('GET', route.replace(/\{[^}]+\}/g, '1'), { headers: { authorization: `Bearer ${buyerToken}` } });
    if (status !== 403) check(false, `GET ${route} as a buyer: ${status}, expected 403`);
  }

  // Real rows, because BigInt ids fail only when a row is returned.
  const user = await db.user.update({ where: { email: EMAIL }, data: { role: 'admin' } });
  await db.auction.create({ data: { title: 'Smoke', slug: 'smoke-auction', status: 'live', starts_at: new Date(), ends_at: new Date(Date.now() + 864e5) } });
  await db.artworks.create({ data: { user_id: user.id, title: 'Smoke', slug: 'smoke-artwork', medium: 'painting', status: 'draft' } });
  const login = await call('POST', '/api/v1/auth/login', { body: { email: EMAIL, password } });
  const { access_token: token } = await login.json();
  check(Boolean(token), `login: ${login.status}`);

  const auctions = await (await call('GET', '/api/v1/auctions')).text();
  check(/"id":\d+/.test(auctions), 'ids are JSON numbers');

  for (const route of routes) {
    const path = route.replace(/\{[^}]+\}/g, '1');
    let status;
    try { status = (await call('GET', path, { headers: { authorization: `Bearer ${token}` } })).status; } catch (error) { status = error.name; }
    if (!(status < 500)) check(false, `GET ${route}: ${status}`);
  }
  check(true, `called all ${routes.length} GET routes`);
} catch (error) {
  check(false, error.stack);
} finally {
  server.kill();
  await cleanup();
  await db.$disconnect();
}

if (failures.length) {
  console.error(`\n${failures.length} failure(s). Server errors:`);
  console.error(output.split('\n').filter((line) => /error|"level":50|Invalid|Unknown/i.test(line)).slice(0, 80).join('\n').slice(0, 20_000));
}
process.exit(failures.length ? 1 : 0);
