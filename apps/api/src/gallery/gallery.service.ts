import { Injectable, NotFoundException, ForbiddenException, UnprocessableEntityException } from '@nestjs/common';
import { logged, loggedCreate } from '../common/activity-log';
import { PrismaService } from '../prisma.service';
import { PUBLIC_LOT_STATUSES } from '../art-lot/lot-rules';

export interface GalleriesQuery {
  status?: string;
  type?: string;
  page?: number;
  perPage?: number;
}

export interface GalleryUpdate {
  name?: string; type?: string; venue_id?: number | null; website?: string | null; contact_email?: string | null;
  legal_name?: string | null; eik?: string | null; status?: string;
}

const STAFF_ROLES = ['owner', 'finance', 'curator', 'sales'];
const isStaff = (role: string) => role === 'admin' || role === 'operator';
function assertStaffRole(role: string): void {
  if (!STAFF_ROLES.includes(role)) throw new UnprocessableEntityException(`role must be one of: ${STAFF_ROLES.join(', ')}`);
}

@Injectable()
export class GalleryService {
  constructor(private readonly prisma: PrismaService) {}

  async listGalleries(query: GalleriesQuery = {}) {
    const { status = 'active', type, page = 1, perPage = 20 } = query;
    const skip = (page - 1) * perPage;

    const where: Record<string, unknown> = {};
    if (status) where['status'] = status;
    if (type) where['type'] = type;

    const [data, total] = await this.prisma.$transaction([
      this.prisma.galleries.findMany({
        where,
        select: {
          id: true, name: true, slug: true, type: true, status: true,
          website: true, contact_email: true, created_at: true,
        },
        orderBy: [{ name: 'asc' }],
        skip,
        take: perPage,
      }),
      this.prisma.galleries.count({ where }),
    ]);

    return {
      data,
      meta: {
        current_page: page,
        last_page: Math.max(1, Math.ceil(total / perPage)),
        per_page: perPage,
        total,
      },
    };
  }

  async getGallery(idOrSlug: string) {
    const byId = /^\d+$/.test(idOrSlug)
      ? await this.prisma.galleries.findUnique({ where: { id: BigInt(idOrSlug) } })
      : null;

    const gallery = byId ?? await this.prisma.galleries.findUnique({ where: { slug: idOrSlug } });

    if (!gallery) throw new NotFoundException(`Gallery "${idOrSlug}" not found`);
    return gallery;
  }

  async getGalleryProfile(idOrSlug: string) {
    const gallery = await this.getGallery(idOrSlug);
    return this.prisma.galleries.findUnique({
      where: { id: gallery.id },
      include: { gallery_staff: { where: { status: 'active' }, select: { id: true, role: true, user_id: true } } },
    });
  }

  async createGallery(dto: { name: string; slug: string; type?: string; website?: string; contact_email?: string; legal_name?: string }) {
    const now = new Date();
    return loggedCreate(this.prisma, 'galleries', (tx) => tx.galleries.create({
      data: {
        name: dto.name,
        slug: dto.slug,
        type: (dto.type as any) ?? 'private',
        website: dto.website,
        contact_email: dto.contact_email,
        legal_name: dto.legal_name,
        created_at: now,
        updated_at: now,
      },
      select: { id: true, name: true, slug: true, type: true, status: true, created_at: true },
    }));
  }

  /** Staff, or an active manager of the gallery. Only staff may change the status. */
  async updateGallery(idOrSlug: string, userId: number, role: string, dto: GalleryUpdate) {
    const gallery = await this.getGallery(idOrSlug);
    await this.assertGalleryRole(gallery.id, userId, role, ['manager']);
    if (dto.status !== undefined && !isStaff(role)) throw new UnprocessableEntityException('Only staff may change the status.');
    // Copy only known fields, so a request cannot set for example stripe_account_id.
    const { name, type, venue_id, website, contact_email, legal_name, eik, status } = dto;
    return logged(this.prisma, 'galleries', gallery.id, (tx) => tx.galleries.update({
      where: { id: gallery.id },
      data: { name, type, venue_id, website, contact_email, legal_name, eik, status, updated_at: new Date() } as any,
      select: { id: true, name: true, slug: true, type: true, status: true, updated_at: true },
    }));
  }

  async listStaff(idOrSlug: string) {
    const gallery = await this.getGallery(idOrSlug);
    return this.prisma.gallery_staff.findMany({
      where: { gallery_id: gallery.id, status: 'active' },
      select: { id: true, role: true, status: true, user_id: true, invited_at: true, accepted_at: true },
    });
  }

  /** Admins, operators or an owner of the gallery. A revoked member is activated again. */
  async addStaff(idOrSlug: string, userId: number, role: string, dto: { user_id: number; role: string }) {
    const gallery = await this.getGallery(idOrSlug);
    await this.assertGalleryRole(gallery.id, userId, role, ['owner']);
    assertStaffRole(dto.role);
    const key = { gallery_id: gallery.id, user_id: BigInt(dto.user_id), role: dto.role };
    const select = { id: true, gallery_id: true, user_id: true, role: true, status: true, invited_at: true };
    const existing = await this.prisma.gallery_staff.findFirst({ where: key, select });
    if (existing?.status === 'active') return existing;

    const invitation = { status: 'active', invited_at: new Date(), invited_by: BigInt(userId), updated_at: new Date() };
    return existing
      ? this.prisma.gallery_staff.update({ where: { id: existing.id }, data: { ...invitation, accepted_at: null }, select })
      : this.prisma.gallery_staff.create({ data: { ...key, ...invitation, created_at: new Date() }, select });
  }

  async updateStaff(idOrSlug: string, staffId: number, userId: number, role: string, dto: { role: string }) {
    const gallery = await this.getGallery(idOrSlug);
    await this.assertGalleryRole(gallery.id, userId, role, ['owner', 'manager']);
    assertStaffRole(dto.role);
    const staff = await this.prisma.gallery_staff.findFirst({ where: { id: BigInt(staffId), gallery_id: gallery.id } });
    if (!staff) throw new NotFoundException(`Staff member ${staffId} not found`);
    return this.prisma.gallery_staff.update({
      where: { id: staff.id },
      data: { role: dto.role, updated_at: new Date() },
      select: { id: true, role: true, status: true, updated_at: true },
    });
  }

  /** Revokes every role of the user in the gallery. The rows stay as history. */
  async removeStaff(idOrSlug: string, staffUserId: number, userId: number, role: string) {
    const gallery = await this.getGallery(idOrSlug);
    await this.assertGalleryRole(gallery.id, userId, role, ['owner']);
    const active = { gallery_id: gallery.id, status: 'active' };
    const roles = await this.prisma.gallery_staff.findMany({ where: { ...active, user_id: BigInt(staffUserId) }, select: { role: true } });
    if (roles.length === 0) throw new NotFoundException(`Staff member ${staffUserId} not found`);
    if (roles.some((row) => row.role === 'owner')) {
      const others = await this.prisma.gallery_staff.count({ where: { ...active, role: 'owner', user_id: { not: BigInt(staffUserId) } } });
      if (others === 0) throw new UnprocessableEntityException('Cannot revoke the last owner of a gallery.');
    }
    await this.prisma.gallery_staff.updateMany({
      where: { ...active, user_id: BigInt(staffUserId) },
      data: { status: 'revoked', updated_at: new Date() },
    });
    return { deleted: true };
  }

  private async assertGalleryRole(galleryId: bigint, userId: number, role: string, allowed: string[]): Promise<void> {
    if (isStaff(role)) return;
    const member = await this.prisma.gallery_staff.findFirst({
      where: { gallery_id: galleryId, user_id: BigInt(userId), status: 'active', role: { in: allowed } },
      select: { id: true },
    });
    if (!member) throw new ForbiddenException('Insufficient permissions');
  }

  async listGalleryLots(idOrSlug: string) {
    const gallery = await this.getGallery(idOrSlug);

    return this.prisma.art_lots.findMany({
      where: { gallery_id: gallery.id, status: { in: [...PUBLIC_LOT_STATUSES] } },
      select: {
        id: true, sale_mode: true, status: true,
        starting_bid_cents: true, buy_now_price_cents: true,
        currency: true, estimate_low_cents: true, estimate_high_cents: true,
        published_at: true, closed_at: true,
        artworks: { select: { id: true, title: true, slug: true, medium: true } },
      },
      orderBy: [{ created_at: 'desc' }],
    });
  }
}
