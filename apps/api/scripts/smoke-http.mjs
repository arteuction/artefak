/**
 * Starts the built API (dist/main.js) and calls it over HTTP. Unit tests mock Swagger and never
 * boot the whole application, so only this catches a server that cannot start or answer.
 *
 *   npm run build && DATABASE_URL=mysql://.../arteuction_test node scripts/smoke-http.mjs
 *
 * Every GET route must answer without a 5xx, as staff and with id 1.
 */
import { spawn } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { PrismaService } = require('../dist/prisma.service.js');
const PORT = process.env.SMOKE_PORT ?? '3987';
const BASE = `http://127.0.0.1:${PORT}`;
const EMAIL = 'smoke@test.invalid';       // becomes an admin and owns the rows
const GALLERY = 'smoke-gallery';
const BUYER = 'smoke-buyer@test.invalid'; // stays an ordinary user
const WEBHOOK_SECRET = 'whsec_smoke_test_only';
const EVENT = 'evt_smoke_test';

/** Write routes that an ordinary user must not reach, as in the Laravel policies. {artwork}: a draft of somebody else; {gallery}: one without staff. */
const FORBIDDEN_WRITES = [
  'POST donation-recipients', 'PATCH donation-recipients/1', 'POST venues', 'PATCH venues/1',
  'POST institutions', 'PATCH institutions/1', 'POST institutions/1/artworks',
  'POST galleries', 'PATCH galleries/{gallery}', 'POST galleries/{gallery}/staff',
  'POST exhibitions', 'POST artist-applications/1/approve', 'POST artist-applications/1/reject',
  'POST impact-events/1/evidence', 'POST evidence/1/verify', 'POST api-clients', 'DELETE api-clients/1', 'POST partners/onboard',
  'POST artworks', 'PATCH artworks/{artwork}', 'POST artworks/{artwork}/submit', 'POST artworks/{artwork}/evidence',
  'POST artworks/{artwork}/sdg-claims', 'POST artworks/{artwork}/revisions', 'POST artworks/{artwork}/images/presign',
  'PATCH artworks/{artwork}/rights', 'GET artworks/{artwork}', 'GET evidence', 'GET api-clients', 'GET domain-events',
  'POST art-lots', 'POST consignments', 'POST auction-items/1/ship', 'POST auction-items/1/confirm-delivery',
  'POST sell-now-offers/1/confirm-delivery', 'POST sell-now-offers/1/close',
  'POST admin/settlement-lines/1/disburse', 'POST ops/transfer-outbox/1/retry', 'POST ops/domain-events/1/retry',
];
const failures = [];
const unavailable = [];
const check = (ok, label) => { if (!ok) failures.push(label); console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}`); };

const db = new PrismaService();
const [{ name }] = await db.$queryRaw`SELECT DATABASE() AS name`;
if (name !== 'arteuction_test') throw new Error(`Refusing to write to database "${name}"`);

async function cleanup() {
  await db.webhook_events.deleteMany({ where: { stripe_event_id: EVENT } });
  await db.auction.deleteMany({ where: { slug: 'smoke-auction' } });
  await db.artworks.deleteMany({ where: { slug: 'smoke-artwork' } });
  await db.galleries.deleteMany({ where: { slug: GALLERY } });
  for (const user of await db.user.findMany({ where: { email: { in: [EMAIL, BUYER] } } })) {
    await db.refresh_tokens.deleteMany({ where: { user_id: user.id } });
    await db.admin_audit_log.deleteMany({ where: { actor_id: user.id } });
    await db.user.delete({ where: { id: user.id } });
  }
}

const start = (extra = {}) => spawn(process.execPath, [fileURLToPath(new URL('../dist/main.js', import.meta.url))], {
  env: { ...process.env, NODE_ENV: 'test', PORT, SCHEDULER_ENABLED: 'false', THROTTLE_LIMIT: '100000', JWT_SECRET: 'smoke-test-only-secret-0123456789abcdef', STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET, ...extra },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let output = '';
const listen = (child) => { for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { output += chunk; }); return child; };
let server = listen(start());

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
  const again = await call('POST', '/api/v1/auth/refresh', { headers: { cookie: first } });
  check(again.status === 200, `a page that lost the answer can refresh again: ${again.status}`);
  await db.$executeRaw`UPDATE refresh_tokens SET revoked_at = revoked_at - INTERVAL 1 MINUTE WHERE revoked_at IS NOT NULL AND user_id IN (SELECT id FROM users WHERE email = ${EMAIL})`;
  const reused = await call('POST', '/api/v1/auth/refresh', { headers: { cookie: first } });
  check(reused.status === 403, `a used refresh token is refused: ${reused.status}`);

  const { access_token: fresh } = await refreshed.json();
  const mail = await call('POST', '/api/v1/auth/send-verification-email', { headers: { authorization: `Bearer ${fresh}` } });
  check(mail.status === (process.env.MAIL_HOST ? 200 : 503) && !(await mail.text()).includes('token'), `the confirmation code is not in the answer: ${mail.status}`);

  // Back office routes must refuse an ordinary user.
  const spec = await (await call('GET', '/api/docs-json')).json();
  const routes = Object.keys(spec.paths ?? {}).filter((path) => spec.paths[path].get);
  check(routes.length > 100, `${routes.length} GET routes in the OpenAPI document`);
  const buyer = await call('POST', '/api/v1/auth/register', { body: { name: 'Buyer', email: BUYER, password } });
  const { access_token: buyerToken } = await buyer.json();
  for (const route of routes.filter((path) => /^\/api\/v1\/(admin|ops)\//.test(path))) {
    const { status } = await call('GET', route.replace(/\{[^}]+\}/g, '1'), { headers: { authorization: `Bearer ${buyerToken}` } });
    if (status !== 403) check(false, `GET ${route} as a buyer: ${status}, expected 403`);
  }

  // Real rows, because BigInt ids fail only when a row is returned.
  const user = await db.user.update({ where: { email: EMAIL }, data: { role: 'admin' } });
  await db.auction.create({ data: { title: 'Smoke', slug: 'smoke-auction', status: 'live', starts_at: new Date(), ends_at: new Date(Date.now() + 864e5) } });
  const gallery = await db.galleries.create({ data: { name: 'Smoke', slug: GALLERY } });
  const artwork = await db.artworks.create({ data: { user_id: user.id, title: 'Smoke', slug: 'smoke-artwork', medium: 'painting', status: 'draft' } });
  for (const entry of FORBIDDEN_WRITES) {
    const [method, path] = entry.replace('{artwork}', artwork.id).replace('{gallery}', gallery.id).split(' ');
    const body = method === 'GET' || method === 'DELETE' ? undefined : { venue_id: 1, artwork_id: Number(artwork.id), sale_mode: 'auction' };
    const { status } = await call(method, `/api/v1/${path}`, { body, headers: { authorization: `Bearer ${buyerToken}` } });
    if (status !== 403) check(false, `${entry} as a buyer: ${status}, expected 403`);
  }
  check((await call('GET', `/api/v1/artworks/${artwork.id}`)).status === 403, 'a guest cannot open a draft');
  check(!(await (await call('GET', '/api/v1/artworks?status=draft')).text()).includes('smoke-artwork'), 'drafts are not listed');

  const login = await call('POST', '/api/v1/auth/login', { body: { email: EMAIL, password } });
  const { access_token: token } = await login.json();
  check(Boolean(token), `login: ${login.status}`);

  const draft = await call('GET', `/api/v1/artworks/${artwork.id}`, { headers: { authorization: `Bearer ${token}` } });
  check(draft.status === 200, `the owner opens the draft: ${draft.status}`);
  const auctions = await (await call('GET', '/api/v1/auctions')).text();
  check(/"id":\d+/.test(auctions), 'ids are JSON numbers');

  // Socket.io without its client: connect to /bids and follow a lot, as the page of a live auction does.
  const answer = await new Promise((done) => {
    const socket = new WebSocket(`${BASE.replace('http', 'ws')}/socket.io/?EIO=4&transport=websocket`);
    const timer = setTimeout(() => done('no answer'), 5000);
    socket.onmessage = ({ data }) => {
      if (data.startsWith('0')) socket.send('40/bids,');
      else if (data.startsWith('40/bids,')) socket.send('42/bids,["subscribe-lot",{"lotId":1}]');
      else if (data.startsWith('42/bids,')) { clearTimeout(timer); socket.close(); done(data); }
    };
    socket.onerror = () => done('refused');
  });
  check(answer === '42/bids,["subscribed",{"lotId":1}]', `a live auction answers: ${answer}`);

  // Stripe signs the bytes of the body, so the server has to keep them. The spaces would be lost if it wrote the JSON again.
  const event = `{ "id": "${EVENT}",  "type": "smoke.test", "created": ${Math.floor(Date.now() / 1000)}, "data": { "object": {} } }`;
  const deliver = (secret) => {
    const time = Math.floor(Date.now() / 1000);
    const signature = `t=${time},v1=${createHmac('sha256', secret).update(`${time}.${event}`).digest('hex')}`;
    return fetch(`${BASE}/api/v1/stripe/webhook`, { method: 'POST', headers: { 'content-type': 'application/json; charset=utf-8', 'stripe-signature': signature }, body: event });
  };
  const forged = await deliver('whsec_somebody_else');
  check(forged.status === 400, `a Stripe event with a wrong signature is refused: ${forged.status}`);
  const delivered = await deliver(WEBHOOK_SECRET);
  const stored = await db.webhook_events.findUnique({ where: { stripe_event_id: EVENT } });
  check(delivered.status === 200 && stored?.status === 'processed' && stored.payload === event, `a signed Stripe event is stored and processed: ${delivered.status} ${stored?.status ?? 'not stored'}`);

  // ArtMetro clients use the Laravel address, and museum viewers run on other sites.
  const label = await call('GET', '/api/artifacts/unknown');
  check(label.status === 404 && (await label.text()).includes('Artifact not found'), 'ArtMetro answers at its Laravel address');
  await db.artworks.update({ where: { id: artwork.id }, data: { status: 'listed' } });
  const manifest = await call('GET', '/api/v1/artworks/smoke-artwork/iiif/manifest', { headers: { origin: 'https://museum.test' } });
  check(manifest.status === 200 && manifest.headers.get('access-control-allow-origin') === '*', `other sites can read the IIIF manifest: ${manifest.status}`);

  for (const path of ['artworks', 'auctions', 'my/artworks']) {
    const list = await call('GET', `/api/v1/${path}?page=0&per_page=-1`, { headers: { authorization: `Bearer ${token}` } });
    check(list.status === 200 && (await list.json()).meta?.current_page === 1, `${path}: an impossible page is the first page: ${list.status}`);
  }

  const callAll = async (kind) => { for (const route of routes) {
    const path = route.replace(/\{[^}]+\}/g, '1');
    let status;
    try { status = (await call('GET', path, { headers: { authorization: `Bearer ${token}` } })).status; } catch (error) { status = error.name; }
    if (status === 501) { if (!kind) unavailable.push(route); continue; } // honest: the route says that it does not work yet
    if (!(status < 500)) check(false, `${kind}GET ${route}: ${status}`);
  } };
  await callAll('');
  const wrong = [];
  for (let i = 0; i < 11; i++) wrong.push((await call('POST', '/api/v1/auth/login', { body: { email: EMAIL, password: 'wrong' } })).status);
  check(wrong[0] === 401 && wrong.at(-1) === 429, `guessing a password is stopped: ${wrong.join(' ')}`);
  const elsewhere = await call('POST', '/api/v1/auth/login', { body: { email: EMAIL, password }, headers: { 'x-forwarded-for': '203.0.113.9' } });
  check(elsewhere.status === 200, `another visitor behind the same proxy can still sign in: ${elsewhere.status}`);

  // The same routes on an instance that only reads: none of them may write, because the database refuses it.
  const stopped = new Promise((done) => { server.once('exit', done); });
  server.kill();
  await stopped;
  server = listen(start({ READ_ONLY: 'true' }));
  await waitUntilReady();
  const refused = await call('POST', '/api/v1/auth/login', { body: { email: EMAIL, password } });
  check(refused.status === 503, `an instance that only reads refuses to sign in: ${refused.status}`);
  await callAll('only reading: ');
  process.env.READ_ONLY = 'true';
  const reader = new PrismaService();
  delete process.env.READ_ONLY;
  const write = await reader.user.updateMany({ where: { email: EMAIL }, data: { name: 'Written' } }).then(() => 'written', (error) => (/read.only/i.test(JSON.stringify(error) + error.message) ? 'refused' : error.message));
  await reader.$disconnect();
  check(write === 'refused', `the database refuses its writes: ${write}`);

  check(true, `called all ${routes.length} GET routes, not implemented: ${unavailable.join(', ') || 'none'}`);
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
