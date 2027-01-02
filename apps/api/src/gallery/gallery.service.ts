import { ForbiddenException, Injectable, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { PUBLIC_LOT_STATUSES, isStaffRole } from '../art-lot/lot-rules';
import { logged, loggedCreate } from '../common/activity-log';
import { oneOf, optionalEmail, optionalText, optionalUrl, optionalWhole, text, whole } from '../common/input';
import { filterOf, paged } from '../common/paged';
import { byIdOrSlug, freshSlug } from '../common/slug';
import { PrismaService } from '../prisma.service';

type Json = Record<string, unknown>;

const TYPES = ['private', 'public', 'institutional', 'online'] as const;
const STAFF_ROLES = ['owner', 'finance', 'curator', 'sales'] as const;
/** Everybody can read the rest of the row. The payment account is only for the code that pays. */
const PUBLIC = { stripe_account_id: true } as const;
/** The route needs no login, so it gives names and no addresses. An owner can add anybody by number, so the name is missing until that person has agreed. */
const MEMBER = {
  id: true, user_id: true, role: true, status: true, invited_at: true, accepted_at: true, users_gallery_staff_user_idTousers: { select: { id: true, name: true } },
  users_gallery_staff_invited_byTousers: { select: { role: true } },
} satisfies Prisma.gallery_staffSelect;
const memberView = ({ users_gallery_staff_user_idTousers: user, users_gallery_staff_invited_byTousers: inviter, ...member }: Prisma.gallery_staffGetPayload<{ select: typeof MEMBER }>) =>
  ({ ...member, user: { ...user, name: member.accepted_at || !inviter || isStaffRole(inviter.role) ? user.name : null } });

/** The fields that were sent, except the status, which only staff may change. */
function galleryFields(dto: Json = {}) {
  const venue = dto.venue_id === undefined ? undefined : optionalWhole(dto.venue_id, 'venue_id', 1);
  return {
    ...(dto.name !== undefined && { name: text(dto.name, 'name', 200) }),
    ...(dto.type !== undefined && { type: oneOf(dto.type, 'type', TYPES) }),
    ...(venue !== undefined && { venue_id: venue === null ? null : BigInt(venue) }),
    ...(dto.website !== undefined && { website: optionalUrl(dto.website, 'website', 255) }),
    ...(dto.contact_email !== undefined && { contact_email: optionalEmail(dto.contact_email, 'contact_email', 200) }),
    ...(dto.legal_name !== undefined && { legal_name: optionalText(dto.legal_name, 'legal_name', 200) }),
    ...(dto.eik !== undefined && { eik: optionalText(dto.eik, 'eik', 20) }),
  } satisfies Prisma.galleriesUncheckedUpdateInput;
}
async function withVenue<T>(work: Promise<T>): Promise<T> {
  try { return await work; } catch (error: any) {
    if (error?.code === 'P2003') throw new UnprocessableEntityException('venue_id does not exist.');
    throw error;
  }
}

@Injectable()
export class GalleryService {
  constructor(private readonly prisma: PrismaService) {}

  async listGalleries(query: Json = {}) {
    return paged(this.prisma.galleries, {
      where: { status: 'active', ...filterOf(query, 'status', ['active', 'inactive', 'suspended']), ...filterOf(query, 'type', TYPES) },
      select: { id: true, name: true, slug: true, type: true, status: true, website: true, contact_email: true, created_at: true },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
    }, query);
  }

  async getGallery(key: string) {
    const gallery = await this.prisma.galleries.findUnique({ where: byIdOrSlug(key), omit: PUBLIC });
    if (!gallery) throw new NotFoundException(`Gallery "${key}" not found`);
    return gallery;
  }

  /** The page of a gallery: where it is, who works there, what it sells and what is on show at its venue. */
  async getGalleryProfile(key: string) {
    const gallery = await this.getGallery(key);
    const [venue, active_lots, exhibitions, staff] = await Promise.all([
      gallery.venue_id && this.prisma.venues.findUnique({ where: { id: gallery.venue_id }, select: { id: true, name: true, slug: true, address: true } }),
      this.prisma.art_lots.findMany({
        where: { gallery_id: gallery.id, status: { in: ['active', 'scheduled', 'catalogued'] }, artworks: { deleted_at: null, status: { notIn: ['draft', 'archived'] } } }, orderBy: [{ created_at: 'desc' }, { id: 'desc' }], take: 20,
        select: {
          id: true, gallery_id: true, status: true, sale_mode: true, buy_now_price_cents: true, currency: true, created_at: true,
          artworks: { select: { id: true, title: true, slug: true } },
        },
      }),
      gallery.venue_id ? this.prisma.exhibitions.findMany({
        where: { venue_id: gallery.venue_id, is_active: true }, orderBy: [{ starts_at: 'asc' }, { id: 'asc' }], select: { id: true, title: true, slug: true, starts_at: true, ends_at: true },
      }) : [],
      this.staffOf(gallery.id),
    ]);
    return { gallery: { ...gallery, venue }, active_lots: active_lots.map(({ artworks: artwork, ...lot }) => ({ ...lot, artwork })), exhibitions, staff: staff.filter(({ user }) => user.name !== null) };
  }

  async createGallery(dto: Json = {}) {
    const given = Object.fromEntries(Object.entries(dto).filter(([, value]) => value !== null && value !== '')); // empty means the default
    const name = text(given.name, 'name', 200);
    const status = given.status === undefined ? 'active' : oneOf(given.status, 'status', ['active', 'inactive']);
    const fields = galleryFields(given);
    const now = new Date();
    return withVenue(loggedCreate(this.prisma, 'galleries', (tx) => tx.galleries.create({
      data: { type: 'private', ...fields, name, status, slug: freshSlug(name, 'gallery'), created_at: now, updated_at: now }, omit: PUBLIC,
    })));
  }

  /** Staff, or an active manager of the gallery. Only staff may change the status. The address of its page stays. */
  async updateGallery(key: string, userId: number, role: string, dto: Json = {}) {
    const gallery = await this.getGallery(key);
    await this.assertGalleryRole(gallery.id, userId, role, ['manager']);
    if (dto.status !== undefined && !isStaffRole(role)) throw new UnprocessableEntityException('Only staff may change the status.');
    const data = { ...galleryFields(dto), ...(dto.status !== undefined && { status: oneOf(dto.status, 'status', ['active', 'inactive']) }), updated_at: new Date() };
    return withVenue(logged(this.prisma, 'galleries', gallery.id, (tx) => tx.galleries.update({ where: { id: gallery.id }, data, omit: PUBLIC })));
  }

  async listStaff(key: string) {
    return this.staffOf((await this.getGallery(key)).id);
  }

  /** Admins, operators or an owner of the gallery. A revoked member is activated again. */
  async addStaff(key: string, userId: number, role: string, dto: Json = {}) {
    const gallery = await this.getGallery(key);
    await this.assertGalleryRole(gallery.id, userId, role, ['owner']);
    const memberId = BigInt(whole(dto.user_id, 'user_id', 1));
    const as = { gallery_id: gallery.id, user_id: memberId, role: oneOf(dto.role, 'role', STAFF_ROLES) };
    if (!await this.prisma.user.findUnique({ where: { id: memberId }, select: { id: true } })) throw new UnprocessableEntityException('user_id does not exist.');
    return this.withStaff(gallery.id, async (tx) => {
      const select = { id: true, gallery_id: true, user_id: true, role: true, status: true, invited_at: true };
      const existing = await tx.gallery_staff.findUnique({ where: { gallery_id_user_id_role: as }, select });
      if (existing?.status === 'active') return existing;
      const now = new Date();
      const invitation = { status: 'active', invited_at: now, invited_by: BigInt(userId), updated_at: now };
      return existing
        ? tx.gallery_staff.update({ where: { id: existing.id }, data: { ...invitation, accepted_at: null }, select })
        : tx.gallery_staff.create({ data: { ...as, ...invitation, created_at: now }, select });
    });
  }

  /** Owners and staff change every role, a manager all but that of an owner. Every person has one row for each role that they ever had, so going back to an earlier role uses its row again. */
  async updateStaff(key: string, staffId: number, userId: number, role: string, dto: Json = {}) {
    const gallery = await this.getGallery(key);
    await this.assertGalleryRole(gallery.id, userId, role, ['owner', 'manager']);
    const next = oneOf(dto.role, 'role', STAFF_ROLES);
    return this.withStaff(gallery.id, async (tx) => {
      const select = { id: true, role: true, status: true, updated_at: true };
      const staff = await tx.gallery_staff.findFirst({ where: { id: BigInt(staffId), gallery_id: gallery.id } });
      if (!staff) throw new NotFoundException(`Staff member ${staffId} not found`);
      if (staff.status !== 'active') throw new UnprocessableEntityException('This person does not have this role any more. Add them again.');
      if (next === 'owner' || staff.role === 'owner') await this.assertGalleryRole(gallery.id, userId, role, ['owner'], tx);
      if (staff.role === next) return tx.gallery_staff.findUniqueOrThrow({ where: { id: staff.id }, select });
      if (staff.role === 'owner') await this.assertAnotherOwner(tx, gallery.id, staff.user_id);

      const earlier = await tx.gallery_staff.findUnique({ where: { gallery_id_user_id_role: { gallery_id: gallery.id, user_id: staff.user_id, role: next } } });
      if (earlier?.status === 'active') throw new UnprocessableEntityException(`This person already has the role '${next}'.`);
      const now = new Date();
      if (!earlier) return tx.gallery_staff.update({ where: { id: staff.id }, data: { role: next, updated_at: now }, select });
      await tx.gallery_staff.update({ where: { id: staff.id }, data: { status: 'revoked', updated_at: now } });
      return tx.gallery_staff.update({
        where: { id: earlier.id }, data: { status: 'active', invited_at: staff.invited_at, invited_by: staff.invited_by, accepted_at: staff.accepted_at, updated_at: now }, select,
      });
    });
  }

  /** The galleries at which somebody has a role, also before they have agreed to it. */
  async myGalleries(userId: number) {
    const roles = await this.prisma.gallery_staff.findMany({
      where: { user_id: BigInt(userId), status: 'active' }, orderBy: { id: 'asc' },
      select: { id: true, role: true, invited_at: true, accepted_at: true, galleries: { select: { id: true, name: true, slug: true, status: true } } },
    });
    return { data: roles.map(({ galleries: gallery, ...role }) => ({ ...role, gallery })) };
  }

  /** The person agrees to all their roles in the gallery. From then on its page shows their name. */
  async acceptRole(key: string, userId: number) {
    const gallery = await this.getGallery(key);
    const mine = { gallery_id: gallery.id, user_id: BigInt(userId), status: 'active' };
    if (!await this.prisma.gallery_staff.count({ where: mine })) throw new NotFoundException('You have no role in this gallery.');
    const now = new Date();
    await this.prisma.gallery_staff.updateMany({ where: { ...mine, accepted_at: null }, data: { accepted_at: now, updated_at: now } });
    return { accepted: true };
  }

  /** Revokes every role of the user in the gallery, by an owner, the staff or the person. The rows stay as history. */
  async removeStaff(key: string, staffUserId: number, userId: number, role: string) {
    const gallery = await this.getGallery(key);
    if (staffUserId !== userId) await this.assertGalleryRole(gallery.id, userId, role, ['owner']);
    return this.withStaff(gallery.id, async (tx) => {
      const active = { gallery_id: gallery.id, user_id: BigInt(staffUserId), status: 'active' };
      const roles = await tx.gallery_staff.findMany({ where: active, select: { role: true } });
      if (roles.length === 0) throw new NotFoundException(`Staff member ${staffUserId} not found`);
      if (roles.some((row) => row.role === 'owner')) await this.assertAnotherOwner(tx, gallery.id, active.user_id);
      await tx.gallery_staff.updateMany({ where: active, data: { status: 'revoked', updated_at: new Date() } });
      return { deleted: true };
    });
  }

  async listGalleryLots(key: string) {
    const gallery = await this.getGallery(key);
    return this.prisma.art_lots.findMany({
      where: { gallery_id: gallery.id, status: { in: [...PUBLIC_LOT_STATUSES] }, artworks: { deleted_at: null, status: { notIn: ['draft', 'archived'] } } },
      select: {
        id: true, sale_mode: true, status: true,
        starting_bid_cents: true, buy_now_price_cents: true,
        currency: true, estimate_low_cents: true, estimate_high_cents: true,
        published_at: true, closed_at: true,
        artworks: { select: { id: true, title: true, slug: true, medium: true } },
      },
      orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
    });
  }

  private async staffOf(galleryId: bigint) {
    return (await this.prisma.gallery_staff.findMany({ where: { gallery_id: galleryId, status: 'active' }, select: MEMBER, orderBy: { id: 'asc' } })).map(memberView);
  }

  /** One change of the staff at a time, so two owners who leave at once do not leave the gallery without one. */
  private withStaff<T>(galleryId: bigint, work: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM galleries WHERE id = ${galleryId} FOR UPDATE`;
      return work(tx);
    }, { isolationLevel: 'ReadCommitted' });
  }

  private async assertAnotherOwner(tx: Prisma.TransactionClient, galleryId: bigint, userId: bigint): Promise<void> {
    if (await tx.gallery_staff.count({ where: { gallery_id: galleryId, status: 'active', role: 'owner', user_id: { not: userId } } }) === 0)
      throw new UnprocessableEntityException('Cannot revoke the last owner of a gallery.');
  }

  private async assertGalleryRole(galleryId: bigint, userId: number, role: string, allowed: string[], db: Pick<Prisma.TransactionClient, 'gallery_staff'> = this.prisma): Promise<void> {
    if (isStaffRole(role)) return;
    const member = await db.gallery_staff.findFirst({
      where: { gallery_id: galleryId, user_id: BigInt(userId), status: 'active', role: { in: allowed } },
      select: { id: true },
    });
    if (!member) throw new ForbiddenException('Insufficient permissions');
  }
}
