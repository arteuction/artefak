import { ForbiddenException, Injectable, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { logged, loggedCreate } from '../common/activity-log';
import type { consignments, Prisma } from '@prisma/client';
import { FINISHED_LOTS, assertNotForSale, assertSaleMode, currentOwnerId, isStaffRole, lotPrices, worksAtGallery, type LotPrices } from '../art-lot/lot-rules';
import { listAgain } from '../art-lot/mark-lot-sold';
import type { AuthenticatedUser } from '../auth/auth.types';
import { filterOf } from '../common/paged';
import { PrismaService } from '../prisma.service';
import { appendDomainEvent } from '../settlement/append-domain-event';
import { SplitProfile } from '../settlement/split-profile';

export interface ConsignmentInput {
  artwork_id: number; consignor_id?: number; gallery_id?: number | null; commission_bps?: number;
  starts_at?: string; ends_at?: string; notes?: string;
}
export interface ConsignmentLotInput extends LotPrices { sale_mode?: string; split_profile_key?: string; currency?: string }

const CONSIGNMENT_STATUSES = ['draft', 'active', 'expired', 'terminated', 'completed'] as const;

/** A lot with one of these statuses no longer holds the artwork. */

function dateOrNull(value: string | undefined, field: string): Date | null {
  if (value === undefined || value === null) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new UnprocessableEntityException(`${field} must be a date.`);
  return date;
}

const isParty = (c: { owner_id: bigint; consignor_id: bigint }, userId: number) =>
  Number(c.owner_id) === userId || Number(c.consignor_id) === userId;

@Injectable()
export class ConsignmentService {
  constructor(private readonly prisma: PrismaService) {}

  async listConsignments(userId: number, role: string, page = 1, perPage = 20, status?: string) {
    const skip = (page - 1) * perPage;
    const where = {
      ...filterOf({ status }, 'status', CONSIGNMENT_STATUSES),
      ...(isStaffRole(role) ? {} : { OR: [{ owner_id: BigInt(userId) }, { consignor_id: BigInt(userId) }] }),
    };

    const [data, total] = await this.prisma.$transaction([
      this.prisma.consignments.findMany({
        where,
        select: {
          id: true, artwork_id: true, gallery_id: true, commission_bps: true, status: true, notes: true,
          starts_at: true, ends_at: true, created_at: true,
          artworks: { select: { id: true, title: true, slug: true, medium: true, status: true } },
          galleries: { select: { id: true, name: true, slug: true } },
        },
        orderBy: [{ created_at: 'desc' }],
        skip,
        take: perPage,
      }),
      this.prisma.consignments.count({ where }),
    ]);

    return {
      data: data.map(({ artworks: artwork, galleries: gallery, ...consignment }) => ({ ...consignment, artwork, gallery })),
      meta: {
        current_page: page,
        last_page: Math.max(1, Math.ceil(Number(total) / perPage)),
        per_page: perPage,
        total: Number(total),
      },
    };
  }

  async getConsignment(consignmentId: number, userId: number, role: string) {
    const consignment = await this.prisma.consignments.findFirst({
      where: { id: BigInt(consignmentId) },
      include: {
        artworks: { select: { id: true, title: true, slug: true, medium: true } },
        galleries: { select: { id: true, name: true, slug: true } },
      },
    });
    if (!consignment) throw new NotFoundException(`Consignment ${consignmentId} not found`);
    if (role !== 'admin' && role !== 'operator' && !isParty(consignment, userId)
        && !(await worksAtGallery(this.prisma, consignment.gallery_id, userId))) {
      throw new ForbiddenException('Access denied');
    }
    return consignment;
  }

  /** The current owner of the artwork, or staff on their behalf, entrusts it to a consignor. */
  async createConsignment(user: AuthenticatedUser, dto: ConsignmentInput) {
    const commission = dto.commission_bps ?? 0;
    if (!Number.isInteger(commission) || commission < 0 || commission > 10_000)
      throw new UnprocessableEntityException('commission_bps must be a whole number from 0 to 10000.');
    const startsAt = dateOrNull(dto.starts_at, 'starts_at');
    const endsAt   = dateOrNull(dto.ends_at, 'ends_at');
    if (startsAt && endsAt && endsAt <= startsAt) throw new UnprocessableEntityException('ends_at must be after starts_at.');

    const ownerId = await currentOwnerId(this.prisma, dto.artwork_id);
    if (!isStaffRole(user.role) && Number(ownerId) !== user.id) throw new ForbiddenException('Only the owner of the artwork may consign it.');
    const consignorId = dto.consignor_id == null ? ownerId : BigInt(dto.consignor_id);
    if (!(await this.prisma.user.findUnique({ where: { id: consignorId }, select: { id: true } })))
      throw new UnprocessableEntityException(`User ${consignorId} does not exist.`);
    if (dto.gallery_id != null && !(await this.prisma.galleries.findUnique({ where: { id: BigInt(dto.gallery_id) }, select: { id: true } })))
      throw new UnprocessableEntityException(`Gallery ${dto.gallery_id} does not exist.`);

    const now = new Date();
    return this.prisma.consignments.create({
      data: {
        artwork_id: BigInt(dto.artwork_id), owner_id: ownerId, consignor_id: consignorId,
        gallery_id: dto.gallery_id == null ? null : BigInt(dto.gallery_id), commission_bps: commission, status: 'draft',
        starts_at: startsAt, ends_at: endsAt, notes: dto.notes ?? null, created_at: now, updated_at: now,
      },
    });
  }

  /** The owner or the consignor starts a consignment. */
  async activate(id: number, user: AuthenticatedUser) {
    return this.withLocked(id, async (tx, c) => {
      if (!isStaffRole(user.role) && !isParty(c, user.id)) throw new ForbiddenException('Access denied');
      return this.start(tx, c, 'consignment.activated', {
        artwork_id: Number(c.artwork_id), owner_id: Number(c.owner_id), consignor_id: Number(c.consignor_id),
      });
    });
  }

  /** The gallery accepts a consignment. */
  async approve(id: number, user: AuthenticatedUser) {
    return this.withLocked(id, async (tx, c) => {
      await this.assertReviewer(tx, c, user);
      return this.start(tx, c, 'consignment.approved', { approved_by: user.id });
    });
  }

  /** The gallery asks for changes. The consignment stays a draft. */
  async requestChanges(id: number, user: AuthenticatedUser, reason: string) {
    if (typeof reason !== 'string' || !reason.trim() || reason.length > 2000)
      throw new UnprocessableEntityException('reason is required, at most 2000 characters.');
    return this.withLocked(id, async (tx, c) => {
      await this.assertReviewer(tx, c, user);
      if (c.status !== 'draft') throw new UnprocessableEntityException(`Cannot request changes with status '${c.status}'.`);
      await this.event(tx, c, 'consignment.changes_requested', { requested_by: user.id, reason }, `:${user.id}:${Date.now()}`);
      return { status: 'changes_requested' };
    });
  }

  /** An active consignment is put up for sale. It has one unfinished lot at a time. */
  async createLot(id: number, user: AuthenticatedUser, dto: ConsignmentLotInput) {
    const prices = lotPrices(dto);
    assertSaleMode(dto.sale_mode, prices.buy_now_price_cents);
    if (dto.currency !== undefined && !/^[A-Z]{3}$/.test(dto.currency)) throw new UnprocessableEntityException('currency must have three letters.');
    const profile = this.splitProfile(dto.split_profile_key, user);

    return this.withLocked(id, async (tx, c) => {
      if (!isStaffRole(user.role) && !isParty(c, user.id) && !(await worksAtGallery(tx, c.gallery_id, user.id, ['owner', 'curator'])))
        throw new ForbiddenException('Access denied');
      if (c.status !== 'active') throw new UnprocessableEntityException(`The consignment must be active (status: ${c.status}).`);
      if (await tx.art_lots.count({ where: { consignment_id: c.id, status: { notIn: [...FINISHED_LOTS] } } }))
        throw new UnprocessableEntityException('The consignment already has an unfinished lot.');
      await assertNotForSale(tx, c.artwork_id);
      if (await currentOwnerId(tx, Number(c.artwork_id)) !== c.owner_id) throw new UnprocessableEntityException('The artwork has a new owner since this consignment began.');

      const revision = await tx.artwork_revisions.findFirst({ where: { artwork_id: c.artwork_id, status: 'active' }, select: { id: true } });
      const now = new Date();
      const lot = await loggedCreate(tx, 'art_lots', () => tx.art_lots.create({
        data: {
          artwork_id: c.artwork_id, consignor_id: c.consignor_id, gallery_id: c.gallery_id, consignment_id: c.id,
          artwork_revision_id: revision?.id ?? null, sale_mode: dto.sale_mode as any, status: 'active',
          split_profile_key: profile, currency: dto.currency ?? 'EUR', starting_bid_cents: 0n, ...prices,
          created_at: now, updated_at: now,
        },
      }));
      await listAgain(tx, c.artwork_id, now);
      await appendDomainEvent(tx, {
        aggregateType: 'ArtLot', aggregateId: lot.id, eventType: 'art_lot.created_from_consignment',
        payload: { consignment_id: Number(c.id), sale_mode: dto.sale_mode, created_by: user.id, gallery_id: c.gallery_id && Number(c.gallery_id) },
        idempotencyKey: `art_lot.from_consignment:${c.id}:${lot.id}`,
      });
      return lot;
    });
  }

  /** Ends a consignment that has nothing for sale. Its draft lots are archived. */
  async terminate(id: number, user: AuthenticatedUser) {
    return this.withLocked(id, async (tx, c) => {
      if (!isStaffRole(user.role) && !isParty(c, user.id)) throw new ForbiddenException('Access denied');
      if (c.status === 'terminated') return c;
      if (c.status === 'completed') throw new UnprocessableEntityException('A completed consignment cannot be terminated.');
      const active = await tx.art_lots.count({ where: { consignment_id: c.id, status: { notIn: [...FINISHED_LOTS, 'draft'] } } });
      if (active) throw new UnprocessableEntityException(`Cannot terminate: the consignment has ${active} active lot(s).`);
      const now = new Date();
      for (const { id: lot } of await tx.art_lots.findMany({ where: { consignment_id: c.id, status: 'draft' }, select: { id: true } }))
        await logged(tx, 'art_lots', lot, () => tx.art_lots.updateMany({ where: { id: lot, status: 'draft' }, data: { status: 'archived', updated_at: now } }));
      return tx.consignments.update({ where: { id: c.id }, data: { status: 'terminated', updated_at: now } });
    });
  }

  private async start(tx: Prisma.TransactionClient, c: consignments, event: string, payload: Record<string, unknown>) {
    if (c.status !== 'draft') throw new UnprocessableEntityException(`Cannot start a consignment with status '${c.status}'.`);
    const now = new Date();
    const updated = await tx.consignments.update({
      where: { id: c.id }, data: { status: 'active', starts_at: c.starts_at ?? now, updated_at: now },
    });
    await this.event(tx, c, event, payload);
    return updated;
  }

  /** Owner or curator of the gallery. Without a gallery only staff review. */
  private async assertReviewer(tx: Prisma.TransactionClient, c: consignments, user: AuthenticatedUser): Promise<void> {
    if (isStaffRole(user.role) || await worksAtGallery(tx, c.gallery_id, user.id, ['owner', 'curator'])) return;
    throw new ForbiddenException('An owner or curator of the gallery has to do this.');
  }

  /** The profile decides how much goes to the fund, so only staff may choose another one. */
  private splitProfile(key: string | undefined, user: AuthenticatedUser): string {
    const standard = 'social_pilot_45_45_10';
    if (key === undefined || key === standard) return standard;
    if (!isStaffRole(user.role)) throw new ForbiddenException('Only staff may choose the split profile.');
    try {
      return SplitProfile.fromKey(key).key;
    } catch (err) {
      throw new UnprocessableEntityException((err as Error).message);
    }
  }

  private event(tx: Prisma.TransactionClient, c: consignments, eventType: string, payload: Record<string, unknown>, suffix = ''): Promise<void> {
    return appendDomainEvent(tx, {
      aggregateType: 'Consignment', aggregateId: c.id, eventType,
      payload: { gallery_id: c.gallery_id && Number(c.gallery_id), ...payload }, idempotencyKey: `${eventType}:${c.id}${suffix}`,
    });
  }

  /** READ COMMITTED: a request that waited for the lock must see what the previous one changed. */
  private withLocked<T>(id: number, work: (tx: Prisma.TransactionClient, c: consignments) => Promise<T>): Promise<T> {
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM consignments WHERE id = ${BigInt(id)} FOR UPDATE`;
      const c = await tx.consignments.findUnique({ where: { id: BigInt(id) } });
      if (!c) throw new NotFoundException(`Consignment ${id} not found`);
      return work(tx, c);
    }, { isolationLevel: 'ReadCommitted' });
  }
}
