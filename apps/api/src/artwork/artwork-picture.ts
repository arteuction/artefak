/** Reads an uploaded picture and makes the copies that the public sees. */
import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import sharp, { type ResizeOptions } from 'sharp';

/** The formats that artists may upload, by the name that sharp gives them. */
export const FORMATS = {
  jpeg: { type: 'image/jpeg', extension: 'jpg' },
  png: { type: 'image/png', extension: 'png' },
  webp: { type: 'image/webp', extension: 'webp' },
  tiff: { type: 'image/tiff', extension: 'tif' },
} as const;

// A file from outside reaches only the decoders of these four formats, whatever it says that it is.
sharp.block({ operation: ['VipsForeignLoad'] });
sharp.unblock({ operation: ['VipsForeignLoadJpeg', 'VipsForeignLoadPng', 'VipsForeignLoadWebp', 'VipsForeignLoadTiff'] });
sharp.cache(false); // every picture is read once

const MAX_PIXELS = 65_000_000; // a small file can hold a huge picture, which needs a lot of memory
const MAX_SECONDS = 30;

const WEBP_SIDE = 16_383; // the largest side of a WebP picture, which a tall picture can pass

/** Same sizes and quality as Laravel. A small picture is not enlarged. */
const COPIES = {
  thumb: { width: 400, height: 400 }, // cut to a square, for lists
  medium: { width: 800, height: WEBP_SIDE, fit: 'inside' },
  large: { width: 1600, height: WEBP_SIDE, fit: 'inside' },
} as const;
export type CopyName = keyof typeof COPIES;

/**
 * The real format of the file, and its WebP copies. Fails when the file is not a whole picture.
 * The copies have no metadata: a photo can say where it was taken.
 */
export async function readPicture(bytes: Buffer): Promise<{ format: keyof typeof FORMATS; copies: Record<CopyName, Buffer> }> {
  const { format, width, height } = await sharp(bytes, { limitInputPixels: false }).metadata(); // reads only the header
  if (!format || !(format in FORMATS)) throw new Error(`Unexpected format ${format}`);
  if (width * height > MAX_PIXELS) throw new TooManyPixels(`This picture has ${Math.ceil((width * height) / 1e6)} million pixels. The most is ${MAX_PIXELS / 1e6} million.`);

  // The whole file is read once. The copies come from a picture that is large enough for each of them.
  const upright = await sharp(bytes, { limitInputPixels: MAX_PIXELS, failOn: 'error' }).timeout({ seconds: MAX_SECONDS }).autoOrient()
    .resize({ width: COPIES.large.width, height: COPIES.thumb.height, fit: 'outside', withoutEnlargement: true })
    .png({ compressionLevel: 1 }).toBuffer();
  const copies: Partial<Record<CopyName, Buffer>> = {};
  for (const [name, size] of Object.entries(COPIES) as [CopyName, ResizeOptions][])
    copies[name] = await sharp(upright).resize({ ...size, withoutEnlargement: true }).webp({ quality: 82 }).toBuffer();
  return { format: format as keyof typeof FORMATS, copies: copies as Record<CopyName, Buffer> };
}

/** Its message is for the artist. */
export class TooManyPixels extends Error {}

/** Where a copy is stored, as in Laravel. A new original gives a new address, so no cache shows the old picture. */
export function copyKey(original: string, name: CopyName): string {
  const version = createHash('sha256').update(original).digest('hex').slice(0, 8);
  return `${posix.dirname(original)}/derivatives/${version}/${name}.webp`;
}
