import { Injectable, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { day, flag, oneOf, optionalText, text, whole } from '../common/input';
import { filters, paged } from '../common/paged';
import { PrismaService } from '../prisma.service';
import { recordAudit } from './audit';

type Query = Record<string, any>;
const newest = [{ created_at: 'desc' }, { id: 'desc' }];
const TIE_POLICIES     = ['first_wins', 'last_wins', 'admin_decides'] as const;
const MAX_BID_POLICIES = ['disabled', 'enabled', 'required'] as const;

/** Audit log, rulesets, split profiles, reconciliation, payouts, evidence and domain events for staff. */
@Injectable()
export class BackOfficeService {
  constructor(private readonly prisma: PrismaService) {}

  // ── Audit log ──────────────────────────────────────────────────────────────

  async auditLog(query: Query) {
    const where: Query = filters(query, 'subject_type', 'action');
    for (const field of ['subject_id', 'actor_id']) if (query[field]) where[field] = id(query[field], field);
    const page = await paged(this.prisma.admin_audit_log, { where, orderBy: newest, include: ACTOR }, query);
    return { ...page, data: page.data.map(withPayload) };
  }

  async auditEntry(entryId: number) {
    return { data: withPayload(found(await this.prisma.admin_audit_log.findUnique({ where: { id: BigInt(entryId) }, include: ACTOR }))) };
  }

  // ── Rulesets ───────────────────────────────────────────────────────────────

  async rulesets() {
    return { data: await this.prisma.auction_rulesets.findMany({ orderBy: { id: 'desc' } }) };
  }

  async ruleset(rulesetId: number) {
    return { data: found(await this.prisma.auction_rulesets.findUnique({ where: { id: BigInt(rulesetId) } })) };
  }

  async createRuleset(dto: Query) {
    const now = new Date();
    return { data: await this.prisma.auction_rulesets.create({
      data: { ...rulesetFields(dto), name: text(dto?.name, 'name', 100), created_at: now, updated_at: now },
    }) };
  }

  /** The rules of an auction must not change while people bid, or afterwards. */
  async updateRuleset(rulesetId: number, dto: Query) {
    const data = rulesetFields(dto);
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM auction_rulesets WHERE id = ${rulesetId} FOR UPDATE`;
      found(await tx.auction_rulesets.findUnique({ where: { id: BigInt(rulesetId) }, select: { id: true } }));
      if (await tx.auction.count({ where: { ruleset_id: BigInt(rulesetId), status: { in: ['live', 'closed'] } } }))
        throw new UnprocessableEntityException('Cannot update a ruleset attached to live or closed auctions.');
      return { data: await tx.auction_rulesets.update({ where: { id: BigInt(rulesetId) }, data: { ...data, updated_at: new Date() } }) };
    }, { isolationLevel: 'ReadCommitted' });
  }

  // ── Split profiles ─────────────────────────────────────────────────────────
  // A register only: in both applications settlements read the shares from the code.

  splitProfiles(query: Query) {
    return paged(this.prisma.split_profiles, { where: filters(query, 'profile_key', 'status'), orderBy: [{ profile_key: 'asc' }, { version: 'desc' }] }, query);
  }

  async createSplitProfile(actorId: number, dto: Query) {
    const key = text(dto?.profile_key, 'profile_key', 60);
    if (!/^[a-z0-9_-]+$/.test(key)) throw new UnprocessableEntityException('profile_key may have only a-z, 0-9, _ and -.');
    const shares = {
      artist_bps: whole(dto.artist_bps, 'artist_bps', 0, 10_000), fund_bps: whole(dto.fund_bps, 'fund_bps', 0, 10_000),
      ops_bps: whole(dto.ops_bps, 'ops_bps', 0, 10_000),
    };
    const total = shares.artist_bps + shares.fund_bps + shares.ops_bps;
    if (total !== 10_000) throw new UnprocessableEntityException(`artist_bps + fund_bps + ops_bps must equal 10000; got ${total}.`);
    const description = optionalText(dto.description, 'description', 2000);
    const effectiveFrom = day(dto.effective_from, 'effective_from');

    return this.prisma.$transaction(async (tx) => {
      const [{ last }] = await tx.$queryRaw<[{ last: number | null }]>`
        SELECT MAX(version) AS last FROM split_profiles WHERE profile_key = ${key} FOR UPDATE`;
      const now = new Date();
      const row = await tx.split_profiles.create({
        data: {
          profile_key: key, version: Number(last ?? 0) + 1, ...shares, description, status: 'active', effective_from: effectiveFrom,
          created_by: BigInt(actorId), created_at: now, updated_at: now,
        },
      });
      await recordAudit(tx, actorId, 'SplitProfileVersion', row.id, 'split_profile.created', { profile_key: key, version: row.version, ...shares });
      return { data: row };
    });
  }

  async deprecateSplitProfile(actorId: number, profileId: number) {
    return this.prisma.$transaction(async (tx) => {
      const row = found(await tx.split_profiles.findUnique({ where: { id: BigInt(profileId) } }));
      if (row.status === 'superseded') throw new UnprocessableEntityException('Cannot modify a superseded split profile version.');
      if (row.status === 'deprecated') return { data: row };
      await recordAudit(tx, actorId, 'SplitProfileVersion', row.id, 'split_profile.deprecated', { profile_key: row.profile_key, version: row.version });
      return { data: await tx.split_profiles.update({ where: { id: row.id }, data: { status: 'deprecated', updated_at: new Date() } }) };
    });
  }

  // ── Reconciliation ─────────────────────────────────────────────────────────

  reconciliationRuns(query: Query) {
    return paged(this.prisma.reconciliation_runs, { where: filters(query, 'status'), orderBy: newest }, query);
  }

  async reconciliationRun(runId: number) {
    return { data: found(await this.prisma.reconciliation_runs.findUnique({ where: { id: BigInt(runId) } })) };
  }

  /** Compares our totals of a period with the Stripe totals that the caller gives. Changes no money. */
  async reconcile(actorId: number, dto: Query) {
    const start = day(dto?.period_start, 'period_start');
    const end   = day(dto.period_end, 'period_end');
    if (end < start) throw new UnprocessableEntityException('period_end must not be before period_start.');
    const received    = BigInt(whole(dto.stripe_received_cents, 'stripe_received_cents', 0));
    const transferred = BigInt(whole(dto.stripe_transferred_cents, 'stripe_transferred_cents', 0));

    const period = { gte: start, lt: new Date(end.getTime() + 864e5) };
    const [settlements, transfers] = await this.prisma.$transaction([
      this.prisma.settlements.aggregate({ where: { created_at: period }, _sum: { gross_cents: true }, _count: true }),
      this.prisma.transfer_outbox.aggregate({ where: { status: 'dispatched', dispatched_at: period }, _sum: { amount_cents: true } }),
    ]);
    const gross = BigInt(settlements._sum.gross_cents ?? 0);
    const paid  = BigInt(transfers._sum.amount_cents ?? 0);
    const now   = new Date();
    return { data: await this.prisma.reconciliation_runs.create({
      data: {
        period_start: start, period_end: end, run_by: BigInt(actorId),
        internal_gross_cents: gross, internal_transfer_cents: paid, internal_settlement_count: settlements._count,
        stripe_received_cents: received, stripe_transferred_cents: transferred,
        delta_received_cents: gross - received, delta_transferred_cents: paid - transferred, mismatch_count: 0,
        status: gross === received && paid === transferred ? 'matched' : 'mismatched', completed_at: now, created_at: now, updated_at: now,
      },
    }) };
  }

  mismatches(query: Query) {
    const where: Query = {};
    if (query.check_type) where.check_type = oneOf(query.check_type, 'check_type', ['payment', 'refund', 'transfer', 'payout']);
    if (query.resolution_status) where.resolution_status = oneOf(query.resolution_status, 'resolution_status', ['open', 'investigating', 'resolved', 'suppressed']);
    if (query.reconciliation_run_id) where.reconciliation_run_id = id(query.reconciliation_run_id, 'reconciliation_run_id');
    return paged(this.prisma.reconciliation_mismatches, { where, orderBy: newest, include: { reconciliation_runs: true } }, query);
  }

  async mismatch(mismatchId: number) {
    return { data: found(await this.prisma.reconciliation_mismatches.findUnique({ where: { id: BigInt(mismatchId) }, include: { reconciliation_runs: true } })) };
  }

  /** open → investigating → resolved or suppressed. A final status stays. */
  async updateMismatch(mismatchId: number, dto: Query) {
    const next  = oneOf(dto?.resolution_status, 'resolution_status', ['investigating', 'resolved', 'suppressed']);
    const notes = optionalText(dto.resolution_notes, 'resolution_notes', 2000);
    const now   = new Date();
    const { count } = await this.prisma.reconciliation_mismatches.updateMany({
      where: { id: BigInt(mismatchId), resolution_status: { in: ['open', 'investigating', next] } },
      data: {
        resolution_status: next, updated_at: now, ...(notes ? { resolution_notes: notes } : {}),
        ...(next === 'investigating' ? {} : { resolved_at: now }),
      },
    });
    const { data } = await this.mismatch(mismatchId);
    if (count === 0) throw new UnprocessableEntityException(`Cannot transition from '${data.resolution_status}' to '${next}'.`);
    return { data };
  }

  // ── Payouts to connected accounts ──────────────────────────────────────────

  async connectedPayouts(query: Query) {
    const where: Query = {};
    if (query.status) where.status = oneOf(query.status, 'status', ['paid', 'failed', 'canceled']);
    if (query.account) where.stripe_account_id = String(query.account);
    const [page, groups] = await Promise.all([
      paged(this.prisma.connected_account_payouts, { where, orderBy: { id: 'desc' } }, query),
      this.prisma.connected_account_payouts.groupBy({ by: ['status'], _count: true, _sum: { amount_cents: true } }),
    ]);
    const summary = Object.fromEntries(groups.map((g) => [g.status, { cnt: g._count, total_cents: g._sum.amount_cents ?? 0n }]));
    return { ...page, summary };
  }

  async connectedPayout(payoutId: number) {
    return { data: found(await this.prisma.connected_account_payouts.findUnique({ where: { id: BigInt(payoutId) } })) };
  }

  // ── Evidence and domain events ─────────────────────────────────────────────

  evidenceList(query: Query) {
    const where: Query = filters(query, 'subject_type', 'verification_status', 'type');
    if (query.subject_id) where.subject_id = id(query.subject_id, 'subject_id');
    return paged(this.prisma.evidence, { where, orderBy: newest }, query);
  }

  async evidence(evidenceId: number) {
    return found(await this.prisma.evidence.findUnique({ where: { id: BigInt(evidenceId) } }));
  }

  async verifyEvidence(actorId: number, evidenceId: number, dto: Query) {
    const status = oneOf(dto?.status, 'status', ['verified', 'rejected']);
    const notes  = optionalText(dto.notes, 'notes', 2000);
    const now    = new Date();
    const { count } = await this.prisma.evidence.updateMany({
      where: { id: BigInt(evidenceId), verification_status: 'pending' },
      data: { verification_status: status, verified_at: now, verified_by: BigInt(actorId), updated_at: now, ...(notes ? { notes } : {}) },
    });
    const row = await this.evidence(evidenceId);
    if (count === 0) throw new UnprocessableEntityException(`Evidence is already ${row.verification_status}; cannot re-verify.`);
    return row;
  }

  async domainEvents(query: Query) {
    const where: Query = filters(query, 'event_type', 'aggregate_type');
    if (query.status) where.status = oneOf(query.status, 'status', ['pending', 'processing', 'dispatched', 'failed']);
    const page = await paged(this.prisma.domain_events, { where, orderBy: newest }, query);
    return { ...page, data: page.data.map(withPayload) };
  }
}

const ACTOR = { users: { select: { id: true, name: true, email: true } } };

function found<T>(row: T | null): T {
  if (row === null) throw new NotFoundException();
  return row;
}

function id(value: unknown, field: string): bigint {
  if (!/^\d{1,18}$/.test(String(value))) throw new UnprocessableEntityException(`${field} must be a number.`);
  return BigInt(String(value));
}

function withPayload<T extends { payload: string | null }>(row: T) {
  try { return { ...row, payload: row.payload === null ? null : JSON.parse(row.payload) }; } catch { return row; }
}

function rulesetFields(dto: Query = {}) {
  const data: Query = {};
  const sent = (field: string) => dto[field] !== undefined && dto[field] !== null;
  if (sent('name')) data.name = text(dto.name, 'name', 100);
  if (sent('default_bid_increment_cents')) data.default_bid_increment_cents = BigInt(whole(dto.default_bid_increment_cents, 'default_bid_increment_cents', 100));
  for (const field of ['anti_sniping_seconds', 'extension_seconds']) if (sent(field)) data[field] = whole(dto[field], field, 0, 65_535);
  for (const field of ['proxy_bid_enabled', 'reserve_enabled', 'counter_offer_enabled', 'seller_approval_required'])
    if (sent(field)) data[field] = flag(dto[field], field);
  if (sent('tie_policy')) data.tie_policy = oneOf(dto.tie_policy, 'tie_policy', TIE_POLICIES);
  if (sent('max_bid_policy')) data.max_bid_policy = oneOf(dto.max_bid_policy, 'max_bid_policy', MAX_BID_POLICIES);
  return data;
}
