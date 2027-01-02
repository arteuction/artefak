import { ForbiddenException, Injectable, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import type { AuthenticatedUser } from '../auth/auth.types';
import { flag, moment, optionalText, text, whole } from '../common/input';
import { idOf, paged } from '../common/paged';
import { byIdOrSlug, freshSlug } from '../common/slug';
import { PrismaService } from '../prisma.service';

type Json = Record<string, unknown>;

const FIELDS = {
  id: true, title: true, slug: true, description: true, venue_id: true, starts_at: true, ends_at: true, is_active: true, created_at: true, updated_at: true,
} satisfies Prisma.exhibitionsSelect;

@Injectable()
export class ExhibitionService {
  constructor(private readonly prisma: PrismaService) {}

  async listExhibitions(query: Json = {}) {
    const { data, meta } = await paged(this.prisma.exhibitions, {
      where: idOf(query, 'venue_id'), orderBy: [{ starts_at: 'desc' }, { id: 'desc' }],
      select: { ...FIELDS, venues: { select: { id: true, name: true, slug: true } } },
    }, query);
    return { data: data.map(({ venues: venue, ...exhibition }) => ({ ...exhibition, venue })), meta };
  }

  async getExhibition(key: string) {
    const exhibition = await this.prisma.exhibitions.findFirst({ where: byIdOrSlug(key) });
    if (!exhibition) throw new NotFoundException(`Exhibition "${key}" not found`);
    return exhibition;
  }

  /** Nobody sees the works of a new exhibition at its venue until somebody activates it. */
  async createExhibition(user: AuthenticatedUser, dto: Json) {
    const venue_id = BigInt(whole(dto?.venue_id, 'venue_id', 1));
    await this.assertVenueManager(user, venue_id);
    const title = text(dto.title, 'title', 200);
    const data = {
      title, venue_id, description: optionalText(dto.description, 'description', 5000),
      starts_at: moment(dto.starts_at, 'starts_at'), ends_at: moment(dto.ends_at, 'ends_at'), is_active: dto.is_active == null ? false : flag(dto.is_active, 'is_active'),
    };
    inOrder(data.starts_at, data.ends_at);
    if (!await this.prisma.venues.findUnique({ where: { id: venue_id }, select: { id: true } })) throw new UnprocessableEntityException('venue_id: this venue does not exist.');
    const now = new Date();
    return this.prisma.exhibitions.create({ data: { ...data, slug: freshSlug(title, 'exhibition'), created_at: now, updated_at: now }, select: FIELDS });
  }

  async updateExhibition(key: string, user: AuthenticatedUser, dto: Json) {
    const exhibition = await this.getExhibition(key);
    await this.assertVenueManager(user, exhibition.venue_id);
    const data: Prisma.exhibitionsUncheckedUpdateInput & { starts_at?: Date; ends_at?: Date } = {
      ...(dto?.title !== undefined && { title: text(dto.title, 'title', 200) }),
      ...(dto?.description !== undefined && { description: optionalText(dto.description, 'description', 5000) }),
      ...(dto?.is_active !== undefined && { is_active: flag(dto.is_active, 'is_active') }),
      ...(dto?.starts_at !== undefined && { starts_at: moment(dto.starts_at, 'starts_at') }),
      ...(dto?.ends_at !== undefined && { ends_at: moment(dto.ends_at, 'ends_at') }),
    };
    if (data.starts_at || data.ends_at) inOrder(data.starts_at ?? exhibition.starts_at, data.ends_at ?? exhibition.ends_at);
    return this.prisma.exhibitions.update({ where: { id: exhibition.id }, data: { ...data, updated_at: new Date() }, select: FIELDS });
  }

  /** Replaces all goals of the exhibition. An empty list removes them. */
  async tagSdgs(key: string, user: AuthenticatedUser, dto: Json) {
    const { id: exhibition_id, venue_id } = await this.getExhibition(key);
    await this.assertVenueManager(user, venue_id);
    if (!Array.isArray(dto?.sdg_numbers)) throw new UnprocessableEntityException('sdg_numbers must be a list of numbers from 1 to 17.');
    const numbers = [...new Set(dto.sdg_numbers.map((number) => whole(number, 'sdg_numbers', 1, 17)))];
    await this.prisma.$transaction([
      this.prisma.artmetro_exhibition_sdg.deleteMany({ where: { exhibition_id } }),
      this.prisma.artmetro_exhibition_sdg.createMany({ data: numbers.map((sdg_number) => ({ exhibition_id, sdg_number })) }),
    ]);
    return { exhibition_id, sdg_numbers: numbers };
  }

  /** Admins, operators, or active staff of a gallery at the exhibition's venue. */
  private async assertVenueManager(user: AuthenticatedUser, venueId: bigint): Promise<void> {
    if (user.role === 'admin' || user.role === 'operator') return;
    const member = await this.prisma.gallery_staff.findFirst({
      where: { user_id: BigInt(user.id), status: 'active', galleries: { venue_id: venueId, status: 'active' } },
      select: { id: true },
    });
    if (!member) throw new ForbiddenException('Gallery staff or admin required.');
  }
}

/** An end without a time is a whole day, so it can be the day of the start, at whatever time that is. */
function inOrder(start: Date, end: Date): void {
  if (end < start && end.getTime() !== new Date(start).setUTCHours(0, 0, 0, 0)) throw new UnprocessableEntityException('ends_at must not be before starts_at.');
}
