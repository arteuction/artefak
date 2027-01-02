import { ForbiddenException, Injectable, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { oneOf, text } from '../common/input';
import { containing, filterOf, paged, searchText } from '../common/paged';
import { recordAudit } from './audit';
import { settlementStatementPdf } from '../settlement/settlement-statement';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma.service';

const ROLES = ['buyer', 'artist', 'curator', 'operator', 'admin'] as const;
const TRANSFER_STATUSES = ['pending', 'processing', 'dispatched', 'canceled', 'failed'] as const;
type Query = Record<string, unknown>;

@Injectable()
export class AdminService {
  constructor(private readonly prisma: PrismaService) {}

  // ── Settlements ──────────────────────────────────────────────────────────────

  async listSettlements(page = 1, perPage = 20) {
    const skip = (page - 1) * perPage;
    const [data, total] = await this.prisma.$transaction([
      this.prisma.settlements.findMany({
        orderBy: [{ created_at: 'desc' }],
        select: {
          id: true, profile_key: true, gross_cents: true, currency: true,
          status: true, stripe_payment_intent_id: true, created_at: true,
        },
        skip,
        take: perPage,
      }),
      this.prisma.settlements.count(),
    ]);
    return { data, meta: { current_page: page, last_page: Math.max(1, Math.ceil(total / perPage)), per_page: perPage, total } };
  }

  async getSettlement(id: number) {
    const s = await this.prisma.settlements.findUnique({
      where: { id: BigInt(id) },
      include: {
        settlement_lines: {
          select: {
            id: true, recipient_type: true, amount_cents: true, currency: true,
            user_id: true, stripe_account_id: true,
          },
        },
      },
    });
    if (!s) throw new NotFoundException(`Settlement ${id} not found`);
    return s;
  }

  /** The statement of one settlement as PDF, for accounting. */
  async settlementStatement(id: number): Promise<{ name: string; pdf: Buffer }> {
    const s = await this.prisma.settlements.findUnique({
      where: { id: BigInt(id) },
      include: {
        settlement_lines: { orderBy: { id: 'asc' }, include: { users: { select: { name: true } } } },
        refunds: { orderBy: { id: 'asc' } },
      },
    });
    if (!s) throw new NotFoundException(`Settlement ${id} not found`);
    const settlement_lines = s.settlement_lines.map((line) => ({ ...line, name: line.entity_name ?? line.users?.name ?? null }));
    return { name: `settlement-${s.stripe_payment_intent_id}.pdf`, pdf: await settlementStatementPdf({ ...s, settlement_lines }) };
  }

  // ── Ledger ───────────────────────────────────────────────────────────────────

  async listLedger(page = 1, perPage = 20) {
    const skip = (page - 1) * perPage;
    const [data, total] = await this.prisma.$transaction([
      this.prisma.ledger_entries.findMany({
        orderBy: [{ created_at: 'desc' }],
        select: {
          id: true, type: true, amount_cents: true, currency: true,
          idempotency_key: true, note: true, created_at: true,
        },
        skip,
        take: perPage,
      }),
      this.prisma.ledger_entries.count(),
    ]);
    return { data, meta: { current_page: page, last_page: Math.max(1, Math.ceil(total / perPage)), per_page: perPage, total } };
  }

  // ── Refunds ──────────────────────────────────────────────────────────────────

  async listRefunds(page = 1, perPage = 20) {
    const skip = (page - 1) * perPage;
    const [data, total] = await this.prisma.$transaction([
      this.prisma.refunds.findMany({
        orderBy: [{ created_at: 'desc' }],
        select: {
          id: true, stripe_refund_id: true, amount_cents: true, currency: true,
          reason: true, refund_status: true, settlement_id: true, created_at: true,
        },
        skip,
        take: perPage,
      }),
      this.prisma.refunds.count(),
    ]);
    return { data, meta: { current_page: page, last_page: Math.max(1, Math.ceil(total / perPage)), per_page: perPage, total } };
  }

  // ── Users ────────────────────────────────────────────────────────────────────

  /** `q` looks for a name or an address, `email` (as in Laravel) only for an address. */
  listUsers(query: Query = {}) {
    const q = searchText(query);
    const where: Prisma.UserWhereInput = {
      ...filterOf(query, 'role', ROLES),
      ...(typeof query.email === 'string' && query.email !== '' && { email: containing(query.email) }),
      ...(q && { OR: [{ name: containing(q) }, { email: containing(q) }] }),
    };
    return paged(this.prisma.user, {
      where, orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
      select: { id: true, email: true, name: true, role: true, email_verified_at: true, created_at: true },
    }, query);
  }

  async getUser(userId: number) {
    const u = await this.prisma.user.findUnique({
      where: { id: BigInt(userId) },
      select: {
        id: true, email: true, name: true, role: true,
        email_verified_at: true, created_at: true, updated_at: true,
      },
    });
    if (!u) throw new NotFoundException(`User ${userId} not found`);
    return u;
  }

  /** Operators may correct a name. Only an admin changes roles, and never their own. */
  /** `current_role` is what the admin saw. Without it a role that a colleague has just changed would be lost. */
  async updateUser(userId: number, dto: { role?: string; name?: string; current_role?: string }, actor: { id: number; role: string }) {
    const role = dto?.role === undefined ? undefined : oneOf(dto.role, 'role', ROLES);
    const name = dto?.name === undefined ? undefined : text(dto.name, 'name', 255);
    if (role && actor.role !== 'admin') throw new ForbiddenException('Only an admin can change roles.');
    if (role && actor.id === userId) throw new UnprocessableEntityException('You cannot change your own role.');

    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`;
      const user = await tx.user.findUnique({ where: { id: BigInt(userId) }, select: { id: true, role: true } });
      if (!user) throw new NotFoundException(`User ${userId} not found`);
      if (role && dto.current_role !== undefined && dto.current_role !== user.role) throw new UnprocessableEntityException(`Somebody else has changed this role to '${user.role}' meanwhile.`);
      if (role && role !== user.role) await recordAudit(tx, actor.id, 'User', user.id, 'user.role_changed', { from: user.role, to: role });
      return tx.user.update({
        where: { id: user.id }, data: { role, name, updated_at: new Date() },
        select: { id: true, email: true, name: true, role: true, updated_at: true },
      });
    }, { isolationLevel: 'ReadCommitted' });
  }

  // ── Transfer outbox ──────────────────────────────────────────────────────────

  /** With the number and the sum of the transfers of each status, as in Laravel. */
  async listTransferOutbox(query: Query = {}) {
    const [page, groups] = await Promise.all([
      paged(this.prisma.transfer_outbox, { where: filterOf(query, 'status', TRANSFER_STATUSES), orderBy: { id: 'desc' } }, query),
      this.prisma.transfer_outbox.groupBy({ by: ['status'], _count: true, _sum: { amount_cents: true } }),
    ]);
    return { ...page, summary: Object.fromEntries(groups.map((g) => [g.status, { cnt: g._count, total_cents: g._sum.amount_cents ?? 0 }])) };
  }

  async getTransferOutboxItem(id: number) {
    const item = await this.prisma.transfer_outbox.findUnique({ where: { id: BigInt(id) } });
    if (!item) throw new NotFoundException(`Transfer outbox item ${id} not found`);
    return item;
  }

  // ── Settlement lines / disburse ──────────────────────────────────────────────

  async listSettlementLines(page = 1, perPage = 20) {
    const skip = (page - 1) * perPage;
    const [data, total] = await this.prisma.$transaction([
      this.prisma.settlement_lines.findMany({
        orderBy: [{ id: 'desc' }],
        include: { settlements: { select: { id: true, status: true, currency: true } } },
        skip,
        take: perPage,
      }),
      this.prisma.settlement_lines.count(),
    ]);
    return { data, meta: { current_page: page, last_page: Math.max(1, Math.ceil(total / perPage)), per_page: perPage, total } };
  }

  /**
   * Releases the pending transfer of one line; the transfer cron sends it to Stripe.
   * Never calls Stripe here: only the cron claims the row, sends its idempotency key and
   * records the result, so a second click cannot pay twice.
   */
  async disburseSettlementLine(lineId: number) {
    const line = await this.prisma.settlement_lines.findUnique({
      where: { id: BigInt(lineId) },
      select: { id: true, status: true },
    });
    if (!line) throw new NotFoundException(`Settlement line ${lineId} not found`);
    if (line.status !== 'pending')
      throw new UnprocessableEntityException(`Cannot disburse a line in status [${line.status}].`);

    const outbox = await this.prisma.transfer_outbox.findFirst({
      where: { settlement_line_id: line.id, status: 'pending' },
      orderBy: { id: 'desc' },
      select: { id: true },
    });
    const now = new Date();
    const released = outbox && await this.prisma.transfer_outbox.updateMany({
      where: { id: outbox.id, status: 'pending' },
      data:  { next_attempt_at: now, updated_at: now },
    });
    if (!outbox || released?.count !== 1)
      throw new UnprocessableEntityException('No pending transfer_outbox row found for this settlement line.');

    return { message: 'Transfer queued.', outbox_id: Number(outbox.id), line_id: lineId };
  }
}
