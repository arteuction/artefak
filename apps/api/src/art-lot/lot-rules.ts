import { UnprocessableEntityException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';

type Db = Pick<Prisma.TransactionClient, 'artworks' | 'ownership_transfers' | 'gallery_staff'>;

export const SALE_MODES = ['auction', 'sell_now', 'gallery', 'private', 'hybrid'];
/** Lots that everybody may see. Before `catalogued` a lot is between the seller, the gallery and the staff. */
export const PUBLIC_LOT_STATUSES = ['catalogued', 'scheduled', 'active', 'sold', 'unsold'] as const;
const PRICES = ['reserve_price_cents', 'starting_bid_cents', 'buy_now_price_cents', 'estimate_low_cents', 'estimate_high_cents'] as const;
export type LotPrices = Partial<Record<typeof PRICES[number], number | null>>;

export const isStaffRole = (role: string): boolean => role === 'admin' || role === 'operator';

/** Checks the prices of a request and returns only those that were sent. */
export function lotPrices(dto: LotPrices): Partial<Record<typeof PRICES[number], bigint | null>> {
  const result: Partial<Record<typeof PRICES[number], bigint | null>> = {};
  for (const field of PRICES) {
    const value = dto[field];
    if (value === undefined) continue;
    const min = field === 'buy_now_price_cents' ? 1 : 0;
    if (value !== null && (!Number.isSafeInteger(value) || value < min))
      throw new UnprocessableEntityException(`${field} must be a whole number of cents, at least ${min}.`);
    result[field] = value === null ? null : BigInt(value);
  }
  return result;
}

export function assertSaleMode(mode: string | undefined, buyNowPrice: bigint | null | undefined): void {
  if (!mode || !SALE_MODES.includes(mode)) throw new UnprocessableEntityException(`sale_mode must be one of: ${SALE_MODES.join(', ')}.`);
  if (mode === 'hybrid' && buyNowPrice == null) throw new UnprocessableEntityException('A hybrid sale needs buy_now_price_cents.');
}

/** The buyer of the last recorded transfer, or the artist while the artwork was never sold. */
export async function currentOwnerId(db: Db, artworkId: number): Promise<bigint> {
  if (!Number.isSafeInteger(artworkId)) throw new UnprocessableEntityException('artwork_id is required.');
  const artwork = await db.artworks.findFirst({ where: { id: BigInt(artworkId), deleted_at: null }, select: { user_id: true } });
  if (!artwork) throw new UnprocessableEntityException(`Artwork ${artworkId} does not exist.`);
  const transfer = await db.ownership_transfers.findFirst({
    where: { art_lots: { artwork_id: BigInt(artworkId) } }, orderBy: [{ transferred_at: 'desc' }, { id: 'desc' }], select: { to_user_id: true },
  });
  return transfer?.to_user_id ?? artwork.user_id;
}

/** Active staff of the gallery, with one of `roles` when given. */
export async function worksAtGallery(db: Db, galleryId: bigint | null, userId: number, roles?: string[]): Promise<boolean> {
  if (galleryId === null) return false;
  const member = await db.gallery_staff.findFirst({
    where: { gallery_id: galleryId, user_id: BigInt(userId), status: 'active', ...(roles ? { role: { in: roles } } : {}) },
    select: { id: true },
  });
  return member !== null;
}
