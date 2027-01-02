/** The image of an artwork from the upload to the public copies: real pictures, the real S3 client, and a small local storage. */
import { BadRequestException, ForbiddenException, NotFoundException, ServiceUnavailableException, UnprocessableEntityException } from '@nestjs/common';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { crc32 } from 'node:zlib';
import sharp from 'sharp';
import { S3Service } from '../s3/s3.service';
import { ArtworkImageService } from './artwork-image.service';
import { copyKey, readPicture } from './artwork-picture';

const OWNER = { id: 10, role: 'artist' };
const picture = (width = 2000, height = 1000) => sharp({ create: { width, height, channels: 3, background: '#a03020' } });
const UPLOAD = '0b0e7a52-6f0d-4a43-9d6e-0f3b7a6c1d11';
const KEY = `quarantine/7/${UPLOAD}`;
const ORIGINAL = `artworks/7/images/${UPLOAD}`;

describe('ArtworkImageService', () => {
  const stored = new Map<string, { bytes: Buffer; type?: string; cache?: string }>();
  const env = { ...process.env };
  let storage: Server;
  let images: ArtworkImageService;
  let row: any;
  let fail: string | null;
  let stall: string | null;

  beforeAll(async () => {
    storage = createServer(async (req, res) => {
      const key = decodeURIComponent(new URL(req.url!, 'http://s').pathname).replace('/bucket/', '');
      if (fail && `${req.method} ${key}`.includes(fail)) return res.writeHead(403).end();
      if (stall && `${req.method} ${key}`.includes(stall)) {
        if (req.method === 'GET') res.writeHead(200, { 'content-length': 1000 }).write('abc');
        return;
      }
      if (req.method === 'PUT') {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk);
        stored.set(key, { bytes: Buffer.concat(chunks), type: req.headers['content-type'], cache: req.headers['cache-control'] });
        return res.writeHead(200, { etag: '"e"' }).end();
      }
      if (req.method === 'DELETE') { stored.delete(key); return res.writeHead(204).end(); }
      const file = stored.get(key);
      if (!file) return res.writeHead(404, { 'content-type': 'application/xml' }).end('<Error><Code>NoSuchKey</Code></Error>');
      return res.writeHead(200, { 'content-length': file.bytes.length }).end(file.bytes);
    });
    await new Promise<void>((ready) => storage.listen(0, '127.0.0.1', ready));
    Object.assign(process.env, {
      AWS_REGION: 'eu-central-1', AWS_S3_BUCKET: 'bucket', AWS_ACCESS_KEY_ID: 'test', AWS_SECRET_ACCESS_KEY: 'test',
      AWS_ENDPOINT_URL: `http://127.0.0.1:${(storage.address() as AddressInfo).port}`, AWS_USE_PATH_STYLE_ENDPOINT: 'true',
    });
  });
  afterAll(async () => {
    process.env = env;
    storage.closeAllConnections();
    await new Promise((closed) => storage.close(closed));
  });

  let forSale = 0;
  beforeEach(() => {
    stored.clear(); forSale = 0;
    fail = stall = null;
    row = { id: 7n, user_id: 10n, primary_image_key: null, primary_image_status: null, image_derivatives: null };
    const prisma = {
      artworks: {
        findUniqueOrThrow: async () => ({ ...row }),
        update: async ({ data }: any) => Object.assign(row, data),
        updateMany: async ({ where, data }: any) => { if (where.primary_image_key === row.primary_image_key) Object.assign(row, data); },
      },
      art_lots: { count: async () => forSale },
      activity_log: { create: async () => undefined }, $queryRaw: async () => [{ ...row }],
      $transaction: async (work: any): Promise<unknown> => work(prisma),
    } as any;
    const artworks = { getEditableArtwork: async (_: string, id: number) => { if (id !== 10) throw new ForbiddenException(); return row; } };
    images = new ArtworkImageService(prisma as any, new S3Service(), artworks as any);
  });
  const refused = (work: Promise<unknown>, type: any = UnprocessableEntityException) => expect(work).rejects.toThrow(type);

  it('an uploaded photo becomes the image, with copies that say nothing about the place', async () => {
    const photo = await picture().withExif({ IFD0: { Copyright: 'x' }, IFD3: { GPSLatitude: '43/1 59/1 0/1', GPSLatitudeRef: 'N' } }).jpeg().toBuffer();
    expect((await sharp(photo).metadata()).exif).toBeDefined();
    const { upload_url, key, expires_in } = await images.presign('sea', OWNER, { content_type: 'image/jpeg', size_bytes: photo.length });
    expect(key).toMatch(/^quarantine\/7\/[0-9a-f-]{36}$/);
    expect(expires_in).toBe(3600);
    expect((await fetch(upload_url, { method: 'PUT', body: new Uint8Array(photo), headers: { 'content-type': 'image/jpeg' } })).status).toBe(200);
    expect(row.primary_image_key).toBeNull(); // the upload alone changes nothing

    const answer = await images.confirm('sea', OWNER, { key });
    const original = `artworks/7/images/${key.split('/')[2]}.jpg`;
    const copies = { thumb: copyKey(original, 'thumb'), medium: copyKey(original, 'medium'), large: copyKey(original, 'large') };
    expect(answer).toEqual({ confirmed: true, status: 'confirmed', image_derivatives: copies });
    expect(row).toMatchObject({ primary_image_key: original, primary_image_status: 'confirmed', image_derivatives: JSON.stringify(copies) });
    expect([...stored.keys()].sort()).toEqual([original, ...Object.values(copies)].sort()); // nothing stays in quarantine/
    expect(stored.get(original)).toMatchObject({ bytes: photo, type: 'image/jpeg', cache: undefined });

    for (const [name, width, height] of [['thumb', 400, 400], ['medium', 800, 400], ['large', 1600, 800]] as const) {
      const copy = stored.get(copies[name])!;
      expect(copy).toMatchObject({ type: 'image/webp', cache: 'public, max-age=31536000, immutable' });
      const read = await sharp(copy.bytes).metadata();
      expect(read).toMatchObject({ format: 'webp', width, height });
      expect(read.exif).toBeUndefined();
    }
    expect(await images.confirm('sea', OWNER, { key })).toEqual(answer); // the first answer was lost
  });

  it('the address is for one type and one size only', async () => {
    const address = async (size: number) => new URL((await images.presign('sea', OWNER, { content_type: 'image/png', size_bytes: size })).upload_url).searchParams;
    const query = await address(1000);
    expect(query.get('X-Amz-SignedHeaders')).toBe('content-length;content-type;host');
    expect([...query.keys()].join()).not.toContain('checksum'); // it would be that of an empty file
    for (const wrong of [
      { content_type: 'image/gif', size_bytes: 10 }, { content_type: 'image/svg+xml', size_bytes: 10 }, { size_bytes: 10 }, { content_type: 'image/png' },
      { content_type: 'image/png', size_bytes: 0 }, { content_type: 'image/png', size_bytes: '10' }, { content_type: 'image/png', size_bytes: 50 * 1024 * 1024 + 1 },
    ]) await refused(images.presign('sea', OWNER, wrong), BadRequestException);
    await refused(images.presign('sea', OWNER, undefined as any), BadRequestException);
  });

  it('the content decides what a file is, not its name or type', async () => {
    const png = await picture(20, 10).png().toBuffer();
    stored.set(KEY, { bytes: png, type: 'text/html' });
    await images.confirm('sea', OWNER, { key: KEY });
    expect(row.primary_image_key).toBe(`${ORIGINAL}.png`);
    expect(stored.get(`${ORIGINAL}.png`)!.type).toBe('image/png');
    expect(await sharp(stored.get(copyKey(`${ORIGINAL}.png`, 'large'))!.bytes).metadata()).toMatchObject({ width: 20, height: 10 }); // not enlarged
  });

  it('what is not a whole picture is refused and deleted, and the artwork keeps its image', async () => {
    const before = { primary_image_key: 'artworks/7/images/old.jpg', primary_image_status: 'confirmed', image_derivatives: '{"thumb":"old.webp"}' };
    Object.assign(row, before);
    const jpeg = await picture().jpeg().toBuffer();
    const files = {
      script: Buffer.from('<?php system($_GET["c"]);'), empty: Buffer.alloc(0), svg: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"/>'),
      gif: await picture(9, 9).gif().toBuffer().catch(() => Buffer.from('GIF89a')), cut: jpeg.subarray(0, jpeg.length / 2),
      header: Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('<script>alert(1)</script>')]),
    };
    for (const [name, bytes] of Object.entries(files)) {
      stored.set(KEY, { bytes });
      await expect(images.confirm('sea', OWNER, { key: KEY }).then(() => name, (e) => e.message)).resolves.toContain('not a JPEG, PNG, WebP or TIFF');
      expect([...stored.keys()]).toEqual([]);
    }
    // A PNG that says it is huge: width and height are bytes 16-23, and the checksum of the header follows them.
    const huge = await picture(9, 9).png().toBuffer();
    huge.writeUInt32BE(65_001, 16);
    huge.writeUInt32BE(1_000, 20);
    huge.writeUInt32BE(crc32(huge.subarray(12, 29)), 29);
    stored.set(KEY, { bytes: huge });
    await expect(images.confirm('sea', OWNER, { key: KEY })).rejects.toThrow('has 66 million pixels. The most is 65 million');
    expect(stored.size).toBe(0);
    expect(row).toMatchObject(before);
  });

  it('a very wide picture still has a square copy', async () => {
    const { copies } = await readPicture(await picture(5000, 500).jpeg().toBuffer());
    expect(await sharp(copies.thumb).metadata()).toMatchObject({ width: 400, height: 400 });
    expect(await sharp(copies.large).metadata()).toMatchObject({ width: 1600, height: 160 });
  });

  it('a very tall picture is accepted, although WebP has a largest side', async () => {
    const { copies } = await readPicture(await picture(200, 20_000).jpeg().toBuffer());
    expect((await sharp(copies.large).metadata()).height).toBe(16_383);
    expect(await sharp(copies.thumb).metadata()).toMatchObject({ width: 200, height: 400 }); // not enlarged
  });

  it('a file that did not arrive, a foreign key and a stranger are refused', async () => {
    await expect(images.confirm('sea', OWNER, { key: KEY })).rejects.toThrow('did not arrive');
    for (const key of [undefined, `quarantine/8/${UPLOAD}`, `artworks/7/images/${UPLOAD}`, `quarantine/7/../8/${UPLOAD}`, `${KEY}/x`, 'quarantine/7/'])
      await refused(images.confirm('sea', OWNER, { key }), BadRequestException);
    for (const work of [images.presign, images.confirm, images.makeCopies, images.originalUrl])
      await refused((work as any).call(images, 'sea', { id: 99, role: 'buyer' }, {}), ForbiddenException);
  });

  it('when the storage fails nothing changes, and the same upload can be confirmed again', async () => {
    stored.set(KEY, { bytes: await picture(50, 50).webp().toBuffer() });
    fail = 'PUT artworks/7/images/derivatives';
    await expect(images.confirm('sea', OWNER, { key: KEY })).rejects.toThrow();
    expect(row.primary_image_key).toBeNull();
    fail = null;
    await images.confirm('sea', OWNER, { key: KEY });
    expect(row.primary_image_key).toBe(`${ORIGINAL}.webp`);
  });

  it.each(['GET quarantine', 'PUT artworks'])('a storage that goes silent (%s) does not stop the next picture', async (silent) => {
    (images as any).s3.waitMs = 300;
    stored.set(KEY, { bytes: await picture(50, 50).webp().toBuffer() });
    stall = silent;
    await refused(images.confirm('sea', OWNER, { key: KEY }), ServiceUnavailableException);
    expect(stored.has(KEY)).toBe(true);
    stall = null;
    (images as any).s3.waitMs = 60_000;
    await images.confirm('sea', OWNER, { key: KEY });
    expect(row.primary_image_key).toBe(`${ORIGINAL}.webp`);
  });

  it('pictures wait for each other, and not too many wait', async () => {
    stored.set(KEY, { bytes: await picture(50, 50).jpeg().toBuffer() });
    const results = await Promise.allSettled(Array.from({ length: 12 }, () => images.confirm('sea', OWNER, { key: KEY })));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(10);
    for (const r of results) if (r.status === 'rejected') expect(r.reason).toBeInstanceOf(ServiceUnavailableException);
    await images.confirm('sea', OWNER, { key: KEY }); // the queue is empty again
  });

  it('copies can be made again, and the original is for the artist', async () => {
    await refused(images.makeCopies('sea', OWNER), NotFoundException);
    await refused(images.originalUrl('sea', OWNER), NotFoundException);
    Object.assign(row, { primary_image_key: 'artworks/7/images/old.jpg', primary_image_status: 'pending' });
    await refused(images.originalUrl('sea', OWNER), NotFoundException);
    row.primary_image_status = 'confirmed';
    await expect(images.makeCopies('sea', OWNER)).rejects.toThrow('not in the storage');
    stored.set('artworks/7/images/old.jpg', { bytes: await picture().jpeg().toBuffer() });
    const { image_derivatives: copies } = await images.makeCopies('sea', OWNER);
    expect(JSON.parse(row.image_derivatives)).toEqual(copies);
    expect(stored.has(copies.thumb)).toBe(true);
    expect((await fetch((await images.originalUrl('sea', OWNER)).url)).status).toBe(200);
  });

  it('a photo that was taken sideways stands upright', async () => {
    const { copies } = await readPicture(await picture(300, 100).withMetadata({ orientation: 6 }).jpeg().toBuffer());
    expect(await sharp(copies.medium).metadata()).toMatchObject({ width: 100, height: 300 });
  });

  it('copies have the addresses of Laravel', () => {
    // php -r 'echo substr(hash("sha256", "artworks/7/images/a.jpg"), 0, 8);'
    expect(copyKey('artworks/7/images/a.jpg', 'thumb')).toBe('artworks/7/images/derivatives/5eb8a0f3/thumb.webp');
  });

  it('without a storage every step says so', async () => {
    delete process.env.AWS_S3_BUCKET;
    const off = new S3Service();
    process.env.AWS_S3_BUCKET = 'bucket';
    for (const work of [off.presignUpload('k', 'image/png', 1), off.presignDownload('k'), off.read('k', 1), off.write('k', Buffer.alloc(1), 'image/png'), off.inspect('k', 1), off.remove('k')])
      await refused(work, ServiceUnavailableException);
  });

  it('a larger file than allowed is not read to the end', async () => {
    stored.set('k', { bytes: Buffer.alloc(3 * 1024 * 1024) });
    await expect(new S3Service().read('k', 2 * 1024 * 1024)).rejects.toThrow('larger than 2 MB');
  });
});
