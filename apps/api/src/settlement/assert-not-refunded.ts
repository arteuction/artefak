import { UnprocessableEntityException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { SETTLED_FOR_US, assertNotDisputed } from './payment-disputes';

/** A full refund ends a sale, and a dispute at the bank stops it: nothing more is sent, and the work does not change its owner. */
export async function assertNotRefunded(tx: Prisma.TransactionClient, paymentIntentId: string | null | undefined): Promise<void> {
  if (paymentIntentId && await tx.settlements.count({ where: { stripe_payment_intent_id: paymentIntentId, status: 'refunded' } }) > 0)
    throw new UnprocessableEntityException('The payment for this work was refunded.');
  await assertNotDisputed(tx, paymentIntentId);
}

/** Those of the payments with which nothing may be sent any more, and why. The same rule as above, for a whole list. */
export async function stoppedPayments(db: Prisma.TransactionClient, payments: (string | null | undefined)[]): Promise<Map<string, 'refunded' | 'disputed'>> {
  const where = { stripe_payment_intent_id: { in: payments.filter((payment) => !!payment) as string[] } };
  if (where.stripe_payment_intent_id.in.length === 0) return new Map();
  const select = { stripe_payment_intent_id: true } as const;
  const [refunded, disputed] = await Promise.all([
    db.settlements.findMany({ where: { ...where, status: 'refunded' }, select }),
    db.payment_disputes.findMany({ where: { ...where, status: { notIn: SETTLED_FOR_US } }, select }),
  ]);
  return new Map([...disputed.map((row) => [row.stripe_payment_intent_id, 'disputed'] as const), ...refunded.map((row) => [row.stripe_payment_intent_id!, 'refunded'] as const)]);
}
