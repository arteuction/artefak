import { ForbiddenException, Injectable, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import type { disputes, Prisma } from '@prisma/client';
import { isStaffRole } from '../art-lot/lot-rules';
import { oneOf, optionalText, text, whole } from '../common/input';
import { filterOf, paged } from '../common/paged';
import { PrismaService } from '../prisma.service';
import { disputedWorks } from './disputed-works';
import { appendDomainEvent } from '../settlement/append-domain-event';

const DISPUTE_STATUSES = ['open', 'under_review', 'resolved', 'dismissed'] as const;
const TYPES = ['condition_mismatch', 'damage_after_delivery', 'unauthorized_sale', 'title_dispute', 'payment_dispute', 'other'];
const EVIDENCE_TYPES = ['document', 'photo', 'message_log', 'condition_report', 'other'];
const SUBJECTS = ['art_lot_id', 'auction_item_id', 'sell_now_offer_id', 'ownership_transfer_id'] as const;

type Json = Record<string, unknown>;

const isClosed = (dispute: disputes) => dispute.status === 'resolved' || dispute.status === 'dismissed';

@Injectable()
export class DisputeService {
  constructor(private readonly prisma: PrismaService) {}

  /** Staff see all, or with `mine` only their own. Everybody else sees the disputes that they opened. */
  async listDisputes(userId: number, role: string, query: Json = {}) {
    const page = await paged(this.prisma.disputes, {
      where: { ...filterOf(query, 'status', DISPUTE_STATUSES), ...filterOf(query, 'type', TYPES), ...(isStaffRole(role) && query.mine !== '1' ? {} : { opened_by: BigInt(userId) }) },
      select: {
        id: true, type: true, status: true, description: true, resolution: true,
        art_lot_id: true, auction_item_id: true, sell_now_offer_id: true, ownership_transfer_id: true,
        assigned_to: true, resolved_at: true, created_at: true,
      },
      orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
    }, query);
    const work = await disputedWorks(this.prisma, page.data, isStaffRole(role) ? undefined : BigInt(userId));
    return { ...page, data: page.data.map((dispute) => ({ ...dispute, artwork: work(dispute) })) };
  }

  async getDispute(disputeId: number, userId: number, role: string) {
    const dispute = await this.prisma.disputes.findUnique({ where: { id: BigInt(disputeId) } });
    if (!dispute) throw new NotFoundException(`Dispute ${disputeId} not found`);
    if (!isStaffRole(role) && Number(dispute.opened_by) !== userId) throw new ForbiddenException('Access denied');
    const [evidence, people] = await Promise.all([
      this.prisma.dispute_evidence.findMany({ where: { dispute_id: dispute.id }, orderBy: [{ id: 'asc' }] }),
      this.prisma.user.findMany({ where: { id: { in: [dispute.opened_by, dispute.assigned_to].filter((id) => id !== null) } }, select: { id: true, name: true } }),
    ]);
    const person = (id: bigint | null) => people.find((one) => one.id === id) ?? null;
    return { ...dispute, opener: person(dispute.opened_by), assignee: person(dispute.assigned_to), evidence };
  }

  /** A dispute is about exactly one lot, auction item, offer or transfer. A dispute of somebody else does not stand in the way. */
  async createDispute(userId: number, dto: Json = {}) {
    const type = oneOf(dto.type, 'type', TYPES);
    const description = text(dto.description, 'description', 5000);
    const given = SUBJECTS.filter((field) => dto[field] != null);
    if (given.length !== 1) throw new UnprocessableEntityException(`Give exactly one of: ${SUBJECTS.join(', ')}.`);
    const [field] = given;
    const subject = { [field]: BigInt(whole(dto[field], field, 1)) };
    await this.assertExists(field, subject[field]);

    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`; // one request of a person at a time
      if (await tx.disputes.count({ where: { type, status: 'open', opened_by: BigInt(userId), ...subject } }))
        throw new UnprocessableEntityException(`You already have an open dispute of type '${type}' for this subject.`);
      const now = new Date();
      const dispute = await tx.disputes.create({
        data: { type, description, opened_by: BigInt(userId), status: 'open', ...subject, created_at: now, updated_at: now },
      });
      await this.event(tx, dispute, 'dispute.opened', { type, opened_by: userId, subject: { [field]: dto[field] } });
      return dispute;
    }, { isolationLevel: 'ReadCommitted' });
  }

  async assignDispute(disputeId: number, role: string, dto: Json = {}) {
    this.assertStaff(role);
    const assigneeId = whole(dto.user_id, 'user_id', 1);
    const assignee = await this.prisma.user.findUnique({ where: { id: BigInt(assigneeId) }, select: { id: true } });
    if (!assignee) throw new UnprocessableEntityException('user_id must be an existing user.');
    return this.withOpenDispute(disputeId, async (tx, dispute) => {
      if (dispute.assigned_to === assignee.id && dispute.status === 'under_review') return dispute;
      const updated = await tx.disputes.update({
        where: { id: dispute.id }, data: { assigned_to: assignee.id, status: 'under_review', updated_at: new Date() },
      });
      await this.event(tx, dispute, 'dispute.assigned', { assigned_to: assigneeId }, `:${assigneeId}:${Date.now()}`);
      return updated;
    });
  }

  async resolveDispute(disputeId: number, userId: number, role: string, dto: Json = {}) {
    this.assertStaff(role);
    const outcome = oneOf(dto.outcome, 'outcome', ['resolved', 'dismissed']);
    const resolution = text(dto.resolution, 'resolution', 5000);
    return this.withOpenDispute(disputeId, async (tx, dispute) => {
      const now = new Date();
      const updated = await tx.disputes.update({
        where: { id: dispute.id }, data: { status: outcome, resolution, resolved_at: now, resolved_by: BigInt(userId), updated_at: now },
      });
      await this.event(tx, dispute, `dispute.${outcome}`, { resolved_by: userId, resolution });
      return updated;
    });
  }

  /** The person who opened the dispute, or staff. */
  async attachEvidence(disputeId: number, userId: number, role: string, dto: Json = {}) {
    const type = oneOf(dto.type, 'type', EVIDENCE_TYPES);
    const document_path = optionalText(dto.document_path, 'document_path', 500);
    const notes = optionalText(dto.notes, 'notes', 5000);
    return this.withOpenDispute(disputeId, async (tx, dispute) => {
      const now = new Date();
      return tx.dispute_evidence.create({
        data: {
          dispute_id: dispute.id, submitted_by: BigInt(userId), type, document_path, notes, created_at: now, updated_at: now,
        },
      });
    }, (dispute) => {
      if (!isStaffRole(role) && Number(dispute.opened_by) !== userId) throw new ForbiddenException('Access denied');
    });
  }

  private assertStaff(role: string): void {
    if (!isStaffRole(role)) throw new ForbiddenException('Insufficient permissions');
  }

  private async assertExists(field: typeof SUBJECTS[number], id: bigint): Promise<void> {
    const where = { where: { id }, select: { id: true } };
    const row = field === 'art_lot_id' ? await this.prisma.art_lots.findUnique(where)
      : field === 'auction_item_id' ? await this.prisma.auctionItem.findUnique(where)
      : field === 'sell_now_offer_id' ? await this.prisma.sell_now_offers.findUnique(where)
      : await this.prisma.ownership_transfers.findUnique(where);
    if (!row) throw new UnprocessableEntityException(`${field} does not exist.`);
  }

  private event(tx: Prisma.TransactionClient, dispute: disputes, eventType: string, payload: Record<string, unknown>, suffix = ''): Promise<void> {
    return appendDomainEvent(tx, {
      aggregateType: 'Dispute', aggregateId: dispute.id, eventType, payload, idempotencyKey: `${eventType}:${dispute.id}${suffix}`,
    });
  }

  /** READ COMMITTED: a request that waited for the lock must see what the previous one changed. */
  private withOpenDispute<T>(
    id: number, work: (tx: Prisma.TransactionClient, dispute: disputes) => Promise<T>, authorize: (dispute: disputes) => void = () => {},
  ): Promise<T> {
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM disputes WHERE id = ${BigInt(id)} FOR UPDATE`;
      const dispute = await tx.disputes.findUnique({ where: { id: BigInt(id) } });
      if (!dispute) throw new NotFoundException(`Dispute ${id} not found`);
      authorize(dispute);
      if (isClosed(dispute)) throw new UnprocessableEntityException(`The dispute is already ${dispute.status}.`);
      return work(tx, dispute);
    }, { isolationLevel: 'ReadCommitted' });
  }
}
