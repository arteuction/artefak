import { ForbiddenException, Injectable, Logger, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { oneOf, text } from '../common/input';
import { containing, filterOf, idOf, paged, searchText } from '../common/paged';
import { recordAudit } from './audit';
import { settlementStatementPdf } from '../settlement/settlement-statement';
import type { Prisma } from '@prisma/client';
import { BidGateway } from '../realtime/bid.gateway';
import { assertNotDisputed } from '../settlement/payment-disputes';
import { PrismaService } from '../prisma.service';

const ROLES = ['buyer', 'artist', 'curator', 'operator', 'admin'] as const;
const TRANSFER_STATUSES = ['pending', 'processing', 'dispatched', 'canceled', 'failed'] as const;
type Query = Record<string, unknown>;

const newest = [{ created_at: 'desc' }, { id: 'desc' }];
const SETTLEMENT_STATUSES = ['pending', 'completed', 'refunded', 'partially_refunded'] as const;
const LINE_STATUSES = ['pending', 'processing', 'transferred', 'reversal_pending', 'reversed', 'canceled'] as const;
const RECIPIENTS = ['artist', 'fund', 'ops', 'author', 'co_author'] as const;
const REFUND_STATUSES = ['pending', 'succeeded', 'failed', 'canceled'] as const;

/** A share that has to come back. One that was never paid out is only canceled. */
const BACK_OPEN = { status: 'pending', settlement_lines: { status: { not: 'canceled' } } } satisfies Prisma.refund_linesWhereInput;
const BACK_FAILED = { OR: [{ status: 'failed' }, { transfer_reversal_orders: { is: { status: 'failed' } } }] } satisfies Prisma.refund_linesWhereInput;
/** The same as the two conditions above, for rows that were read already. */
function takeBack(lines: { status: string; settlement_lines: { status: string }; transfer_reversal_orders: { status: string } | null }[]): 'pending' | 'completed' | 'failed' | null {
  if (lines.length === 0) return null;
  if (lines.some((line) => line.status === 'failed' || line.transfer_reversal_orders?.status === 'failed')) return 'failed';
  return lines.some((line) => line.status === 'pending' && line.settlement_lines.status !== 'canceled') ? 'pending' : 'completed';
}

@Injectable()
export class AdminService {
  private readonly logger = new Logger(AdminService.name);

  constructor(private readonly prisma: PrismaService, private readonly live?: BidGateway) {}

  // ── Settlements ──────────────────────────────────────────────────────────────

  async listSettlements(query: Query = {}) {
    const payment = searchText(query);
    const page = await paged(this.prisma.settlements, {
      where: { ...filterOf(query, 'status', SETTLEMENT_STATUSES), ...idOf(query, 'auction_id'), ...(payment && { stripe_payment_intent_id: payment }) } satisfies Prisma.settlementsWhereInput,
      orderBy: newest,
      select: {
        id: true, stripe_payment_intent_id: true, auction_id: true, book_purchase_id: true, gross_cents: true, currency: true, status: true,
        profile_key: true, artist_bps: true, fund_bps: true, ops_bps: true, artist_cents: true, fund_cents: true, ops_cents: true, created_at: true,
      },
    }, query);
    // A direct sale is known only by its payment.
    const direct = page.data.filter((row) => row.auction_id === null && row.book_purchase_id === null).map((row) => row.stripe_payment_intent_id);
    const offers = direct.length === 0 ? [] : await this.prisma.sell_now_offers.findMany({
      where: { stripe_payment_intent_id: { in: direct } },
      select: { id: true, stripe_payment_intent_id: true, art_lots: { select: { artworks: { select: { title: true, slug: true } } } } },
    });
    const sold = new Map(offers.map((offer) => [offer.stripe_payment_intent_id, { id: offer.id, artwork: offer.art_lots.artworks }]));
    return { ...page, data: page.data.map((row) => ({ ...row, offer: sold.get(row.stripe_payment_intent_id) ?? null })) };
  }

  async getSettlement(id: number) {
    const settlement = await this.prisma.settlements.findUnique({
      where: { id: BigInt(id) },
      include: {
        settlement_lines: {
          orderBy: { id: 'asc' },
          select: {
            id: true, recipient_type: true, amount_cents: true, currency: true, user_id: true, stripe_account_id: true,
            status: true, stripe_transfer_id: true, entity_name: true, legal_entity_id: true, users: { select: { name: true } },
            refund_lines: { where: { refunds: { refund_status: 'succeeded' } }, select: { amount_cents: true } },
          },
        },
        refunds: { orderBy: { id: 'asc' }, select: { id: true, amount_cents: true, currency: true, refund_status: true, created_at: true } },
      },
    });
    if (!settlement) throw new NotFoundException(`Settlement ${id} not found`);
    const nameOf = await this.recipientNames(settlement.settlement_lines);
    const payment_disputes = await this.prisma.payment_disputes.findMany({
      where: { stripe_payment_intent_id: settlement.stripe_payment_intent_id }, orderBy: { id: 'asc' },
      select: { id: true, amount_cents: true, currency: true, status: true, reason: true, evidence_due_by: true },
    });
    return {
      ...settlement, payment_disputes,
      // The amount of a line stays as it was sold. What was refunded of it is counted apart.
      settlement_lines: settlement.settlement_lines.map(({ entity_name: _1, users: _2, legal_entity_id: _3, refund_lines, ...line }, i) =>
        ({ ...line, name: nameOf[i], refunded_cents: refund_lines.reduce((sum, { amount_cents }) => sum + amount_cents, 0) })),
    };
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
    const nameOf = await this.recipientNames(s.settlement_lines);
    const settlement_lines = s.settlement_lines.map((line, i) => ({ ...line, name: nameOf[i] }));
    return { name: `settlement-${s.stripe_payment_intent_id}.pdf`, pdf: await settlementStatementPdf({ ...s, settlement_lines }) };
  }

  /** The line of an author has no name of its own, only the number of the user. */
  private async recipientNames(lines: { recipient_type: string; entity_name: string | null; legal_entity_id: bigint | null; users: { name: string } | null }[]): Promise<(string | null)[]> {
    const author = (line: typeof lines[number]) => (line.recipient_type === 'author' || line.recipient_type === 'co_author' ? line.legal_entity_id : null);
    const ids = lines.flatMap((line) => author(line) ?? []);
    const names = new Map(ids.length === 0 ? [] : (await this.prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } })).map((user) => [user.id, user.name]));
    return lines.map((line) => line.entity_name ?? line.users?.name ?? names.get(author(line) ?? 0n) ?? null);
  }

  // ── Ledger ───────────────────────────────────────────────────────────────────

  /**
   * Credits are the shares of sales, debits are refunds. Payouts are not in the ledger. The sums are those of
   * everything, or of one settlement. Different currencies are never added together.
   */
  async listLedger(query: Query = {}) {
    const settlement = idOf(query, 'settlement_id');
    const [page, sums] = await Promise.all([
      paged(this.prisma.ledger_entries, {
        where: { ...filterOf(query, 'type', ['credit', 'debit']), ...settlement }, orderBy: newest,
        select: { id: true, settlement_id: true, type: true, amount_cents: true, currency: true, idempotency_key: true, note: true, created_at: true },
      }, query),
      this.prisma.$queryRaw<{ currency: string; credit_cents: bigint; debit_cents: bigint }[]>`
        SELECT currency, CAST(SUM(IF(type = 'credit', amount_cents, 0)) AS SIGNED) AS credit_cents, CAST(SUM(IF(type = 'debit', amount_cents, 0)) AS SIGNED) AS debit_cents
        FROM ledger_entries WHERE ${settlement.settlement_id ?? null} IS NULL OR settlement_id = ${settlement.settlement_id ?? null} GROUP BY currency ORDER BY currency`,
    ]);
    return { ...page, balances: sums.map((row) => ({ ...row, balance_cents: row.credit_cents - row.debit_cents })) };
  }

  // ── Refunds ──────────────────────────────────────────────────────────────────

  /** `take_back` says whether the shares that were paid out already have come back. `refunds.reconciliation_status` does not: nobody updates it. */
  async listRefunds(query: Query = {}) {
    const { take_back } = filterOf(query, 'take_back', ['pending', 'completed', 'failed']);
    const page = await paged(this.prisma.refunds, {
      where: {
        ...filterOf(query, 'refund_status', REFUND_STATUSES), ...idOf(query, 'settlement_id'),
        ...(take_back === 'failed' && { refund_lines: { some: BACK_FAILED } }),
        ...(take_back === 'pending' && { refund_lines: { some: BACK_OPEN, none: BACK_FAILED } }),
        ...(take_back === 'completed' && { refund_lines: { some: {}, none: { OR: [BACK_OPEN, BACK_FAILED] } } }),
      } satisfies Prisma.refundsWhereInput,
      orderBy: newest,
      select: {
        id: true, stripe_refund_id: true, amount_cents: true, currency: true, is_partial: true, reason: true, refund_status: true, settlement_id: true, created_at: true,
        refund_lines: { select: { status: true, settlement_lines: { select: { status: true } }, transfer_reversal_orders: { select: { status: true } } } },
      },
    }, query);
    return { ...page, data: page.data.map(({ refund_lines, ...refund }) => ({ ...refund, take_back: takeBack(refund_lines) })) };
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

    let changed = false;
    const updated = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`;
      const user = await tx.user.findUnique({ where: { id: BigInt(userId) }, select: { id: true, role: true } });
      if (!user) throw new NotFoundException(`User ${userId} not found`);
      if (role && dto.current_role !== undefined && dto.current_role !== user.role) throw new UnprocessableEntityException(`Somebody else has changed this role to '${user.role}' meanwhile.`);
      if (role && role !== user.role) await recordAudit(tx, actor.id, 'User', user.id, 'user.role_changed', { from: user.role, to: role });
      changed = role !== undefined && role !== user.role;
      return tx.user.update({
        where: { id: user.id }, data: { role, name, updated_at: new Date() },
        select: { id: true, email: true, name: true, role: true, updated_at: true },
      });
    }, { isolationLevel: 'ReadCommitted' });
    // A live connection keeps the rights that it began with. The browser connects again with the new ones.
    if (changed) await this.live?.disconnectUser(userId)
      .catch((error: Error) => this.logger.warn(`Live connections of user ${userId} were not ended: ${error.message}`));
    return updated;
  }

  // ── Transfer outbox ──────────────────────────────────────────────────────────

  /** With the number and the sum of the transfers of each status, as in Laravel. */
  async listTransferOutbox(query: Query = {}) {
    const [page, groups] = await Promise.all([
      paged(this.prisma.transfer_outbox, {
        where: filterOf(query, 'status', TRANSFER_STATUSES), orderBy: { id: 'desc' }, include: { settlement_lines: { select: { settlement_id: true, recipient_type: true, entity_name: true } } },
      }, query),
      this.prisma.transfer_outbox.groupBy({ by: ['status'], _count: true, _sum: { amount_cents: true } }),
    ]);
    return { ...page, data: page.data.map(({ settlement_lines, ...row }) => ({ ...row, ...settlement_lines })), summary: Object.fromEntries(groups.map((g) => [g.status, { cnt: g._count, total_cents: g._sum.amount_cents ?? 0 }])) };
  }

  async getTransferOutboxItem(id: number) {
    const item = await this.prisma.transfer_outbox.findUnique({
      where: { id: BigInt(id) },
      include: { settlement_lines: { select: { id: true, settlement_id: true, recipient_type: true, user_id: true, entity_name: true, amount_cents: true, currency: true, status: true } } },
    });
    if (!item) throw new NotFoundException(`Transfer outbox item ${id} not found`);
    const { settlement_lines: settlement_line, ...row } = item;
    return { ...row, settlement_line };
  }

  // ── Settlement lines / disburse ──────────────────────────────────────────────

  async listSettlementLines(query: Query = {}) {
    return paged(this.prisma.settlement_lines, {
      where: { ...filterOf(query, 'status', LINE_STATUSES), ...filterOf(query, 'recipient_type', RECIPIENTS), ...idOf(query, 'settlement_id') },
      orderBy: { id: 'desc' }, include: { settlements: { select: { id: true, status: true, currency: true } } },
    }, query);
  }

  /**
   * Releases the pending transfer of one line; the transfer cron sends it to Stripe.
   * Never calls Stripe here: only the cron claims the row, sends its idempotency key and
   * records the result, so a second click cannot pay twice.
   */
  async disburseSettlementLine(lineId: number) {
    const line = await this.prisma.settlement_lines.findUnique({
      where: { id: BigInt(lineId) },
      select: { id: true, status: true, settlements: { select: { stripe_payment_intent_id: true } } },
    });
    if (!line) throw new NotFoundException(`Settlement line ${lineId} not found`);
    if (line.status !== 'pending')
      throw new UnprocessableEntityException(`Cannot disburse a line in status [${line.status}].`);
    await assertNotDisputed(this.prisma, line.settlements.stripe_payment_intent_id);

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
