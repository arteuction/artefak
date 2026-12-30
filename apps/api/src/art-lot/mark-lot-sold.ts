import type { Prisma } from '@prisma/client';
import { logged } from '../common/activity-log';
import { appendDomainEvent } from '../settlement/append-domain-event';
import { soldOut } from './lot-rules';

/** Lot statuses that still allow a sale. */
export const FOR_SALE = ['active', 'scheduled', 'catalogued'] as const;

/** Offers that nobody can accept any more. The caller holds the lock of the lot. */
export async function rejectOpenOffers(tx: Prisma.TransactionClient, lotId: bigint, now: Date): Promise<void> {
  await tx.sell_now_offers.updateMany({ where: { art_lot_id: lotId, status: { in: ['submitted', 'countered'] } }, data: { status: 'rejected', updated_at: now } });
}

/** A sold work that is for sale again: visitors must not read that it is sold. */
export async function listAgain(tx: Prisma.TransactionClient, artworkId: bigint, now: Date): Promise<void> {
  if (await tx.artworks.count({ where: { id: artworkId, status: 'sold' } }))
    await logged(tx, 'artworks', artworkId, () => tx.artworks.update({ where: { id: artworkId }, data: { status: 'listed', updated_at: now } }));
}

/**
 * Port of Laravel CloseArtLot with outcome "sold". The caller holds the locks.
 * Returns false when the lot is already sold.
 */
export async function markLotSold(
  tx: Prisma.TransactionClient, lotId: bigint,
  sale: { priceCents: bigint; buyerId: bigint; idempotencyKey: string }, now: Date,
): Promise<boolean> {
  const lot = await tx.art_lots.findUniqueOrThrow({ where: { id: lotId }, select: { id: true, status: true, artwork_id: true } });
  if (lot.status === 'sold') return false;
  if (!(FOR_SALE as readonly string[]).includes(lot.status)) throw new Error(`ArtLot ${lot.id} cannot be sold from status '${lot.status}'`);

  await logged(tx, 'art_lots', lot.id, () => tx.art_lots.update({ where: { id: lot.id }, data: { status: 'sold', closed_at: now, updated_at: now } }));
  await appendDomainEvent(tx, {
    aggregateType: 'ArtLot', aggregateId: lot.id, eventType: 'art_lot.sold',
    payload: { sold_price_cents: Number(sale.priceCents), buyer_id: Number(sale.buyerId) },
    idempotencyKey: sale.idempotencyKey,
  });

  await rejectOpenOffers(tx, lot.id, now);

  // The artwork is sold only when none of its other lots is still for sale, and no copy is left.
  const others = await tx.art_lots.count({
    where: { artwork_id: lot.artwork_id, id: { not: lot.id }, status: { in: [...FOR_SALE] } },
  });
  if (others === 0 && await soldOut(tx, lot.artwork_id)) await logged(tx, 'artworks', lot.artwork_id, () => tx.artworks.update({ where: { id: lot.artwork_id }, data: { status: 'sold', updated_at: now } }));
  return true;
}
