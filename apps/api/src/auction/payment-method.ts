import { BadRequestException } from '@nestjs/common';

/** A new card payment, or one that the bidder has confirmed with the bank after our first answer. */
export type CardPayment = { paymentMethodId: string } | { paymentIntentId: string };

/** Reads `payment_method_id` or `payment_intent_id`. The browser gets both from Stripe. */
export function cardPayment(body: { payment_method_id?: unknown; payment_intent_id?: unknown } | undefined): CardPayment {
  const { payment_method_id: method, payment_intent_id: intent } = body ?? {};
  if (method === undefined && typeof intent === 'string' && /^pi_\w+$/.test(intent)) return { paymentIntentId: intent };
  if (intent === undefined && typeof method === 'string' && /^pm_\w+$/.test(method)) return { paymentMethodId: method };
  throw new BadRequestException('Give payment_method_id (pm_...), or payment_intent_id (pi_...) after the confirmation of the bank');
}
