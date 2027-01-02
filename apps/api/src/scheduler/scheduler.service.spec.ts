/**
 * Phase 0.5 — SchedulerService
 *
 * SC1  closeExpiredLots — no-ops when no expired items
 * SC2  closeExpiredLots — closes every expired lot, also after a failure (outcomes: lots-and-transfers-db.spec.ts)
 * SC6  expireBidAuthorizations — no-ops when none expired
 * SC7  expireBidAuthorizations — marks expired bids authorization_expired
 * SC8  expireBidAuthorizations — alerts the operators for a won bid
 * SC12 dispatchTransferOutbox — no-ops when Stripe disabled
 * SC13 dispatchTransferOutbox — dispatches pending entry: outbox 'dispatched', line 'transferred' + transfer id
 * SC15 dispatchTransferOutbox — reconciles existing Stripe transfer on retry
 * SC16 recoverStaleClaims — resets stale processing entries in both transfer tables
 * SC17 dispatchTransferOutbox — finds orphaned transfer via findTransferByGroup, marks dispatched
 * SC19 dispatchTransferOutbox — an unclear or missing answer of Stripe never leads to a second transfer
 * SC20 dispatchTransferOutbox — Stripe failure: outbox back to pending, line lease released
 * SC21 dispatchTransferOutbox — Stripe returns no transfer id: not marked dispatched
 * SC22 dispatchTransferOutbox — never writes an invalid transfer_outbox status
 * SC23 dispatchTransferReversals — no-ops when Stripe disabled
 * SC24 dispatchTransferReversals — reverses with the order's idempotency key; order, refund line and settlement line become reversed
 * SC25 dispatchTransferReversals — skips when the atomic claim returns 0 (another instance)
 * SC26 dispatchTransferReversals — Stripe failure below max attempts: back to pending with backoff
 * SC27 dispatchTransferReversals — Stripe failure on the 5th attempt: failed, no retry scheduled
 * SC18 dispatchTransferOutbox — generates external_ref on first attempt, stores before Stripe call
 */

import { jest } from '@jest/globals';
import { Test, TestingModule } from '@nestjs/testing';
import { SchedulerService } from './scheduler.service';
import { PrismaService } from '../prisma.service';
import { StripeService } from '../stripe/stripe.service';
import { CloseAuctionItemService } from '../auction/close-auction-item.service';
import { OperationalAlertsService } from './operational-alerts.service';

const fn = () => jest.fn() as any;

const mockClose = { execute: fn() };
const mockAlerts = { alert: fn() };

const mockPrisma = {
  $queryRaw:    fn(),
  $executeRaw:  fn(),
  $transaction: fn(),
  bid:          { findMany: fn(), updateMany: fn() },
  auctionItem:  { update: fn(), updateMany: fn() },
  transfer_outbox: { findMany: fn(), findUniqueOrThrow: fn(), update: fn() },
  transfer_reversal_orders: { findMany: fn() },
  settlement_lines: { findUnique: fn(), findUniqueOrThrow: fn() },
  payment_disputes: { count: fn() },
};

const mockStripe = { enabled: false, createTransfer: jest.fn() as any, createTransferReversal: jest.fn() as any, retrieveTransfer: jest.fn() as any, findTransferByGroup: jest.fn() as any, listReversals: jest.fn() as any };
const mockStripeEnabled = { enabled: true, createTransfer: jest.fn() as any, createTransferReversal: jest.fn() as any, retrieveTransfer: jest.fn() as any, findTransferByGroup: jest.fn() as any, listReversals: jest.fn() as any };

/** A transfer that waits. The claim counts the attempt and marks the first one, and the worker reads the row after it. */
const due = (entry: { id: bigint; attempt: number; external_ref?: string | null } & Record<string, unknown>) => {
  mockPrisma.transfer_outbox.findMany.mockResolvedValueOnce([{ id: entry.id }]);
  mockPrisma.transfer_outbox.findUniqueOrThrow.mockResolvedValueOnce({ ...entry, attempt: entry.attempt + 1, external_ref: entry.external_ref ?? (entry.attempt === 0 ? `to-${entry.id}-1` : null) });
};

const rawSql = (): string[] =>
  (mockPrisma.$executeRaw.mock.calls as any[]).map((c) => (c[0] as string[]).join('?').replace(/\s+/g, ' '));

/** Statuses bound as a value in `UPDATE transfer_outbox SET status = ${...}`. */
const statusValues = (): unknown[] =>
  (mockPrisma.$executeRaw.mock.calls as any[])
    .filter((c) => /UPDATE transfer_outbox\s+SET status = $/.test(c[0][0])).map((c) => c[1]);

describe('Phase 0.5 — SchedulerService', () => {
  let svc: SchedulerService;

  beforeAll(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        SchedulerService,
        { provide: PrismaService, useValue: mockPrisma },
        { provide: StripeService, useValue: mockStripe },
        { provide: CloseAuctionItemService, useValue: mockClose },
        { provide: OperationalAlertsService, useValue: mockAlerts },
      ],
    }).compile();
    svc = module.get(SchedulerService);
  });

  beforeEach(() => {
    jest.resetAllMocks();
    // The claim runs in a transaction; the lists of statements are recorded by $executeRaw.
    mockPrisma.$transaction.mockImplementation(async (work: any) => (typeof work === 'function' ? work(mockPrisma) : work));
    mockPrisma.settlement_lines.findUnique.mockResolvedValue({ status: 'processing' });
    mockPrisma.settlement_lines.findUniqueOrThrow.mockResolvedValue({ settlements: { stripe_payment_intent_id: 'pi_1' } });
    mockPrisma.payment_disputes.count.mockResolvedValue(0);
    mockPrisma.$queryRaw.mockResolvedValue([{ status: 'processing' }]); // the locked line
    mockStripeEnabled.listReversals.mockResolvedValue([]);
  });

  // ── closeExpiredLots ────────────────────────────────────────────────────────

  it('SC1: closeExpiredLots — no-ops when no expired items', async () => {
    mockPrisma.$queryRaw.mockResolvedValueOnce([]);
    await svc.closeExpiredLots();
    expect(mockClose.execute).not.toHaveBeenCalled();
  });

  it('SC2: closeExpiredLots — closes every expired lot, also after a failure', async () => {
    mockPrisma.$queryRaw.mockResolvedValueOnce([{ id: 4n }, { id: 5n }]);
    mockClose.execute.mockRejectedValueOnce(new Error('DB timeout')).mockResolvedValueOnce('sold');
    await svc.closeExpiredLots();
    expect(mockClose.execute.mock.calls).toEqual([[4n], [5n]]);
  });

  // ── expireBidAuthorizations ─────────────────────────────────────────────────

  it('SC6: expireBidAuthorizations — no-ops when none expired', async () => {
    mockPrisma.bid.findMany.mockResolvedValueOnce([]);
    await svc.expireBidAuthorizations();
    expect(mockPrisma.bid.updateMany).not.toHaveBeenCalled();
  });

  it('SC7: expireBidAuthorizations — marks bids authorization_expired', async () => {
    mockPrisma.bid.findMany.mockResolvedValueOnce([
      { id: BigInt(20), status: 'accepted', auction_item_id: BigInt(1), amount_cents: BigInt(3000), user_id: BigInt(2) },
    ]);
    mockPrisma.bid.updateMany.mockResolvedValueOnce({ count: 1 });

    await svc.expireBidAuthorizations();

    expect(mockPrisma.bid.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ payment_status: 'authorization_expired' }) })
    );
  });

  it('SC8: expireBidAuthorizations — alerts the operators for a won bid', async () => {
    mockPrisma.bid.findMany.mockResolvedValueOnce([
      { id: BigInt(21), status: 'won', auction_item_id: BigInt(2), amount_cents: BigInt(9900), user_id: BigInt(3) },
    ]);
    mockPrisma.bid.updateMany.mockResolvedValueOnce({ count: 1 });
    mockPrisma.auctionItem.updateMany.mockResolvedValueOnce({ count: 0 });

    await svc.expireBidAuthorizations();

    expect(mockAlerts.alert).toHaveBeenCalledWith('winner_authorization_expired', expect.stringContaining('bid 21'), expect.objectContaining({ amount_cents: 9900 }));
  });

  // ── dispatchTransferOutbox ──────────────────────────────────────────────────

  it('SC12: dispatchTransferOutbox — no-ops when Stripe disabled', async () => {
    await svc.dispatchTransferOutbox();
    expect(mockPrisma.transfer_outbox.findMany).not.toHaveBeenCalled();
  });

  it('SC13: dispatchTransferOutbox — claim, lease mirror, transfer, dispatched + transferred', async () => {
    (svc as any).stripe = mockStripeEnabled;
    const entry = {
      id: BigInt(1), settlement_line_id: BigInt(11), stripe_idempotency_key: 'key_1', amount_cents: 5000, currency: 'EUR', attempt: 0,
      next_attempt_at: new Date(), settlement_lines: { stripe_account_id: 'acct_test' },
      stripe_transfer_id: null, external_ref: null,
    };
    due(entry);
    // $executeRaw: claim, line lease, external_ref, persist transfer id, outbox dispatched, line transferred
    mockPrisma.$executeRaw.mockResolvedValue(1);
    mockStripeEnabled.findTransferByGroup.mockResolvedValueOnce(null); // no orphaned transfer
    mockStripeEnabled.createTransfer.mockResolvedValueOnce({ transfer_id: 'tr_test' });

    await svc.dispatchTransferOutbox();

    expect(mockStripeEnabled.createTransfer).toHaveBeenCalledWith(
      expect.objectContaining({ destination: 'acct_test', idempotency_key: 'key_1' })
    );
    expect(mockPrisma.$executeRaw).toHaveBeenCalledTimes(6);
    expect(mockPrisma.$transaction).toHaveBeenCalledTimes(2); // the claim and the result
    const sql = rawSql();
    expect(sql.some((q) => q.includes("UPDATE settlement_lines SET status = 'processing'"))).toBe(true);
    expect(sql.some((q) => q.includes("UPDATE transfer_outbox SET status = 'dispatched'"))).toBe(true);
    expect(sql.some((q) => q.includes('UPDATE settlement_lines SET stripe_transfer_id') && q.includes("THEN 'transferred'"))).toBe(true);
    (svc as any).stripe = mockStripe;
  });

  it('SC15: dispatchTransferOutbox — reconciles existing Stripe transfer, skips new transfer', async () => {
    (svc as any).stripe = mockStripeEnabled;
    const entry = {
      id: BigInt(2), settlement_line_id: BigInt(12), stripe_idempotency_key: 'key_2', amount_cents: 9900, currency: 'EUR', attempt: 1,
      next_attempt_at: new Date(), settlement_lines: { stripe_account_id: 'acct_test' },
      stripe_transfer_id: 'tr_already_created',
    };
    due(entry);
    // $executeRaw: claim, line lease, then outbox dispatched + line transferred
    mockPrisma.$executeRaw.mockResolvedValue(1);
    mockStripeEnabled.retrieveTransfer.mockResolvedValueOnce({ transfer_id: 'tr_already_created', amount: 9900 });

    await svc.dispatchTransferOutbox();

    expect(mockStripeEnabled.createTransfer).not.toHaveBeenCalled(); // no new transfer!
    expect(mockPrisma.$executeRaw).toHaveBeenCalledTimes(5); // claim, lease, dispatched, transferred, reversal orders
    (svc as any).stripe = mockStripe;
  });

  it('SC17: dispatchTransferOutbox — finds verified orphaned transfer via findTransferByGroup, skips new transfer', async () => {
    (svc as any).stripe = mockStripeEnabled;
    const entry = {
      id: BigInt(5), settlement_line_id: BigInt(15), stripe_idempotency_key: 'key_5', amount_cents: 7700, currency: 'EUR', attempt: 1,
      next_attempt_at: new Date(), settlement_lines: { stripe_account_id: 'acct_test' },
      stripe_transfer_id: null, external_ref: 'to-5-1234567890',
    };
    due(entry);
    // $executeRaw: claim, line lease, then outbox dispatched + line transferred with the found transfer id
    mockPrisma.$executeRaw.mockResolvedValue(1);
    mockStripeEnabled.findTransferByGroup.mockResolvedValueOnce({ transfer_id: 'tr_orphaned', amount: 7700 });

    await svc.dispatchTransferOutbox();

    expect(mockStripeEnabled.createTransfer).not.toHaveBeenCalled();
    expect(mockStripeEnabled.findTransferByGroup).toHaveBeenCalledWith(
      expect.objectContaining({ externalRef: 'to-5-1234567890', amountCents: 7700, destination: 'acct_test' })
    );
    expect(mockPrisma.$executeRaw).toHaveBeenCalledTimes(5);
    (svc as any).stripe = mockStripe;
  });

  it.each([
    ['several or strange transfers in the group', null, () => mockStripeEnabled.findTransferByGroup.mockRejectedValueOnce(new Error('Check Stripe by hand'))],
    ['a stored transfer that Stripe cannot show', 'tr_stored', () => mockStripeEnabled.retrieveTransfer.mockRejectedValueOnce(new Error('timeout'))],
  ])('SC19: dispatchTransferOutbox — %s: no second transfer, the row waits', async (_case, stored, answer) => {
    (svc as any).stripe = mockStripeEnabled;
    due({
      id: BigInt(7), settlement_line_id: BigInt(17), stripe_idempotency_key: 'key_7', amount_cents: 5000, currency: 'EUR', attempt: 2,
      next_attempt_at: new Date(), settlement_lines: { stripe_account_id: 'acct_test' }, stripe_transfer_id: stored, external_ref: 'to-7-9999',
    });
    mockPrisma.$executeRaw.mockResolvedValue(1);
    answer();

    await svc.dispatchTransferOutbox();

    expect(mockStripeEnabled.createTransfer).not.toHaveBeenCalled();
    expect(statusValues()).toEqual(['pending']);
    (svc as any).stripe = mockStripe;
  });

  it('SC18: dispatchTransferOutbox — generates external_ref on first attempt before Stripe call', async () => {
    (svc as any).stripe = mockStripeEnabled;
    const entry = {
      id: BigInt(6), settlement_line_id: BigInt(16), stripe_idempotency_key: 'key_6', amount_cents: 3300, currency: 'EUR', attempt: 0,
      next_attempt_at: new Date(), settlement_lines: { stripe_account_id: 'acct_test' },
      stripe_transfer_id: null, external_ref: null,
    };
    due(entry);
    mockPrisma.$executeRaw.mockResolvedValue(1);
    mockStripeEnabled.findTransferByGroup.mockResolvedValueOnce(null);
    mockStripeEnabled.createTransfer.mockResolvedValueOnce({ transfer_id: 'tr_new' });

    await svc.dispatchTransferOutbox();

    const calls: any[] = mockPrisma.$executeRaw.mock.calls;
    expect(calls[0][0].join('?')).toContain('CASE WHEN attempt = 0 AND external_ref IS NULL THEN'); // stored by the claim
    expect(calls[0][1]).toMatch(/^to-6-\d+$/);
    expect(calls.length).toBe(6); // claim, lease, transfer_id, transferred, reversal orders, dispatched
    expect(mockStripeEnabled.createTransfer).toHaveBeenCalledWith(
      expect.objectContaining({ metadata: expect.objectContaining({ external_ref: expect.stringContaining('to-6-') }) })
    );
    (svc as any).stripe = mockStripe;
  });

  it('SC20: dispatchTransferOutbox — Stripe failure: outbox back to pending, line lease released', async () => {
    (svc as any).stripe = mockStripeEnabled;
    const entry = {
      id: BigInt(8), settlement_line_id: BigInt(18), stripe_idempotency_key: 'key_8', amount_cents: 2500, currency: 'EUR', attempt: 0,
      next_attempt_at: new Date(), settlement_lines: { stripe_account_id: 'acct_test' },
      stripe_transfer_id: null, external_ref: 'to-8-1',
    };
    due(entry);
    mockPrisma.$executeRaw.mockResolvedValue(1);
    mockStripeEnabled.findTransferByGroup.mockResolvedValueOnce(null);
    mockStripeEnabled.createTransfer.mockRejectedValueOnce(new Error('stripe down'));

    await svc.dispatchTransferOutbox();

    const sql = rawSql();
    expect(statusValues().includes('pending')).toBe(true);
    expect(sql.some((q) => q.includes("UPDATE settlement_lines SET status = 'pending'") && q.includes("status = 'processing'"))).toBe(true);
    expect(sql.some((q) => q.includes("'dispatched'"))).toBe(false);
    expect(mockPrisma.$transaction).toHaveBeenCalledTimes(2); // the claim and its end
    (svc as any).stripe = mockStripe;
  });

  it('SC20b: dispatchTransferOutbox — tried before without a mark: nobody can find that transfer, so an operator decides', async () => {
    (svc as any).stripe = mockStripeEnabled;
    due({
      id: BigInt(8), settlement_line_id: BigInt(18), stripe_idempotency_key: 'key_8', amount_cents: 2500, currency: 'EUR', attempt: 1,
      settlement_lines: { stripe_account_id: 'acct_test' }, stripe_transfer_id: null, external_ref: null,
    });
    mockPrisma.$executeRaw.mockResolvedValue(1);
    await svc.dispatchTransferOutbox();
    expect(mockStripeEnabled.createTransfer).not.toHaveBeenCalled();
    expect(rawSql().some((q) => q.includes("SET status = 'failed'"))).toBe(true);
    (svc as any).stripe = mockStripe;
  });

  it('SC21: dispatchTransferOutbox — Stripe returns no transfer id: not marked dispatched', async () => {
    (svc as any).stripe = mockStripeEnabled;
    const entry = {
      id: BigInt(9), settlement_line_id: BigInt(19), stripe_idempotency_key: 'key_9', amount_cents: 2500, currency: 'EUR', attempt: 0,
      next_attempt_at: new Date(), settlement_lines: { stripe_account_id: 'acct_test' },
      stripe_transfer_id: null, external_ref: 'to-9-1',
    };
    due(entry);
    mockPrisma.$executeRaw.mockResolvedValue(1);
    mockStripeEnabled.findTransferByGroup.mockResolvedValueOnce(null);
    mockStripeEnabled.createTransfer.mockResolvedValueOnce(null);

    await svc.dispatchTransferOutbox();

    expect(mockPrisma.$transaction).toHaveBeenCalledTimes(2); // the claim and its end
    expect(statusValues().includes('pending')).toBe(true);
    (svc as any).stripe = mockStripe;
  });

  it('SC22: dispatchTransferOutbox — never writes a status outside the transfer_outbox enum', async () => {
    (svc as any).stripe = mockStripeEnabled;
    const entry = {
      id: BigInt(10), settlement_line_id: BigInt(20), stripe_idempotency_key: 'key_10', amount_cents: 2500, currency: 'EUR', attempt: 0,
      next_attempt_at: new Date(), settlement_lines: { stripe_account_id: null },
      stripe_transfer_id: null, external_ref: null,
    };
    due(entry);
    mockPrisma.$executeRaw.mockResolvedValue(1);

    await svc.dispatchTransferOutbox();

    // transfer_outbox enum: pending | processing | dispatched | canceled | failed
    const statuses = rawSql().flatMap((q) =>
      [...q.matchAll(/UPDATE transfer_outbox SET status = '(\w+)'/g)].map((m) => m[1]),
    );
    expect(statuses.length).toBeGreaterThan(0);
    for (const st of statuses) {
      expect(['pending', 'processing', 'dispatched', 'canceled', 'failed']).toContain(st);
    }
    expect(mockStripeEnabled.createTransfer).not.toHaveBeenCalled();
    (svc as any).stripe = mockStripe;
  });

  const reversalOrder = (over: Record<string, unknown> = {}) => ({
    id: BigInt(30), refund_line_id: BigInt(300), stripe_transfer_id: 'tr_artist', amount_cents: 4500,
    currency: 'EUR', idempotency_key: 'rev_re_1_line_101', attempt: 0,
    refund_lines: { settlement_line_id: BigInt(101) }, ...over,
  });

  it('SC23: dispatchTransferReversals — no-ops when Stripe disabled', async () => {
    await svc.dispatchTransferReversals();
    expect(mockPrisma.transfer_reversal_orders.findMany).not.toHaveBeenCalled();
  });

  it('SC24: dispatchTransferReversals — reverses with the order key; order, refund line, settlement line reversed', async () => {
    (svc as any).stripe = mockStripeEnabled;
    mockPrisma.transfer_reversal_orders.findMany.mockResolvedValueOnce([reversalOrder()]);
    mockPrisma.$executeRaw.mockResolvedValue(1);
    mockStripeEnabled.createTransferReversal.mockResolvedValueOnce({ reversal_id: 'trr_1' });

    await svc.dispatchTransferReversals();

    expect(mockStripeEnabled.createTransferReversal).toHaveBeenCalledWith({
      transfer_id: 'tr_artist', amount_cents: 4500, idempotency_key: 'rev_re_1_line_101', order_id: '30',
    });
    expect(mockPrisma.$transaction).toHaveBeenCalledTimes(1);
    const sql = rawSql();
    expect(sql.some((q) => q.includes("UPDATE transfer_reversal_orders SET status = 'reversed'"))).toBe(true);
    expect(sql.some((q) => q.includes("UPDATE refund_lines SET status = 'reversed'"))).toBe(true);
    expect(sql.some((q) => q.includes("UPDATE settlement_lines SET status = 'reversed'"))).toBe(true);
    (svc as any).stripe = mockStripe;
  });

  it.each([
    ['its own', [{ reversal_id: 'trr_x', amount_cents: 4500, order_id: '30' }], [], 'trr_x'],
    ['one without a mark', [{ reversal_id: 'trr_y', amount_cents: 4500, order_id: null }], [], 'trr_y'],
    ['one that another order has', [{ reversal_id: 'trr_y', amount_cents: 4500, order_id: null }], [{ stripe_reversal_id: 'trr_y' }], null],
    ['one of another order or amount', [{ reversal_id: 'trr_z', amount_cents: 4500, order_id: '29' }, { reversal_id: 'trr_w', amount_cents: 1, order_id: null }], [{ id: 29n, stripe_reversal_id: null }], null],
    ['one of an order from before a restore', [{ reversal_id: 'trr_v', amount_cents: 4500, order_id: '29' }], [], 'trr_v'],
  ])('SC24b: dispatchTransferReversals — a reversal that is there already counts once: %s', async (_case, made, taken, counts) => {
    (svc as any).stripe = mockStripeEnabled;
    mockPrisma.transfer_reversal_orders.findMany.mockResolvedValueOnce([reversalOrder({ attempt: 1 })]).mockResolvedValueOnce(taken);
    mockPrisma.$executeRaw.mockResolvedValue(1);
    mockStripeEnabled.listReversals.mockResolvedValueOnce(made);
    mockStripeEnabled.createTransferReversal.mockResolvedValueOnce({ reversal_id: 'trr_new' });
    await svc.dispatchTransferReversals();
    expect(mockStripeEnabled.createTransferReversal).toHaveBeenCalledTimes(counts ? 0 : 1);
    expect((mockPrisma.$executeRaw.mock.calls as any[]).flat()).toContain(counts ?? 'trr_new');
    (svc as any).stripe = mockStripe;
  });

  it.each([[Object.assign(new Error('insufficient funds'), { statusCode: 400 }), /^rev_re_1_line_101_retry_\d+$/], [new Error('connection lost'), /^rev_re_1_line_101$/]])('SC24c: after a refusal the next attempt has a new key, after a lost answer the same: %s', async (error, key) => {
    (svc as any).stripe = mockStripeEnabled;
    mockPrisma.transfer_reversal_orders.findMany.mockResolvedValueOnce([reversalOrder()]);
    mockPrisma.$executeRaw.mockResolvedValue(1);
    mockStripeEnabled.createTransferReversal.mockRejectedValueOnce(error);
    await svc.dispatchTransferReversals();
    expect((mockPrisma.$executeRaw.mock.calls as any[]).at(-1)).toContainEqual(expect.stringMatching(key));
    (svc as any).stripe = mockStripe;
  });

  it('SC25: dispatchTransferReversals — atomic claim returns 0: no Stripe call', async () => {
    (svc as any).stripe = mockStripeEnabled;
    mockPrisma.transfer_reversal_orders.findMany.mockResolvedValueOnce([reversalOrder()]);
    mockPrisma.$executeRaw.mockResolvedValueOnce(0);

    await svc.dispatchTransferReversals();

    expect(mockStripeEnabled.createTransferReversal).not.toHaveBeenCalled();
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
    (svc as any).stripe = mockStripe;
  });

  it('SC26: dispatchTransferReversals — Stripe failure below max attempts: back to pending with backoff', async () => {
    (svc as any).stripe = mockStripeEnabled;
    mockPrisma.transfer_reversal_orders.findMany.mockResolvedValueOnce([reversalOrder({ attempt: 1 })]);
    mockPrisma.$executeRaw.mockResolvedValue(1);
    mockStripeEnabled.createTransferReversal.mockRejectedValueOnce(new Error('insufficient funds'));

    await svc.dispatchTransferReversals();

    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
    const call = (mockPrisma.$executeRaw.mock.calls as any[]).at(-1);
    const params = call.slice(1);
    expect(params).toContain('pending');
    expect(params).toContain(2); // attempt 1 -> 2
    expect(params.some((p: unknown) => p instanceof Date && p.getTime() > Date.now())).toBe(true); // next_attempt_at set
    (svc as any).stripe = mockStripe;
  });

  it('SC27: dispatchTransferReversals — Stripe failure on the 5th attempt: failed, no retry scheduled', async () => {
    (svc as any).stripe = mockStripeEnabled;
    mockPrisma.transfer_reversal_orders.findMany.mockResolvedValueOnce([reversalOrder({ attempt: 4 })]);
    mockPrisma.$executeRaw.mockResolvedValue(1);
    mockStripeEnabled.createTransferReversal.mockRejectedValueOnce(new Error('insufficient funds'));

    await svc.dispatchTransferReversals();

    const call = (mockPrisma.$executeRaw.mock.calls as any[]).at(-1);
    const params = call.slice(1);
    expect(params).toContain('failed');
    expect(params).toContain(5);
    expect(params).toContain(null); // next_attempt_at cleared
    (svc as any).stripe = mockStripe;
  });

  it('SC16: recoverStaleClaims — resets stale processing entries in both transfer tables', async () => {
    mockPrisma.$executeRaw
      .mockResolvedValueOnce(1)  // transfer_outbox rows recovered
      .mockResolvedValueOnce(1); // transfer_reversal_orders rows recovered

    await svc.recoverStaleClaims();

    expect(mockPrisma.$executeRaw).toHaveBeenCalledTimes(2);
    expect(rawSql().some((q) => q.includes('UPDATE transfer_reversal_orders') && q.includes("status = 'processing'"))).toBe(true);
  });
});
