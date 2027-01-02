import { Injectable, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { flag, oneOf, optionalEmail, optionalText, optionalUrl, text, whole } from '../common/input';
import { filterOf, paged } from '../common/paged';
import { pageUrl } from '../common/public-urls';
import { byIdOrSlug, freshSlug } from '../common/slug';
import { PrismaService } from '../prisma.service';

type Json = Record<string, unknown>;

const TYPES = ['state', 'private', 'commercial', 'metro'] as const;
const VENUE_FIELDS = {
  id: true, name: true, slug: true, type: true, address: true, latitude: true, longitude: true, website: true, description: true,
  is_active: true, created_at: true, geo_localities: { select: { name: true } },
} satisfies Prisma.venuesSelect;

const PAGE_FIELDS = { ...VENUE_FIELDS, phone: true, email: true, opening_hours: true } satisfies Prisma.venuesSelect;

/** Coordinates are not money, so ordinary numbers are fine for them. */
const degrees = (value: Prisma.Decimal | null) => (value === null ? null : Number(value));

function venueView({ latitude, longitude, website, is_active, geo_localities, ...venue }: Prisma.venuesGetPayload<{ select: typeof VENUE_FIELDS }>) {
  return {
    ...venue, city: geo_localities.name, lat: degrees(latitude), lng: degrees(longitude), website_url: website, status: is_active ? 'active' : 'inactive',
  };
}

/** The database stores the opening hours as JSON text, such as {"Mon": "10:00-18:00"}. */
export function hoursOf(stored: string | null): object | null {
  let hours: unknown = null;
  try { hours = JSON.parse(stored ?? 'null'); } catch { /* a text that nobody can read is no opening hours */ }
  return hours && typeof hours === 'object' ? hours : null;
}

/** The page of one venue. */
const venuePage = ({ opening_hours, ...venue }: Prisma.venuesGetPayload<{ select: typeof PAGE_FIELDS }>) => ({ ...venueView(venue), opening_hours: hoursOf(opening_hours) });

const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
/** A short text for each day, in the order of the week. Days without one are left out. */
function hoursText(value: unknown, field: string): string | null {
  if (value === null) return null;
  if (typeof value !== 'object' || Array.isArray(value) || Object.keys(value!).some((name) => !DAYS.includes(name)))
    throw new UnprocessableEntityException(`${field} must have a text for some of: ${DAYS.join(', ')}.`);
  const given = value as Json;
  const hours = DAYS.flatMap((name) => { const typed = optionalText(given[name], `${field}.${name}`, 60); return typed ? [[name, typed]] : []; });
  return hours.length ? JSON.stringify(Object.fromEntries(hours)) : null;
}

@Injectable()
export class VenueService {
  constructor(private readonly prisma: PrismaService) {}

  async listVenues(query: Json = {}) {
    const { data, meta } = await paged<Prisma.venuesGetPayload<{ select: typeof VENUE_FIELDS }>>(this.prisma.venues, {
      where: filterOf(query, 'type', TYPES), select: VENUE_FIELDS, orderBy: [{ name: 'asc' }, { id: 'asc' }],
    }, query);
    return { data: data.map(venueView), meta };
  }

  async getVenue(key: string) {
    const venue = await this.prisma.venues.findFirst({ where: byIdOrSlug(key) });
    if (!venue) throw new NotFoundException(`Venue "${key}" not found`);
    return venue;
  }

  /** The page of a venue, with the exhibitions that are open there now and their artworks. */
  async showVenue(idOrSlug: string) {
    const { id } = await this.getVenue(idOrSlug);
    const now = new Date();
    const today = new Date(now); // an exhibition is open on its last day, and most end dates have no time
    today.setUTCHours(0, 0, 0, 0);
    const open = { venue_id: id, is_active: true, starts_at: { lte: now }, ends_at: { gte: today } };
    const [venue, exhibitions, labels] = await Promise.all([
      this.prisma.venues.findUniqueOrThrow({ where: { id }, select: PAGE_FIELDS }),
      this.prisma.exhibitions.findMany({
        where: open, orderBy: [{ starts_at: 'asc' }, { id: 'asc' }], select: { id: true, title: true, slug: true, description: true, starts_at: true, ends_at: true },
      }),
      this.prisma.artmetro_artifacts.findMany({
        where: { is_active: true, deleted_at: null, exhibitions: open },
        orderBy: [{ exhibition_id: 'asc' }, { sort_order: 'asc' }, { id: 'asc' }], take: 200,
        select: { id: true, sellable_type: true, sellable_id: true, art_lots: { select: { artwork_id: true } } },
      }),
    ]);
    // A label shows the artwork of its lot, or the one that it describes before it is for sale.
    const artworkOf = (label: typeof labels[number]) =>
      label.art_lots?.artwork_id ?? (label.sellable_type === 'App\\Models\\Artwork' ? label.sellable_id : null);
    const artworks = await this.prisma.artworks.findMany({
      where: { id: { in: labels.map(artworkOf).filter((artworkId) => artworkId !== null) }, status: { notIn: ['draft', 'archived'] }, deleted_at: null },
      select: { id: true, title: true, slug: true, medium: true, status: true, primary_image_status: true, users: { select: { id: true, name: true } } },
    });
    return {
      ...venuePage(venue), exhibitions,
      artworks: labels.flatMap((label) => {
        const artwork = artworks.find((candidate) => candidate.id === artworkOf(label));
        if (!artwork) return [];
        const { users: artist, status, primary_image_status: image, ...shown } = artwork;
        return [{
          id: label.id, artwork: { ...shown, artist }, location_label: null,
          iiif_manifest_url: status === 'listed' && image === 'confirmed' ? pageUrl(`/api/v1/artworks/${artwork.slug}/iiif/manifest`) : null,
        }];
      }),
    };
  }

  async createVenue(dto: Json) {
    const name = text(dto?.name, 'name', 200);
    const type = dto.type == null || dto.type === '' ? 'private' : oneOf(dto.type, 'type', TYPES);
    const geo_locality_id = await this.locality(dto.geo_locality_id);
    const fields = venueFields(dto);
    const now = new Date();
    return venuePage(await this.prisma.venues.create({
      data: { ...fields, name, type, geo_locality_id, slug: freshSlug(name, 'venue'), created_at: now, updated_at: now }, select: PAGE_FIELDS,
    }));
  }

  private async locality(given: unknown): Promise<bigint> {
    const id = BigInt(whole(given, 'geo_locality_id', 1));
    if (!await this.prisma.geo_localities.findUnique({ where: { id }, select: { id: true } })) throw new UnprocessableEntityException('geo_locality_id: this place does not exist.');
    return id;
  }

  async updateVenue(key: string, dto: Json) {
    const data = {
      ...venueFields(dto), ...(dto?.name !== undefined && { name: text(dto.name, 'name', 200) }), ...(dto?.type !== undefined && { type: oneOf(dto.type, 'type', TYPES) }),
      ...(dto?.geo_locality_id !== undefined && { geo_locality_id: await this.locality(dto.geo_locality_id) }),
    };
    const { id } = await this.getVenue(key);
    return venuePage(await this.prisma.venues.update({ where: { id }, data: { ...data, updated_at: new Date() }, select: PAGE_FIELDS }));
  }

  /** The open venues that have a place on the map. */
  async getVenueMap() {
    const venues = await this.prisma.venues.findMany({
      where: { is_active: true, latitude: { not: null }, longitude: { not: null } }, orderBy: [{ name: 'asc' }, { id: 'asc' }],
      select: { id: true, name: true, slug: true, address: true, latitude: true, longitude: true },
    });
    return venues.map(({ latitude, longitude, ...venue }) => ({ ...venue, lat: degrees(latitude), lng: degrees(longitude) }));
  }
}

/** Only these fields, one by one: Prisma would also write to the galleries and auctions of a venue if it were given the whole request. */
function venueFields(dto: Json = {}) {
  const data: Partial<Pick<Prisma.venuesUncheckedCreateInput, 'address' | 'phone' | 'email' | 'website' | 'description' | 'opening_hours' | 'is_active' | 'latitude' | 'longitude'>> = {};
  const set = <K extends keyof typeof data>(field: K, read: (value: unknown, name: string) => (typeof data)[K]) => {
    if (dto?.[field] !== undefined) data[field] = read(dto[field], field);
  };
  set('address', (v, f) => optionalText(v, f, 255));
  set('phone', (v, f) => optionalText(v, f, 30));
  set('email', (v, f) => optionalEmail(v, f, 120));
  set('website', (v, f) => optionalUrl(v, f, 255));
  set('description', (v, f) => optionalText(v, f, 5000));
  set('opening_hours', hoursText);
  set('is_active', flag);
  set('latitude', (v, f) => optionalDegrees(v, f, 90));
  set('longitude', (v, f) => optionalDegrees(v, f, 180));
  return data;
}

function optionalDegrees(value: unknown, field: string, most: number): number | null {
  if (value === null || value === '') return null;
  if (typeof value !== 'number' || !(Math.abs(value) <= most)) throw new UnprocessableEntityException(`${field} must be a number from -${most} to ${most}.`);
  return value;
}
