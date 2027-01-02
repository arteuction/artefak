import type { reconciliation_runs } from '@prisma/client';
import type { PrismaService } from '../prisma.service';

/**
 * Compares our totals of whole days with those of Stripe and stores the result.
 * `start` and `end` are the first and the last day, at midnight UTC.
 */
export async function compareWithStripe(prisma: PrismaService, p: {
  start: Date; end: Date; received: bigint; transferred: bigint; runBy: bigint | null;
}): Promise<reconciliation_runs> {
  const period = { gte: p.start, lt: new Date(p.end.getTime() + 864e5) };
  const [settlements, transfers] = await prisma.$transaction([
    prisma.settlements.aggregate({ where: { created_at: period }, _sum: { gross_cents: true }, _count: true }),
    prisma.transfer_outbox.aggregate({ where: { status: 'dispatched', dispatched_at: period }, _sum: { amount_cents: true } }),
  ]);
  const gross = BigInt(settlements._sum.gross_cents ?? 0);
  const paid  = BigInt(transfers._sum.amount_cents ?? 0);
  const now   = new Date();
  return prisma.reconciliation_runs.create({
    data: {
      period_start: p.start, period_end: p.end, run_by: p.runBy,
      internal_gross_cents: gross, internal_transfer_cents: paid, internal_settlement_count: settlements._count,
      stripe_received_cents: p.received, stripe_transferred_cents: p.transferred,
      delta_received_cents: gross - p.received, delta_transferred_cents: paid - p.transferred, mismatch_count: 0,
      status: gross === p.received && paid === p.transferred ? 'matched' : 'mismatched', completed_at: now, created_at: now, updated_at: now,
    },
  });
}
