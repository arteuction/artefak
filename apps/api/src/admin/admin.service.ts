import { ForbiddenException, Injectable, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { logged, loggedCreate } from '../common/activity-log';
import { oneOf, text } from '../common/input';
import { containing, filterOf, paged, searchText } from '../common/paged';
import { recordAudit } from './audit';
import { settlementStatementPdf } from '../settlement/settlement-statement';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma.service';
import { CloseAuctionItemService } from '../auction/close-auction-item.service';

const ROLES = ['buyer', 'artist', 'curator', 'operator', 'admin'] as const;
const TRANSFER_STATUSES = ['pending', 'processing', 'dispatched', 'canceled', 'failed'] as const;
type Query = Record<string, unknown>;

@Injectable()
export class AdminService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly closeItem: CloseAuctionItemService,
  ) {}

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

  // ── Auctions admin ───────────────────────────────────────────────────────────

  async createAuction(dto: { title: string; slug: string; starts_at: string; ends_at: string; ruleset_id?: number }) {
    const now = new Date();
    return loggedCreate(this.prisma, 'auction', (tx) => tx.auction.create({
      data: {
        title: dto.title,
        slug: dto.slug,
        starts_at: new Date(dto.starts_at),
        ends_at: new Date(dto.ends_at),
        status: 'draft' as any,
        ruleset_id: dto.ruleset_id ? BigInt(dto.ruleset_id) : null,
        created_at: now,
        updated_at: now,
      },
      select: { id: true, title: true, slug: true, status: true, starts_at: true, ends_at: true },
    }));
  }

  async updateAuction(auctionId: number, dto: { title?: string; starts_at?: string; ends_at?: string }) {
    const auction = await this.prisma.auction.findUnique({ where: { id: BigInt(auctionId) } });
    if (!auction) throw new NotFoundException(`Auction ${auctionId} not found`);
    return logged(this.prisma, 'auction', auction.id, (tx) => tx.auction.update({
      where: { id: auction.id },
      data: {
        ...(dto.title && { title: dto.title }),
        ...(dto.starts_at && { starts_at: new Date(dto.starts_at) }),
        ...(dto.ends_at && { ends_at: new Date(dto.ends_at) }),
      },
      select: { id: true, title: true, status: true, starts_at: true, ends_at: true },
    }));
  }

  /** draft → published. Visible to the public, bidding not open yet. */
  async publishAuction(auctionId: number) {
    const id = await this.requireAuctionStatus(auctionId, 'draft', 'publish');
    const pending = await this.prisma.auctionItem.count({ where: { auction_id: id, status: 'pending' } });
    if (pending === 0) throw new UnprocessableEntityException('Auction must have at least one pending item before publishing.');
    return logged(this.prisma, 'auction', id, (tx) => tx.auction.update({ where: { id }, data: { status: 'published' }, select: { id: true, status: true } }));
  }

  /** published → live. Opens all pending items for bidding. */
  async openAuction(auctionId: number) {
    const id = await this.requireAuctionStatus(auctionId, 'published', 'open');
    return logged(this.prisma, 'auction', id, async (tx) => {
      const auction = await tx.auction.update({ where: { id }, data: { status: 'live' }, select: { id: true, status: true } });
      await tx.auctionItem.updateMany({ where: { auction_id: id, status: 'pending' }, data: { status: 'open' } });
      return auction;
    });
  }

  /** live → closed. Closes every open lot first, so each one gets its winner. */
  async closeAuction(auctionId: number) {
    const id = await this.requireAuctionStatus(auctionId, 'live', 'close');
    const open = await this.prisma.auctionItem.findMany({ where: { auction_id: id, status: 'open' }, select: { id: true } });
    for (const item of open) await this.closeItem.execute(item.id);
    return logged(this.prisma, 'auction', id, (tx) => tx.auction.update({ where: { id }, data: { status: 'closed' }, select: { id: true, status: true } }));
  }

  private async requireAuctionStatus(auctionId: number, status: string, action: string): Promise<bigint> {
    const auction = await this.prisma.auction.findUnique({ where: { id: BigInt(auctionId) }, select: { id: true, status: true } });
    if (!auction) throw new NotFoundException(`Auction ${auctionId} not found`);
    if (auction.status !== status)
      throw new UnprocessableEntityException(`Auction must be in [${status}] to ${action}. Current status: [${auction.status}].`);
    return auction.id;
  }

  async addAuctionItem(auctionId: number, dto: { art_lot_id: number; lot_number: number; bid_increment_cents?: number }) {
    const auction = await this.prisma.auction.findUnique({ where: { id: BigInt(auctionId) } });
    if (!auction) throw new NotFoundException(`Auction ${auctionId} not found`);

    const artLot = await this.prisma.art_lots.findUnique({ where: { id: BigInt(dto.art_lot_id) } });
    if (!artLot) throw new NotFoundException(`ArtLot ${dto.art_lot_id} not found`);

    return this.prisma.auctionItem.create({
      data: {
        auction_id:          BigInt(auctionId),
        art_lot_id:          BigInt(dto.art_lot_id),
        lot_number:          dto.lot_number,
        bid_increment_cents: dto.bid_increment_cents ? BigInt(dto.bid_increment_cents) : null,
        status:              'pending' as any,
        created_at:          new Date(),
        updated_at:          new Date(),
      },
      select: {
        id: true, auction_id: true, art_lot_id: true,
        lot_number: true, bid_increment_cents: true, status: true,
      },
    });
  }

  async removeAuctionItem(auctionId: number, itemId: number) {
    const item = await this.prisma.auctionItem.findFirst({
      where: { id: BigInt(itemId), auction_id: BigInt(auctionId) },
      select: { id: true, status: true },
    });
    if (!item) throw new NotFoundException(`Auction item ${itemId} not found in auction ${auctionId}`);
    if ((item.status as string) !== 'pending') {
      throw new NotFoundException(`Cannot remove item with status '${item.status as string}' — only pending items may be removed`);
    }
    await this.prisma.auctionItem.delete({ where: { id: BigInt(itemId) } });
    return { removed: true, item_id: itemId };
  }

}
