import { Injectable, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { flag, oneOf, optionalText, text, whole } from '../common/input';
import { PrismaService } from '../prisma.service';

/** City routes of ArtMetro and their stops. */
@Injectable()
export class ArtmetroAdminService {
  constructor(private readonly prisma: PrismaService) {}

  async createRoute(dto: Record<string, any>) {
    const title = text(dto?.title, 'title', 200);
    const now = new Date();
    const base = title.normalize('NFKD').toLowerCase().replace(/\p{M}/gu, '').replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '');
    return this.prisma.artmetro_routes.create({
      data: { ...routeFields(dto), title, slug: `${base || 'route'}-${now.getTime()}`, is_published: false, created_at: now, updated_at: now },
    });
  }

  async updateRoute(routeId: number, dto: Record<string, any>) {
    const data = routeFields(dto);
    await this.route(routeId);
    return this.prisma.artmetro_routes.update({ where: { id: BigInt(routeId) }, data: { ...data, updated_at: new Date() } });
  }

  /** With `is_published` the route gets exactly this state, also when a page that is out of date asks. Without it, the other one. */
  async togglePublish(routeId: number, dto: Record<string, any> = {}) {
    const wanted = dto?.is_published == null ? null : flag(dto.is_published, 'is_published');
    const route = await this.route(routeId);
    return this.prisma.artmetro_routes.update({ where: { id: route.id }, data: { is_published: wanted ?? !route.is_published, updated_at: new Date() } });
  }

  async addStop(routeId: number, dto: Record<string, any>) {
    const venueId = BigInt(whole(dto?.venue_id, 'venue_id', 1));
    const sortOrder = whole(dto.sort_order, 'sort_order', 1, 65_535);
    const notes = optionalText(dto.notes, 'notes', 500);
    const route = await this.route(routeId);
    if (!(await this.prisma.venues.findUnique({ where: { id: venueId }, select: { id: true } })))
      throw new UnprocessableEntityException('venue_id does not exist.');
    const now = new Date();
    try {
      return await this.prisma.artmetro_route_stops.create({
        data: { route_id: route.id, venue_id: venueId, sort_order: sortOrder, notes, created_at: now, updated_at: now },
        include: { venues: { select: { id: true, name: true } } },
      });
    } catch (err: any) {
      if (err?.code === 'P2002') throw new UnprocessableEntityException('The venue is already on this route.');
      throw err;
    }
  }

  async removeStop(routeId: number, stopId: number): Promise<void> {
    const { count } = await this.prisma.artmetro_route_stops.deleteMany({ where: { id: BigInt(stopId), route_id: BigInt(routeId) } });
    if (count === 0) throw new NotFoundException(`Stop ${stopId} is not on route ${routeId}`);
  }

  private async route(routeId: number) {
    const route = await this.prisma.artmetro_routes.findUnique({ where: { id: BigInt(routeId) } });
    if (!route) throw new NotFoundException(`Route ${routeId} not found`);
    return route;
  }
}

function routeFields(dto: Record<string, any> = {}) {
  const km = dto.walking_distance_km;
  if (km !== undefined && km !== null && (typeof km !== 'number' || !(km >= 0 && km <= 999)))
    throw new UnprocessableEntityException('walking_distance_km must be a number from 0 to 999.');
  return {
    ...(dto.title === undefined ? {} : { title: text(dto.title, 'title', 200) }),
    ...(dto.description === undefined ? {} : { description: optionalText(dto.description, 'description', 5000) }),
    ...(dto.difficulty == null ? {} : { difficulty: oneOf(dto.difficulty, 'difficulty', ['easy', 'moderate', 'challenging']) }),
    ...(km === undefined ? {} : { walking_distance_km: km as number | null }),
    ...(dto.accessible == null ? {} : { accessible: flag(dto.accessible, 'accessible') }),
  };
}
