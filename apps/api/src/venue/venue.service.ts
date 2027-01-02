import { Injectable, NotFoundException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { pageUrl } from '../common/public-urls';
import { PrismaService } from '../prisma.service';

const VENUE_FIELDS = {
  id: true, name: true, slug: true, type: true, address: true, latitude: true, longitude: true, website: true, description: true,
  is_active: true, created_at: true, geo_localities: { select: { name: true } },
} satisfies Prisma.venuesSelect;

/** Coordinates are not money, so ordinary numbers are fine for them. */
const degrees = (value: Prisma.Decimal | null) => (value === null ? null : Number(value));

function venueView({ latitude, longitude, website, is_active, geo_localities, ...venue }: Prisma.venuesGetPayload<{ select: typeof VENUE_FIELDS }>) {
  return {
    ...venue, city: geo_localities.name, lat: degrees(latitude), lng: degrees(longitude), website_url: website, status: is_active ? 'active' : 'inactive',
  };
}

@Injectable()
export class VenueService {
  constructor(private readonly prisma: PrismaService) {}

  async listVenues(page = 1, perPage = 20) {
    const skip = (page - 1) * perPage;
    const [data, total] = await this.prisma.$transaction([
      this.prisma.venues.findMany({
        select: VENUE_FIELDS,
        orderBy: [{ name: 'asc' }],
        skip,
        take: perPage,
      }),
      this.prisma.venues.count(),
    ]);
    return {
      data: data.map(venueView),
      meta: {
        current_page: page,
        last_page: Math.max(1, Math.ceil(Number(total) / perPage)),
        per_page: perPage,
        total: Number(total),
      },
    };
  }

  async getVenue(idOrSlug: string) {
    const venue = /^\d+$/.test(idOrSlug)
      ? await this.prisma.venues.findFirst({ where: { id: BigInt(idOrSlug) } })
      : await this.prisma.venues.findFirst({ where: { slug: idOrSlug } });

    if (!venue) throw new NotFoundException(`Venue "${idOrSlug}" not found`);
    return venue;
  }

  /** The page of a venue, with the artworks that are on view there now. */
  async showVenue(idOrSlug: string) {
    const { id } = await this.getVenue(idOrSlug);
    const now = new Date();
    const today = new Date(now); // an exhibition is open on its last day, and most end dates have no time
    today.setUTCHours(0, 0, 0, 0);
    const [venue, labels] = await Promise.all([
      this.prisma.venues.findUniqueOrThrow({ where: { id }, select: { ...VENUE_FIELDS, phone: true, email: true } }),
      this.prisma.artmetro_artifacts.findMany({
        where: { is_active: true, deleted_at: null, exhibitions: { venue_id: id, is_active: true, starts_at: { lte: now }, ends_at: { gte: today } } },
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
      ...venueView(venue),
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

  async createVenue(dto: Record<string, unknown>) {
    return this.prisma.venues.create({ data: dto as Parameters<typeof this.prisma.venues.create>[0]['data'] });
  }

  async updateVenue(idOrSlug: string, dto: Record<string, unknown>) {
    const venue = await this.getVenue(idOrSlug);
    return this.prisma.venues.update({ where: { id: venue.id }, data: dto as Parameters<typeof this.prisma.venues.update>[0]['data'] });
  }

  async getVenueMap() {
    return this.prisma.venues.findMany({
      select: { id: true, name: true, latitude: true, longitude: true, slug: true },
    });
  }
}
