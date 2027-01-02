import { ForbiddenException, UnprocessableEntityException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { euro, oneOf } from '../common/input';
import { SplitProfile } from '../settlement/split-profile';

type Db = Pick<Prisma.TransactionClient, 'artworks' | 'ownership_transfers' | 'gallery_staff'>;
type Edition = { is_original: boolean; edition_number: number | null };
const EDITION = { is_original: true, edition_number: true, edition_total: true } as const;

/** An edition without a number stands for all its copies. Anything else is one thing. */
/** Copies without numbers: nobody knows who owns which. */
export const manyCopies = (work: Pick<Edition, 'is_original' | 'edition_number'>) => !work.is_original && work.edition_number === null;

export const SALE_MODES = ['auction', 'sell_now', 'gallery', 'private', 'hybrid'] as const;
/** Lots that everybody may see. Before `catalogued` a lot is between the seller, the gallery and the staff. */
export const PUBLIC_LOT_STATUSES = ['catalogued', 'scheduled', 'active', 'sold', 'unsold'] as const;
const PRICES = ['reserve_price_cents', 'starting_bid_cents', 'buy_now_price_cents', 'estimate_low_cents', 'estimate_high_cents'] as const;

export const STANDARD_PROFILE = 'social_pilot_45_45_10';

export const isStaffRole = (role: string): boolean => role === 'admin' || role === 'operator';

/** Stripe takes no more in one payment. */
export const MOST_CENTS = 99_999_999;

/** Checks the prices of a request and returns only those that were sent. */
export function lotPrices(dto: Record<string, unknown>): Partial<Record<typeof PRICES[number], bigint | null>> {
  const result: Partial<Record<typeof PRICES[number], bigint | null>> = {};
  for (const field of PRICES) {
    const value = dto[field];
    if (value === undefined) continue;
    const min = field === 'buy_now_price_cents' ? 1 : 0;
    if (value !== null && (!Number.isSafeInteger(value) || (value as number) < min))
      throw new UnprocessableEntityException(`${field} must be a whole number of cents, at least ${min}.`);
    if (field === 'buy_now_price_cents' && value !== null && (value as number) > MOST_CENTS) throw new UnprocessableEntityException('buy_now_price_cents is too high for one payment.');
    result[field] = value === null ? null : BigInt(value as number);
  }
  return result;
}

export function assertSaleMode(value: unknown, buyNowPrice: bigint | null | undefined): typeof SALE_MODES[number] {
  const mode = oneOf(value, 'sale_mode', SALE_MODES);
  if (mode === 'hybrid' && buyNowPrice == null) throw new UnprocessableEntityException('A hybrid sale needs buy_now_price_cents.');
  return mode;
}

/** The profile decides how the money of a sale is divided, so only staff may choose another one than the standard. */
export function splitProfile(key: unknown, user: { role: string }, saleMode: string): string {
  if (key === undefined || key === null || key === '' || key === STANDARD_PROFILE) return STANDARD_PROFILE;
  if (!isStaffRole(user.role)) throw new ForbiddenException('Only staff may choose the split profile.');
  const profile = assertProfile(String(key));
  assertProfileFits(profile, saleMode);
  return profile;
}

/** With an unknown profile the money of a paid sale could not be divided. */
export function assertProfile(key: string): string {
  try {
    return SplitProfile.fromKey(key).key;
  } catch (err) {
    throw new UnprocessableEntityException(`split_profile_key: ${(err as Error).message}`);
  }
}

/** Sales at a fixed price and offers are always divided by the standard profile. Another one would be a promise that nobody keeps. */
export function assertProfileFits(profile: string, saleMode: string): void {
  if (profile !== STANDARD_PROFILE && saleMode !== 'auction') throw new UnprocessableEntityException(`A lot with the split profile '${profile}' can only be sold in an auction.`);
}

/** Before somebody promises to buy a lot outside an auction: a sale that cannot be settled must not begin. */
export function assertDirectSale(lot: { currency: string; split_profile_key: string }): void {
  euro(lot.currency);
  assertProfileFits(lot.split_profile_key, 'sell_now');
}

/**
 * The buyer of the last recorded transfer, or the artist while the artwork was never sold. Of an edition
 * without a number the buyers own single copies, so it stays with the artist.
 */
export async function currentOwnerId(db: Db, artworkId: unknown): Promise<bigint> {
  if (typeof artworkId !== 'number' || !Number.isSafeInteger(artworkId)) throw new UnprocessableEntityException('artwork_id is required.');
  const artwork = await db.artworks.findFirst({ where: { id: BigInt(artworkId), deleted_at: null }, select: { user_id: true, ...EDITION } });
  if (!artwork) throw new UnprocessableEntityException(`Artwork ${artworkId} does not exist.`);
  const transfer = manyCopies(artwork) ? null : await db.ownership_transfers.findFirst({
    where: { art_lots: { artwork_id: BigInt(artworkId) } }, orderBy: [{ transferred_at: 'desc' }, { id: 'desc' }], select: { to_user_id: true },
  });
  return transfer?.to_user_id ?? artwork.user_id;
}

/** The person who sells the lot, or for whom somebody else sells it. */
export async function sellsLot(db: Pick<Prisma.TransactionClient, 'consignments'>, lot: { consignor_id: bigint | null; consignment_id: bigint | null }, userId: number): Promise<boolean> {
  if (lot.consignor_id === BigInt(userId)) return true;
  return lot.consignment_id !== null && await db.consignments.count({ where: { id: lot.consignment_id, owner_id: BigInt(userId) } }) > 0;
}

/** Somebody else's work is for sale only while the agreement with its owner runs. A lot without a consignment has none. */
export async function assertConsignmentRuns(db: Pick<Prisma.TransactionClient, 'consignments'>, consignmentId: bigint | null, now = new Date()): Promise<void> {
  if (consignmentId === null) return;
  const { status, starts_at, ends_at } = await db.consignments.findUniqueOrThrow({ where: { id: consignmentId }, select: { status: true, starts_at: true, ends_at: true } });
  if (status !== 'active') throw new UnprocessableEntityException(`The consignment must be active (status: ${status}).`);
  if (ends_at && ends_at <= now) throw new UnprocessableEntityException('The consignment has ended.');
  if (starts_at && starts_at > now) throw new UnprocessableEntityException('The consignment has not begun yet.');
}

/** Lots of which nothing more will be sold. */
export const FINISHED_LOTS = ['sold', 'unsold', 'archived'] as const;

/** Of these lots, those that were paid and whose whole payment was given back. */
export async function refundedLots(db: Pick<Prisma.TransactionClient, 'art_lots' | 'settlements'>, lotIds: bigint[]): Promise<Set<bigint>> {
  if (lotIds.length === 0) return new Set();
  const lots = await db.art_lots.findMany({
    where: { id: { in: lotIds } },
    select: {
      id: true, sell_now_offers: { where: { status: { in: ['paid', 'delivered', 'closed'] } }, select: { stripe_payment_intent_id: true } },
      auction_items: { where: { status: 'sold' }, select: { bids_auction_items_winning_bid_idTobids: { select: { stripe_payment_intent_id: true } } } },
    },
  });
  const paid = lots.map((lot) => [...lot.sell_now_offers, ...lot.auction_items.map((item) => item.bids_auction_items_winning_bid_idTobids)].flatMap((sale) => sale?.stripe_payment_intent_id ?? []));
  const refunded = new Set((await db.settlements.findMany({
    where: { stripe_payment_intent_id: { in: paid.flat() }, status: 'refunded' }, select: { stripe_payment_intent_id: true },
  })).map((settlement) => settlement.stripe_payment_intent_id));
  return new Set(lots.filter((_lot, i) => paid[i].length > 0 && paid[i].every((id) => refunded.has(id))).map(({ id }) => id));
}

/** The sold lots of an artwork, the oldest first, except those whose payment was given back before the buyer had the work. */
async function sales(tx: Prisma.TransactionClient, artworkId: bigint): Promise<{ handedOver: boolean }[]> {
  const lots = await tx.art_lots.findMany({ where: { artwork_id: artworkId, status: 'sold' }, orderBy: { id: 'asc' }, select: { id: true, ownership_transfers: { select: { id: true }, take: 1 } } });
  const refunded = await refundedLots(tx, lots.filter((lot) => lot.ownership_transfers.length === 0).map(({ id }) => id));
  return lots.filter(({ id }) => !refunded.has(id)).map((lot) => ({ handedOver: lot.ownership_transfers.length > 0 }));
}

/**
 * One work can only be sold once, so it is for sale in one lot at a time, and not again before the buyer has
 * it. The staff can end a sale that nobody paid (`UnpaidSaleService`). An edition without a number can have as
 * many lots as copies. The artwork is locked, because two requests could otherwise both find nothing.
 */
export async function assertNotForSale(tx: Prisma.TransactionClient, artworkId: bigint, { hiddenToo = false } = {}): Promise<void> {
  await tx.$queryRaw`SELECT id FROM artworks WHERE id = ${artworkId} FOR UPDATE`;
  const work = await tx.artworks.findUniqueOrThrow({ where: { id: artworkId }, select: { status: true, ...EDITION } });
  if (work.status === 'archived' && !hiddenToo) throw new UnprocessableEntityException('This work was taken off the website, so it cannot be sold. Put it back first, or write to us.');
  if (work.status === 'draft' && !hiddenToo) throw new UnprocessableEntityException('Publish the work first. Visitors cannot see it yet.');
  const open = await tx.art_lots.count({ where: { artwork_id: artworkId, status: { notIn: [...FINISHED_LOTS] } } });
  if (manyCopies(work)) {
    if (work.edition_total !== null && open + (await sales(tx, artworkId)).length >= work.edition_total)
      throw new UnprocessableEntityException(`All ${work.edition_total} copies are for sale or sold already.`);
    return;
  }
  if (open > 0) throw new UnprocessableEntityException('This artwork is already for sale.');
  // Of older sales it does not matter how they ended: somebody has got the work since.
  if ((await sales(tx, artworkId)).at(-1)?.handedOver === false)
    throw new UnprocessableEntityException('This artwork was sold, and the buyer does not have it yet. When nothing comes of that sale, our staff can end it.');
}

/**
 * Who owns a work and how many copies are left depends on its edition. So the edition stays as it is while the
 * work is for sale, and after a sale. The artwork is locked, as when it is put up for sale.
 */
export async function assertSameEdition(tx: Prisma.TransactionClient, artworkId: bigint, change: Partial<Record<keyof typeof EDITION, unknown>>): Promise<void> {
  await tx.$queryRaw`SELECT id FROM artworks WHERE id = ${artworkId} FOR UPDATE`;
  const work = await tx.artworks.findUniqueOrThrow({ where: { id: artworkId }, select: EDITION });
  if (!(Object.keys(EDITION) as (keyof typeof EDITION)[]).some((field) => change[field] !== undefined && change[field] !== work[field])) return;
  if (await tx.art_lots.count({ where: { artwork_id: artworkId, OR: [{ status: { notIn: ['unsold', 'archived'] } }, { ownership_transfers: { some: {} } }] } }))
    throw new UnprocessableEntityException('Whether it is an original, and the numbers of the edition, cannot change once the work is for sale or was sold.');
}

const SHOWN = { title: true, medium: true, dimensions: true, year_created: true, description: true } as const;

/**
 * People bid on and pay for what the page says. So the seller cannot change it while the work is for sale, or after
 * somebody has got it. The staff can, and the log keeps the old text. `change` is the new text, or 'picture'.
 */
export async function assertPageFree(tx: Prisma.TransactionClient, artworkId: bigint, change: Partial<Record<keyof typeof SHOWN, unknown>> | 'picture'): Promise<void> {
  await tx.$queryRaw`SELECT id FROM artworks WHERE id = ${artworkId} FOR UPDATE`;
  const work = await tx.artworks.findUniqueOrThrow({ where: { id: artworkId }, select: SHOWN });
  if (change !== 'picture' && !(Object.keys(SHOWN) as (keyof typeof SHOWN)[]).some((field) => change[field] !== undefined && change[field] !== work[field])) return;
  // A sale that was given back before the buyer had the work does not count.
  if (await tx.art_lots.count({ where: { artwork_id: artworkId, OR: [{ status: { notIn: ['draft', ...FINISHED_LOTS] } }, { ownership_transfers: { some: {} } }] } }) || (await sales(tx, artworkId)).length > 0)
    throw new UnprocessableEntityException('The text and the picture cannot change while the work is for sale, or after it was sold. Take it back under My sales first, or write to us.');
}

/** A work leaves the website only when nothing about it is open. The artwork is locked. */
export async function assertNothingOpen(tx: Prisma.TransactionClient, artworkId: bigint): Promise<void> {
  await tx.$queryRaw`SELECT id FROM artworks WHERE id = ${artworkId} FOR UPDATE`;
  if (await tx.art_lots.count({ where: { artwork_id: artworkId, status: { notIn: [...FINISHED_LOTS] } } })) throw new UnprocessableEntityException('The work is for sale. Take it back first.');
  if (await tx.consignments.count({ where: { artwork_id: artworkId, status: { in: ['draft', 'active'] } } })) throw new UnprocessableEntityException('The work is with a gallery. End the consignment first.');
  if ((await sales(tx, artworkId)).some(({ handedOver }) => !handedOver)) throw new UnprocessableEntityException('The work was sold, and the buyer does not have it yet.');
}

/** A gallery that our staff has switched off gets nothing new to sell. */
export async function assertGalleryActive(db: Pick<Prisma.TransactionClient, 'galleries'>, galleryId: bigint | null): Promise<void> {
  if (galleryId === null) return;
  const gallery = await db.galleries.findUnique({ where: { id: galleryId }, select: { status: true } });
  if (!gallery) throw new UnprocessableEntityException(`Gallery ${galleryId} does not exist.`);
  if (gallery.status !== 'active') throw new UnprocessableEntityException('This gallery does not work with us at the moment.');
}

/** Whether nothing of the artwork is left to sell, now that one of its lots was sold. */
export async function soldOut(tx: Prisma.TransactionClient, artworkId: bigint): Promise<boolean> {
  const work = await tx.artworks.findUniqueOrThrow({ where: { id: artworkId }, select: EDITION });
  return !manyCopies(work) || (work.edition_total !== null && (await sales(tx, artworkId)).length >= work.edition_total);
}

/** Whether a work that is off the website is in the hands of its buyers, and not of the artist. */
export async function belongsToBuyers(tx: Prisma.TransactionClient, artworkId: bigint): Promise<boolean> {
  const work = await tx.artworks.findUniqueOrThrow({ where: { id: artworkId }, select: { user_id: true, ...EDITION } });
  return manyCopies(work) ? soldOut(tx, artworkId) : await currentOwnerId(tx, Number(artworkId)) !== work.user_id;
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
