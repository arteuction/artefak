import { ForbiddenException, Injectable, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import type { disputes, Prisma } from '@prisma/client';
import { isStaffRole } from '../art-lot/lot-rules';
import { filterOf } from '../common/paged';
import { PrismaService } from '../prisma.service';
import { appendDomainEvent } from '../settlement/append-domain-event';

const DISPUTE_STATUSES = ['open', 'under_review', 'resolved', 'dismissed'] as const;
const TYPES = ['condition_mismatch', 'damage_after_delivery', 'unauthorized_sale', 'title_dispute', 'payment_dispute', 'other'];
const EVIDENCE_TYPES = ['document', 'photo', 'message_log', 'condition_report', 'other'];
const SUBJECTS = ['art_lot_id', 'auction_item_id', 'sell_now_offer_id', 'ownership_transfer_id'] as const;

export type DisputeInput = { type: string; description: string } & Partial<Record<typeof SUBJECTS[number], number | null>>;

function requireText(value: unknown, field: string, max = 5000): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max)
    throw new UnprocessableEntityException(`${field} is required, at most ${max} characters.`);
  return value;
}
function requireOneOf(value: unknown, field: string, allowed: string[]): string {
  if (typeof value !== 'string' || !allowed.includes(value)) throw new UnprocessableEntityException(`${field} must be one of: ${allowed.join(', ')}.`);
  return value;
}
const isClosed = (dispute: disputes) => dispute.status === 'resolved' || dispute.status === 'dismissed';

@Injectable()
export class DisputeService {
  constructor(private readonly prisma: PrismaService) {}

  async listDisputes(userId: number, role: string, page = 1, perPage = 20, filter: { status?: string; type?: string } = {}) {
    const skip = (page - 1) * perPage;
    // Admin/operator sees all; regular user sees disputes they opened
    const where = {
      ...filterOf(filter, 'status', DISPUTE_STATUSES), ...filterOf(filter, 'type', TYPES),
      ...(isStaffRole(role) ? {} : { opened_by: BigInt(userId) }),
    };

    const [data, total] = await this.prisma.$transaction([
      this.prisma.disputes.findMany({
        where,
        select: {
          id: true, type: true, status: true, description: true,
          art_lot_id: true, auction_item_id: true, sell_now_offer_id: true,
          assigned_to: true, resolved_at: true, created_at: true,
        },
        orderBy: [{ created_at: 'desc' }],
        skip,
        take: perPage,
      }),
      this.prisma.disputes.count({ where }),
    ]);

    return {
      data,
      meta: {
        current_page: page,
        last_page: Math.max(1, Math.ceil(Number(total) / perPage)),
        per_page: perPage,
        total: Number(total),
      },
    };
  }

  async getDispute(disputeId: number, userId: number, role: string) {
    const dispute = await this.prisma.disputes.findFirst({
      where: { id: BigInt(disputeId) },
    });
    if (!dispute) throw new NotFoundException(`Dispute ${disputeId} not found`);
    if (!isStaffRole(role) && Number(dispute.opened_by) !== userId) throw new ForbiddenException('Access denied');
    const evidence = await this.prisma.dispute_evidence.findMany({ where: { dispute_id: dispute.id }, orderBy: [{ id: 'asc' }] });
    return { ...dispute, evidence };
  }

  /** A dispute is about exactly one lot, auction item, offer or transfer. */
  async createDispute(userId: number, dto: DisputeInput) {
    const type = requireOneOf(dto.type, 'type', TYPES);
    const description = requireText(dto.description, 'description');
    const given = SUBJECTS.filter((field) => dto[field] != null);
    if (given.length !== 1) throw new UnprocessableEntityException(`Give exactly one of: ${SUBJECTS.join(', ')}.`);
    const [field] = given;
    if (!Number.isSafeInteger(dto[field])) throw new UnprocessableEntityException(`${field} must be an id.`);
    const subject = { [field]: BigInt(dto[field]!) };
    await this.assertExists(field, subject[field]);

    return this.prisma.$transaction(async (tx) => {
      if (await tx.disputes.count({ where: { type, status: 'open', ...subject } }))
        throw new UnprocessableEntityException(`There is already an open dispute of type '${type}' for this subject.`);
      const now = new Date();
      const dispute = await tx.disputes.create({
        data: { type, description, opened_by: BigInt(userId), status: 'open', ...subject, created_at: now, updated_at: now },
      });
      await this.event(tx, dispute, 'dispute.opened', { type, opened_by: userId, subject: { [field]: dto[field] } });
      return dispute;
    });
  }

  async assignDispute(disputeId: number, role: string, assigneeId: number) {
    this.assertStaff(role);
    const assignee = Number.isSafeInteger(assigneeId)
      ? await this.prisma.user.findUnique({ where: { id: BigInt(assigneeId) }, select: { id: true } }) : null;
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

  async resolveDispute(disputeId: number, userId: number, role: string, dto: { outcome: string; resolution: string }) {
    this.assertStaff(role);
    const outcome = requireOneOf(dto.outcome, 'outcome', ['resolved', 'dismissed']);
    const resolution = requireText(dto.resolution, 'resolution');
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
  async attachEvidence(disputeId: number, userId: number, role: string, dto: { type: string; document_path?: string; notes?: string }) {
    const type = requireOneOf(dto.type, 'type', EVIDENCE_TYPES);
    if (dto.document_path != null) requireText(dto.document_path, 'document_path', 500);
    return this.withOpenDispute(disputeId, async (tx, dispute) => {
      const now = new Date();
      return tx.dispute_evidence.create({
        data: {
          dispute_id: dispute.id, submitted_by: BigInt(userId), type, document_path: dto.document_path ?? null,
          notes: dto.notes ?? null, created_at: now, updated_at: now,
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
