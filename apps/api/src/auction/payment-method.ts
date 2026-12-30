import { BadRequestException } from '@nestjs/common';

/** A Stripe PaymentMethod id, created by the browser. */
export function paymentMethod(value: unknown): string {
  if (typeof value !== 'string' || !/^pm_\w+$/.test(value)) throw new BadRequestException('payment_method_id must be a Stripe payment method (pm_...)');
  return value;
}
