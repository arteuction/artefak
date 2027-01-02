import { UnprocessableEntityException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';

/** Over, and the money stays here. Every other status stops a sale, also 'lost' and one that Stripe adds later. */
export const SETTLED_FOR_US = ['won', 'warning_closed', 'prevented'];

/**
 * What Stripe says about a disputed payment. Events can come late, twice or in the wrong order:
 * an older one changes nothing, and 'won' and 'lost' are final.
 */
export async function recordPaymentDispute(db: Prisma.TransactionClient, event: any): Promise<boolean> {
  const dispute = event.data?.object ?? {};
  const payment = dispute.payment_intent?.id ?? dispute.payment_intent;
  if (!dispute.id || !payment) return false;
  const now = new Date();
  const at = new Date(Number(event.created ?? Math.floor(now.getTime() / 1000)) * 1000);
  const due = dispute.evidence_details?.due_by ? new Date(Number(dispute.evidence_details.due_by) * 1000) : null;
  await db.$executeRaw`
    INSERT INTO payment_disputes
      (stripe_dispute_id, stripe_payment_intent_id, amount_cents, currency, reason, status, evidence_due_by, last_event_at, created_at, updated_at)
    VALUES (${dispute.id}, ${payment}, ${BigInt(dispute.amount)}, ${String(dispute.currency).toUpperCase()}, ${dispute.reason ?? null},
            ${String(dispute.status)}, ${due}, ${at}, ${now}, ${now})
    ON DUPLICATE KEY UPDATE
      amount_cents    = IF(status IN ('won', 'lost') OR VALUES(last_event_at) < last_event_at, amount_cents, VALUES(amount_cents)),
      evidence_due_by = IF(status IN ('won', 'lost') OR VALUES(last_event_at) < last_event_at, evidence_due_by, VALUES(evidence_due_by)),
      status          = IF(status IN ('won', 'lost') OR VALUES(last_event_at) < last_event_at, status, VALUES(status)),
      last_event_at   = GREATEST(last_event_at, VALUES(last_event_at)),
      updated_at      = VALUES(updated_at)`;
  return true;
}

/** True while the bank can take the money back, and after it did. */
export async function isDisputed(db: Prisma.TransactionClient, paymentIntentId: string): Promise<boolean> {
  return await db.payment_disputes.count({ where: { stripe_payment_intent_id: paymentIntentId, status: { notIn: SETTLED_FOR_US } } }) > 0;
}

export async function assertNotDisputed(db: Prisma.TransactionClient, paymentIntentId: string | null | undefined): Promise<void> {
  if (paymentIntentId && await isDisputed(db, paymentIntentId))
    throw new UnprocessableEntityException('The buyer disputes this payment at the bank. Nothing can be sent, downloaded or paid out until that is over.');
}
