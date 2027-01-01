import { randomBytes } from 'node:crypto';
import { Injectable, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { flag, optionalText, optionalWhole, text, whole } from '../common/input';
import { containing, filterOf, idOf, paged, searchText } from '../common/paged';
import { pageUrl, qrSvg } from '../common/public-urls';
import { PrismaService } from '../prisma.service';
import { hoursOf } from '../venue/venue.service';

type Query = Record<string, unknown>;
const byName = [{ name: 'asc' }, { id: 'asc' }];
const named = { select: { id: true, name: true } } as const;
const work = { select: { id: true, title: true, slug: true, status: true, users: named } } as const;
const workView = ({ users: artist, ...artwork }: Prisma.artworksGetPayload<typeof work>) => ({ ...artwork, artist });
const ARTWORK = 'App\\Models\\Artwork';
const VENUE = { include: { geo_localities: named } } satisfies Omit<Prisma.venuesFindUniqueArgs, 'where'>;
const ROUTE = {
  include: { artmetro_route_stops: { orderBy: [{ sort_order: 'asc' }, { id: 'asc' }], select: { id: true, sort_order: true, notes: true, venues: named } } },
} satisfies Omit<Prisma.artmetro_routesFindUniqueArgs, 'where'>;
/** Coordinates and distances are not money, so ordinary numbers are fine for them. */
const plain = (value: Prisma.Decimal | null) => (value === null ? null : Number(value));
const venueView = ({ geo_localities: locality, latitude, longitude, opening_hours, ...venue }: Prisma.venuesGetPayload<typeof VENUE>) => ({ ...venue, locality, latitude: plain(latitude), longitude: plain(longitude), opening_hours: hoursOf(opening_hours) });
const routeView = ({ artmetro_route_stops: stops, walking_distance_km: km, ...route }: Prisma.artmetro_routesGetPayload<typeof ROUTE>) =>
  ({ ...route, walking_distance_km: plain(km), stops: stops.map(({ venues: venue, ...stop }) => ({ ...stop, venue })) });
const scanPath = (token: string) => `/metro/scan?token=${token}`;

/** Galleries, venues, exhibitions with their labels, and walking routes, for the admin pages. */
@Injectable()
export class PlacesPanelService {
  constructor(private readonly prisma: PrismaService) {}

  async galleries(query: Query) {
    const q = searchText(query);
    const where: Prisma.galleriesWhereInput = {
      ...filterOf(query, 'status', ['active', 'inactive', 'suspended'] as const), ...filterOf(query, 'type', ['private', 'public', 'institutional', 'online'] as const),
      ...(q && { OR: [{ name: containing(q) }, { legal_name: containing(q) }, { eik: containing(q) }] }),
    };
    const page = await paged(this.prisma.galleries, {
      where, orderBy: byName,
      select: { id: true, name: true, slug: true, type: true, status: true, created_at: true, venues: named, _count: { select: { gallery_staff: { where: { status: 'active' } } } } },
    }, query);
    return { ...page, data: page.data.map(({ venues: venue, _count, ...gallery }) => ({ ...gallery, venue, staff: _count.gallery_staff })) };
  }

  async gallery(id: number) {
    const found = await this.prisma.galleries.findUnique({
      where: { id: BigInt(id) }, omit: { stripe_account_id: true },
      include: {
        venues: named,
        gallery_staff: { where: { status: 'active' }, orderBy: { id: 'asc' }, select: { id: true, user_id: true, role: true, users_gallery_staff_user_idTousers: { select: { name: true, email: true } } } },
      },
    });
    if (!found) throw new NotFoundException(`Gallery ${id} not found`);
    const { venues: venue, gallery_staff: staff, ...gallery } = found;
    return { data: { ...gallery, venue, staff: staff.map(({ users_gallery_staff_user_idTousers: user, ...member }) => ({ ...member, ...user })) } };
  }

  async venues(query: Query) {
    const q = searchText(query);
    const page = await paged(this.prisma.venues, {
      where: { ...filterOf(query, 'type', ['state', 'private', 'commercial', 'metro'] as const), ...(q && { OR: [{ name: containing(q) }, { geo_localities: { name: containing(q) } }] }) } satisfies Prisma.venuesWhereInput,
      orderBy: byName, ...VENUE,
    }, query);
    return { ...page, data: page.data.map(venueView) };
  }

  async venue(id: number) {
    const found = await this.prisma.venues.findUnique({ where: { id: BigInt(id) }, ...VENUE });
    if (!found) throw new NotFoundException(`Venue ${id} not found`);
    return { data: venueView(found) };
  }

  /** Towns and villages. Many have the same name, so each comes with its municipality. */
  async localities(query: Query) {
    const q = searchText(query);
    const page = await paged(this.prisma.geo_localities, {
      where: q ? { name: { startsWith: containing(q).contains } } : {}, orderBy: byName, select: { id: true, name: true, geo_municipalities: { select: { name: true } } },
    }, query);
    return { ...page, data: page.data.map(({ geo_municipalities: municipality, id, name }) => ({ id, name: `${name} (${municipality.name})` })) };
  }

  async exhibitions(query: Query) {
    const q = searchText(query);
    const page = await paged(this.prisma.exhibitions, {
      where: { ...idOf(query, 'venue_id'), ...(q && { OR: [{ title: containing(q) }, { venues: { name: containing(q) } }] }) } satisfies Prisma.exhibitionsWhereInput,
      orderBy: [{ starts_at: 'desc' }, { id: 'desc' }],
      select: { id: true, title: true, starts_at: true, ends_at: true, is_active: true, venues: named, _count: { select: { artmetro_artifacts: { where: { deleted_at: null } } } } },
    }, query);
    return { ...page, data: page.data.map(({ venues: venue, _count, ...exhibition }) => ({ ...exhibition, venue, labels: _count.artmetro_artifacts })) };
  }

  async exhibition(id: number) {
    const found = await this.prisma.exhibitions.findUnique({
      where: { id: BigInt(id) },
      include: {
        venues: named,
        artmetro_artifacts: {
          where: { deleted_at: null }, orderBy: [{ sort_order: 'asc' }, { id: 'asc' }],
          select: {
            id: true, title: true, description: true, sort_order: true, is_active: true, qr_token: true, sellable_type: true, sellable_id: true,
            art_lots: { select: { artworks: work } },
          },
        },
      },
    });
    if (!found) throw new NotFoundException(`Exhibition ${id} not found`);
    const { venues: venue, artmetro_artifacts: labels, ...exhibition } = found;
    const artworks = await this.prisma.artworks.findMany({
      where: { id: { in: labels.flatMap(({ sellable_type, sellable_id }) => (sellable_type === ARTWORK && sellable_id !== null ? [sellable_id] : [])) } }, ...work,
    });
    const artworkOf = (lot: typeof labels[number]['art_lots'], type: string | null, number: bigint | null) => {
      const shown = lot?.artworks ?? (type === ARTWORK ? artworks.find((one) => one.id === number) : undefined);
      return shown ? workView(shown) : null;
    };
    return { data: { ...exhibition, venue, labels: labels.map(({ art_lots: lot, sellable_type, sellable_id, qr_token, ...label }) => ({
      ...label, address: pageUrl(scanPath(qr_token)),
      artwork: artworkOf(lot, sellable_type, sellable_id),
    })) } };
  }

  /** A label stands next to a work and has a QR code. Nobody can guess its token, and it never changes, because it is printed. */
  async addLabel(exhibitionId: number, dto: Query = {}) {
    const artworkId = BigInt(whole(dto?.artwork_id, 'artwork_id', 1));
    const [exhibition, artwork] = await Promise.all([
      this.prisma.exhibitions.findUnique({ where: { id: BigInt(exhibitionId) }, select: { id: true } }),
      this.prisma.artworks.findFirst({ where: { id: artworkId, deleted_at: null }, select: { title: true, status: true } }),
    ]);
    if (!exhibition) throw new NotFoundException(`Exhibition ${exhibitionId} not found`);
    if (!artwork) throw new UnprocessableEntityException('artwork_id does not exist.');
    if (artwork.status === 'archived') throw new UnprocessableEntityException('artwork_id: this work is archived, so its code would open nothing.');
    const order = optionalWhole(dto.sort_order, 'sort_order', 0, 65_535);
    const description = optionalText(dto.description, 'description', 5000);
    const title = optionalText(dto.title, 'title', 255) ?? artwork.title;
    const now = new Date();
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM exhibitions WHERE id = ${exhibition.id} FOR UPDATE`; // two clicks make one label
      const same = { exhibition_id: exhibition.id, deleted_at: null };
      if (await tx.artmetro_artifacts.count({ where: { ...same, sellable_type: ARTWORK, sellable_id: artworkId } })) throw new UnprocessableEntityException('This work has a label in the exhibition already.');
      const { _max } = await tx.artmetro_artifacts.aggregate({ where: same, _max: { sort_order: true } });
      return { data: await tx.artmetro_artifacts.create({
        data: {
          exhibition_id: exhibition.id, sellable_type: ARTWORK, sellable_id: artworkId, title, description, sort_order: order ?? Math.min(65_535, (_max.sort_order ?? 0) + 1),
          qr_token: randomBytes(24).toString('hex'), created_at: now, updated_at: now,
        },
        select: { id: true, title: true },
      }) };
    }, { isolationLevel: 'ReadCommitted' });
  }

  async updateLabel(id: number, dto: Query = {}) {
    const data = {
      ...(dto?.title !== undefined && { title: text(dto.title, 'title', 255) }),
      ...(dto?.description !== undefined && { description: optionalText(dto.description, 'description', 5000) }),
      ...(dto?.sort_order !== undefined && { sort_order: whole(dto.sort_order, 'sort_order', 0, 65_535) }),
      ...(dto?.is_active !== undefined && { is_active: flag(dto.is_active, 'is_active') }),
    };
    await this.changeLabel(id, data);
    return { id, updated: true };
  }

  /** The scans stay as history. A code that is still on a wall leads to nothing from now on. */
  async removeLabel(id: number): Promise<void> {
    await this.changeLabel(id, { deleted_at: new Date() });
  }

  private async changeLabel(id: number, data: Prisma.artmetro_artifactsUpdateManyMutationInput): Promise<void> {
    const { count } = await this.prisma.artmetro_artifacts.updateMany({ where: { id: BigInt(id), deleted_at: null }, data: { ...data, updated_at: new Date() } });
    if (count === 0) throw new NotFoundException(`Label ${id} not found`);
  }

  async labelCode(id: number) {
    const label = await this.prisma.artmetro_artifacts.findFirst({ where: { id: BigInt(id), deleted_at: null }, select: { qr_token: true } });
    if (!label) throw new NotFoundException(`Label ${id} not found`);
    return { svg: qrSvg(scanPath(label.qr_token)) };
  }

  async routes(query: Query) {
    const q = searchText(query);
    const page = await paged(this.prisma.artmetro_routes, {
      where: q ? { title: containing(q) } : {}, orderBy: [{ title: 'asc' }, { id: 'asc' }], ...ROUTE,
    }, query);
    return { ...page, data: page.data.map(routeView) };
  }

  async route(id: number) {
    const found = await this.prisma.artmetro_routes.findUnique({ where: { id: BigInt(id) }, ...ROUTE });
    if (!found) throw new NotFoundException(`Route ${id} not found`);
    return { data: routeView(found) };
  }
}
