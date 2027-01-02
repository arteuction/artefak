/**
 * Loads the regions, municipalities and places of Bulgaria (NSI EKATTE) into a database that has none. Venues need them.
 *
 *   node dist/commands/load-places.js          in the directory of the API
 *
 * Where places exist it changes nothing. In Laravel this is GeoSeeder, which empties the tables first.
 */
import { readFileSync } from 'node:fs';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma.service';

interface Point { name: string; lat?: number | null; lng?: number | null }
interface Municipality extends Point { code: string; settlements?: (Point & { ekatte: string; type?: string })[] }
export interface Places { regions: (Point & { code: string; municipalities?: Municipality[] })[] }

const LETTERS: Record<string, string> = {
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ж: 'z', з: 'z', и: 'i', й: 'i', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p',
  р: 'r', с: 's', т: 't', у: 'u', ф: 'f', х: 'x', ц: 'c', ч: 'c', ш: 's', щ: 'shh', ъ: 'ie', ь: '', ю: 'iu', я: 'ia',
};
/** The same addresses as Laravel makes, so that a place has one address in every installation. */
export const placeSlug = (name: string) => name.toLowerCase().replaceAll('ьо', 'yo').replace(/[а-я]/g, (letter) => LETTERS[letter] ?? '')
  .replace(/[^a-z0-9\s-]/g, '').replace(/[\s-]+/g, '-').replace(/^-|-$/g, '');

/** Returns how many places there are now, or null when there were some before. */
export async function loadPlaces(tx: Prisma.TransactionClient, { regions }: Places): Promise<number | null> {
  if (await tx.geo_regions.count() > 0) return null;
  const now = new Date();
  const fields = ({ name, lat, lng }: Point, key: string) => ({ name, slug: placeSlug(key), latitude: lat ?? null, longitude: lng ?? null, created_at: now, updated_at: now });
  const ids = (rows: { id: bigint; code: string }[]) => new Map(rows.map(({ id, code }) => [code, id]));

  await tx.geo_regions.createMany({ data: regions.map((region) => ({ ...fields(region, region.name), code: region.code })) });
  const regionId = ids(await tx.geo_regions.findMany({ select: { id: true, code: true } }));

  await tx.geo_municipalities.createMany({ data: regions.flatMap((region) => (region.municipalities ?? []).map((one) => ({
    ...fields(one, `${one.name}-${region.code}`), code: one.code, geo_region_id: regionId.get(region.code)!,
  }))) });
  const municipalityId = ids(await tx.geo_municipalities.findMany({ select: { id: true, code: true } }));

  const places = regions.flatMap((region) => (region.municipalities ?? []).flatMap((one) => (one.settlements ?? []).map((place) => ({
    ...fields(place, `${place.name}-${place.ekatte}`), ekatte: place.ekatte, type: place.type ?? 'village', geo_municipality_id: municipalityId.get(one.code)!,
  }))));
  for (let i = 0; i < places.length; i += 1000) await tx.geo_localities.createMany({ data: places.slice(i, i + 1000) });
  return places.length;
}

async function main(): Promise<void> {
  const prisma = new PrismaService();
  try {
    const places: Places = JSON.parse(readFileSync('data/bg-geo.json', 'utf8'));
    const count = await prisma.$transaction((tx) => loadPlaces(tx, places), { timeout: 60_000 });
    console.log(count === null ? 'There are places already. Nothing was changed.' : `${count} places were loaded.`);
  } finally {
    await prisma.$disconnect();
  }
}

if (/load-places(\.js)?$/.test(process.argv[1] ?? '')) main().catch((error: Error) => { console.error(error.message); process.exitCode = 1; });
