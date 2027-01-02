import { UnprocessableEntityException } from '@nestjs/common';
import { optionalText, text } from './input';

export interface ShippingAddressDto {
  name?: string; line1?: string; line2?: string | null; city?: string; postal_code?: string; country?: string; notes?: string | null;
}

/** The columns of an address, the same for a won lot and a direct sale. */
export function shippingAddress(dto: ShippingAddressDto) {
  const address = {
    shipping_name: text(dto?.name, 'name', 200), shipping_line1: text(dto?.line1, 'line1', 255),
    shipping_line2: optionalText(dto?.line2, 'line2', 255), shipping_city: text(dto?.city, 'city', 100),
    shipping_postal_code: text(dto?.postal_code, 'postal_code', 20), shipping_country: text(dto?.country, 'country', 2).toUpperCase(),
  };
  if (!/^[A-Z]{2}$/.test(address.shipping_country)) throw new UnprocessableEntityException('country must be a two-letter code.');
  return { ...address, notes: optionalText(dto.notes, 'notes', 2000) };
}

/** What the buyer sees of a delivery. */
export const DELIVERY = {
  select: {
    shipping_name: true, shipping_line1: true, shipping_line2: true, shipping_city: true, shipping_postal_code: true,
    shipping_country: true, carrier: true, tracking_number: true, shipped_at: true, delivered_at: true,
  },
} as const;
