import { ForbiddenException, Injectable, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { logged, loggedCreate } from '../common/activity-log';
import type { consignments, Prisma } from '@prisma/client';
import { FINISHED_LOTS, assertNotForSale, assertSaleMode, currentOwnerId, isStaffRole, lotPrices, splitProfile, worksAtGallery } from '../art-lot/lot-rules';
import { listAgain } from '../art-lot/mark-lot-sold';
import type { AuthenticatedUser } from '../auth/auth.types';
import { euro, moment, optionalText, optionalWhole, text } from '../common/input';
import { filterOf, paged } from '../common/paged';
import { PrismaService } from '../prisma.service';
import { appendDomainEvent } from '../settlement/append-domain-event';

type Json = Record<string, unknown>;

const CONSIGNMENT_STATUSES = ['draft', 'active', 'expired', 'terminated', 'completed'] as const;
const PERSON = { select: { id: true, name: true } } as const;

const momentOrNull = (value: unknown, field: string): Date | null => (value === undefined || value === null || value === '' ? null : moment(value, field));

const isParty = (c: { owner_id: bigint; consignor_id: bigint }, userId: number) =>
  Number(c.owner_id) === userId || Number(c.consignor_id) === userId;

@Injectable()
export class ConsignmentService {
  constructor(private readonly prisma: PrismaService) {}

  /** Staff see all, everybody else those in which they are the owner or the consignor. */
  async listConsignments(userId: number, role: string, query: Json = {}) {
    const { data, meta } = await paged(this.prisma.consignments, {
      where: { ...filterOf(query, 'status', CONSIGNMENT_STATUSES), ...(isStaffRole(role) ? {} : { OR: [{ owner_id: BigInt(userId) }, { consignor_id: BigInt(userId) }] }) },
      select: {
        id: true, artwork_id: true, gallery_id: true, commission_bps: true, status: true, notes: true,
        starts_at: true, ends_at: true, created_at: true,
        artworks: { select: { id: true, title: true, slug: true, medium: true, status: true } },
        galleries: { select: { id: true, name: true, slug: true } },
      },
      orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
    }, query);
    return { data: data.map(({ artworks: artwork, galleries: gallery, ...consignment }) => ({ ...consignment, artwork, gallery })), meta };
  }

  async getConsignment(consignmentId: number, userId: number, role: string) {
    const consignment = await this.prisma.consignments.findFirst({
      where: { id: BigInt(consignmentId) },
      include: {
        artworks: { select: { id: true, title: true, slug: true, medium: true } },
        galleries: { select: { id: true, name: true, slug: true } },
        users_consignments_owner_idTousers: PERSON, users_consignments_consignor_idTousers: PERSON,
      },
    });
    if (!consignment) throw new NotFoundException(`Consignment ${consignmentId} not found`);
    if (role !== 'admin' && role !== 'operator' && !isParty(consignment, userId)
        && !(await worksAtGallery(this.prisma, consignment.gallery_id, userId))) {
      throw new ForbiddenException('Access denied');
    }
    const { artworks: artwork, galleries: gallery, users_consignments_owner_idTousers: owner, users_consignments_consignor_idTousers: consignor, ...rest } = consignment;
    // Somebody was named by number and has not agreed to anything, so only the staff and they themselves see who it is.
    const known = isStaffRole(role) || consignment.consignor_id === consignment.owner_id || Number(consignment.consignor_id) === userId;
    return { ...rest, artwork, gallery, owner, consignor: known ? consignor : { id: consignment.consignor_id, name: null } };
  }

  /** The current owner of the artwork, or staff on their behalf, entrusts it to a consignor. */
  async createConsignment(user: AuthenticatedUser, dto: Json = {}) {
    const commission = optionalWhole(dto.commission_bps, 'commission_bps', 0, 10_000) ?? 0;
    const consignor = optionalWhole(dto.consignor_id, 'consignor_id', 1);
    const gallery = optionalWhole(dto.gallery_id, 'gallery_id', 1);
    const notes = optionalText(dto.notes, 'notes', 2000);
    const startsAt = momentOrNull(dto.starts_at, 'starts_at');
    const endsAt   = momentOrNull(dto.ends_at, 'ends_at');
    if (startsAt && endsAt && endsAt <= startsAt) throw new UnprocessableEntityException('ends_at must be after starts_at.');

    const ownerId = await currentOwnerId(this.prisma, dto.artwork_id);
    if (!isStaffRole(user.role) && Number(ownerId) !== user.id) throw new ForbiddenException('Only the owner of the artwork may consign it.');
    const consignorId = consignor === null ? ownerId : BigInt(consignor);
    if (!(await this.prisma.user.findUnique({ where: { id: consignorId }, select: { id: true } })))
      throw new UnprocessableEntityException(`User ${consignorId} does not exist.`);
    if (gallery !== null && !(await this.prisma.galleries.findUnique({ where: { id: BigInt(gallery) }, select: { id: true } })))
      throw new UnprocessableEntityException(`Gallery ${gallery} does not exist.`);

    const now = new Date();
    return this.prisma.consignments.create({
      data: {
        artwork_id: BigInt(dto.artwork_id as number), owner_id: ownerId, consignor_id: consignorId,
        gallery_id: gallery === null ? null : BigInt(gallery), commission_bps: commission, status: 'draft',
        starts_at: startsAt, ends_at: endsAt, notes, created_at: now, updated_at: now,
      },
    });
  }

  /** The owner or the consignor starts a consignment. When it is for a gallery, the gallery has to agree first. */
  async activate(id: number, user: AuthenticatedUser) {
    return this.withLocked(id, async (tx, c) => {
      if (!isStaffRole(user.role) && !isParty(c, user.id)) throw new ForbiddenException('Access denied');
      if (c.gallery_id !== null) await this.assertReviewer(tx, c, user);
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
  async requestChanges(id: number, user: AuthenticatedUser, dto: Json = {}) {
    const reason = text(dto.reason, 'reason', 2000);
    return this.withLocked(id, async (tx, c) => {
      await this.assertReviewer(tx, c, user);
      if (c.status !== 'draft') throw new UnprocessableEntityException(`Cannot request changes with status '${c.status}'.`);
      await this.event(tx, c, 'consignment.changes_requested', { requested_by: user.id, reason }, `:${user.id}:${Date.now()}`);
      return { status: 'changes_requested' };
    });
  }

  /**
   * An active consignment is put up for sale. It has one unfinished lot at a time. Staff, and an owner or curator of the
   * gallery, put it on sale at once. A lot that somebody else makes is a draft and goes the same way as every other lot.
   */
  async createLot(id: number, user: AuthenticatedUser, dto: Json = {}) {
    const prices = lotPrices(dto);
    const sale_mode = assertSaleMode(dto.sale_mode, prices.buy_now_price_cents);
    const currency = euro(dto.currency);
    const profile = splitProfile(dto.split_profile_key, user, sale_mode);

    return this.withLocked(id, async (tx, c) => {
      const reviewer = await this.isReviewer(tx, c, user);
      if (!reviewer && !isParty(c, user.id)) throw new ForbiddenException('Access denied');
      if (c.status !== 'active') throw new UnprocessableEntityException(`The consignment must be active (status: ${c.status}).`);
      if (c.ends_at && c.ends_at <= new Date()) throw new UnprocessableEntityException('The consignment has ended.');
      if (c.starts_at && c.starts_at > new Date()) throw new UnprocessableEntityException('The consignment has not begun yet.');
      if (await tx.art_lots.count({ where: { consignment_id: c.id, status: { notIn: [...FINISHED_LOTS] } } }))
        throw new UnprocessableEntityException('The consignment already has an unfinished lot.');
      await assertNotForSale(tx, c.artwork_id);
      if (await currentOwnerId(tx, Number(c.artwork_id)) !== c.owner_id) throw new UnprocessableEntityException('The artwork has a new owner since this consignment began.');

      const revision = await tx.artwork_revisions.findFirst({ where: { artwork_id: c.artwork_id, status: 'active' }, select: { id: true } });
      const now = new Date();
      const lot = await loggedCreate(tx, 'art_lots', () => tx.art_lots.create({
        data: {
          artwork_id: c.artwork_id, consignor_id: c.consignor_id, gallery_id: c.gallery_id, consignment_id: c.id,
          artwork_revision_id: revision?.id ?? null, sale_mode, status: reviewer ? 'active' : 'draft',
          split_profile_key: profile, currency, starting_bid_cents: 0n, ...prices,
          created_at: now, updated_at: now,
        },
      }));
      if (reviewer) await listAgain(tx, c.artwork_id, now);
      await appendDomainEvent(tx, {
        aggregateType: 'ArtLot', aggregateId: lot.id, eventType: 'art_lot.created_from_consignment',
        payload: { consignment_id: Number(c.id), sale_mode, created_by: user.id, gallery_id: c.gallery_id && Number(c.gallery_id) },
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
  private async isReviewer(tx: Prisma.TransactionClient, c: consignments, user: AuthenticatedUser): Promise<boolean> {
    return isStaffRole(user.role) || worksAtGallery(tx, c.gallery_id, user.id, ['owner', 'curator']);
  }

  private async assertReviewer(tx: Prisma.TransactionClient, c: consignments, user: AuthenticatedUser): Promise<void> {
    if (await this.isReviewer(tx, c, user)) return;
    throw new ForbiddenException('An owner or curator of the gallery has to do this.');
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
