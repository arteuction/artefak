import { UnprocessableEntityException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';

/** A full refund ends a sale: nothing more is sent, and the work does not change its owner. */
export async function assertNotRefunded(tx: Prisma.TransactionClient, paymentIntentId: string | null | undefined): Promise<void> {
  if (paymentIntentId && await tx.settlements.count({ where: { stripe_payment_intent_id: paymentIntentId, status: 'refunded' } }) > 0)
    throw new UnprocessableEntityException('The payment for this work was refunded.');
}
