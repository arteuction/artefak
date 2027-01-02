/**
 * Checks an installation from outside, the way a visitor uses it: through the website, the storage and the mailbox.
 * It leaves an account and a draft behind, so use it on an installation for trying out only.
 *
 *   docker compose -f docker-compose.nestjs.yml up -d --build --wait website
 *   node apps/api/scripts/check-installation.mjs
 */
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { deflateSync, crc32 } from 'node:zlib';

const SITE = 'http://localhost:8080';
const STORAGE = 'http://localhost:9000/arteuction';
const MAILBOX = 'http://localhost:8025';
const COMPOSE = fileURLToPath(new URL('../../../docker-compose.nestjs.yml', import.meta.url));
const email = `check-${randomUUID().slice(0, 8)}@example.com`;
const password = randomUUID();

const failures = [];
const check = (ok, label, detail = '') => { if (!ok) failures.push(label); console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${ok || !detail ? '' : `: ${detail}`}`); };
const get = (url, options = {}) => fetch(url, { signal: AbortSignal.timeout(20_000), ...options });
let token;
const api = async (method, path, body) => {
  const response = await get(`${SITE}/api/v1/${path}`, {
    method, headers: { ...(body && { 'content-type': 'application/json' }), ...(token && { authorization: `Bearer ${token}` }) }, body: body && JSON.stringify(body),
  });
  const text = await response.text();
  let json; try { json = JSON.parse(text); } catch { /* not every answer is JSON */ }
  return { status: response.status, json, text: text.slice(0, 300) };
};

/** A plain PNG of 600 × 400 points. */
function png(width = 600, height = 400) {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const [size, sum] = [Buffer.alloc(4), Buffer.alloc(4)];
    size.writeUInt32BE(data.length); sum.writeUInt32BE(crc32(body));
    return Buffer.concat([size, body, sum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0); header.writeUInt32BE(height, 4); header.set([8, 2], 8);
  const rows = Buffer.alloc(height * (1 + width * 3), 0x7f);
  for (let y = 0; y < height; y++) rows[y * (1 + width * 3)] = 0;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', header), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
}

// The website
const start = await get(SITE);
const page = await start.text();
check(start.ok && page.includes('id="marketplace-root"'), 'the start page', String(start.status));
check((await (await get(`${SITE}/auctions/some-auction`)).text()) === page, 'a link to a page inside the website');
const asset = /\/assets\/[^"]+\.js/.exec(page)?.[0];
check((await get(SITE + asset)).headers.get('cache-control')?.includes('immutable'), 'a script of the website stays in the cache', asset);
check((await get(`${SITE}/assets/missing.js`)).status === 404, 'a missing script is a 404');

check((await get(`${SITE}/favicon.svg`)).headers.get('content-type')?.startsWith('image/svg+xml'), 'the icon of the website');
const [now, before] = await Promise.all(['/api/v1/stripe/webhook', '/stripe/webhook'].map((path) => fetch(SITE + path, { method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json' } })));
check(now.status === before.status && await now.text() === await before.text() && now.status >= 400 && ![404, 405].includes(before.status), 'both addresses for events of Stripe reach the API, which refuses one without a signature', `${now.status} ${before.status}`);

// The API and the database, through the website
const health = await api('GET', 'health');
check(health.status === 200, 'the API and its database answer', health.text);
check(Array.isArray((await api('GET', 'artworks')).json?.data), 'the list of artworks');

// An account, and the first admin
const registered = await api('POST', 'auth/register', { name: 'Installation check', email, password });
check(registered.status === 201, 'somebody registers', registered.text);
const command = (...args) => execFileSync('docker', ['compose', '-f', COMPOSE, 'exec', '-T', 'api', 'node', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
let admins = '';
try { admins = command('dist/commands/first-admin.js', email); } catch (error) { admins = String(error.stderr); }
check(admins.includes('is an admin now'), 'the first admin', admins.trim());
const signedIn = await api('POST', 'auth/login', { email, password });
token = signedIn.json?.access_token;
check(signedIn.json?.user?.role === 'admin', 'the admin signs in', signedIn.text);

// A venue needs a place, and an empty database has none by itself
const venue = await api('POST', 'venues', { name: 'Installation check', geo_locality_id: 1 });
check(venue.status === 201, 'a venue in one of the places', venue.text);

// An artwork with an image
const artwork = await api('POST', 'artworks', { title: 'Installation check' });
const id = artwork.json?.data?.id ?? artwork.json?.id;
check(artwork.status === 201 && id, 'an artwork', artwork.text);
const file = png();
const upload = await api('POST', `artworks/${id}/images/presign`, { content_type: 'image/png', size_bytes: file.length });
check(upload.json?.upload_url?.startsWith(STORAGE), 'an address for the upload', upload.text);
if (upload.json?.upload_url) {
  const preflight = await get(upload.json.upload_url, { method: 'OPTIONS', headers: { origin: SITE, 'access-control-request-method': 'PUT', 'access-control-request-headers': 'content-type' } });
  check(preflight.ok && [SITE, '*'].includes(preflight.headers.get('access-control-allow-origin')), 'a browser may upload from the website', String(preflight.status));
  const sent = await get(upload.json.upload_url, { method: 'PUT', headers: { 'content-type': 'image/png', origin: SITE }, body: file });
  check(sent.ok, 'the upload', `${sent.status} ${(await sent.text()).slice(0, 300)}`);
  const confirmed = await api('POST', `artworks/${id}/images/confirm`, { key: upload.json.key });
  const copies = Object.values(confirmed.json?.image_derivatives ?? {});
  check(copies.length > 0, 'the image is checked and copied', confirmed.text);
  for (const key of copies) check((await get(`${STORAGE}/${key}`)).ok, `everybody sees the copy ${key.split('/').at(-1)}`);
  const original = (await api('GET', `artworks/${id}/images/url`)).json?.url;
  check(original && (await get(original)).ok, 'the artist sees the original');
  check(original && (await get(original.split('?')[0])).status === 403, 'nobody else sees the original');
}

// Search engines, and programs that show a link in a message. The artwork is a draft, so they must not see it.
const robots = await get(`${SITE}/robots.txt`);
check((await robots.text()).includes(`Sitemap: ${SITE}/sitemap.xml`) && robots.headers.get('content-type')?.startsWith('text/plain'), 'search engines find the list of pages');
const list = await get(`${SITE}/sitemap.xml`);
check((await list.text()).includes(`<loc>${SITE}/sitemaps/venues-1.xml</loc>`) && list.headers.get('content-type')?.startsWith('application/xml'), 'the list of pages');
const slug = venue.json?.data?.slug ?? venue.json?.slug;
check((await (await get(`${SITE}/sitemaps/venues-1.xml`)).text()).includes(`<loc>${SITE}/metro/${slug}</loc>`), 'the page of the venue is in it');
const messenger = { headers: { 'user-agent': 'WhatsApp/2.23.20.0' } };
check((await (await get(`${SITE}/metro/${slug}`, messenger)).text()).includes('property="og:title" content="Installation check"'), 'a link in a message has a title');
check((await get(`${SITE}/artworks/${id}`, messenger)).status === 404, 'a link to a draft shows nothing');
check((await (await get(`${SITE}/metro/${slug}`)).text()) === page, 'a visitor still gets the website');

// Mail. The registration has sent a message to the same address already, so look for the link itself.
const asked = await api('POST', 'auth/forgot-password', { email });
let link = false;
for (let i = 0; i < 20 && !link; i++) {
  const { messages = [] } = await (await get(`${MAILBOX}/api/v1/search?query=${encodeURIComponent(`to:"${email}"`)}`)).json();
  for (const { ID } of messages) link ||= (await (await get(`${MAILBOX}/api/v1/message/${ID}`)).json()).HTML?.includes(`${SITE}/reset-password#token=`);
  if (!link) await new Promise((next) => { setTimeout(next, 500); });
}
check(asked.status === 200 && link, 'the message with the link for a new password', asked.text);

// The command that looks at a database before the move finds nothing in a new one
let looked = '';
try { looked = command('dist/commands/check-data.js'); } catch (error) { looked = `${error.stdout}${error.stderr}`; }
check(looked.includes('Nothing stands in the way'), 'a look at the data', looked.trim());

console.log(failures.length ? `\n${failures.length} failed.` : '\nThe installation works.');
process.exitCode = failures.length ? 1 : 0;
