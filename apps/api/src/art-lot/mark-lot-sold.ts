import type { Prisma } from '@prisma/client';
import { logged } from '../common/activity-log';
import { appendDomainEvent } from '../settlement/append-domain-event';

/** Lot statuses that still allow a sale. */
export const FOR_SALE = ['active', 'scheduled', 'catalogued'] as const;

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

  // The artwork is sold only when none of its other lots is still for sale.
  const others = await tx.art_lots.count({
    where: { artwork_id: lot.artwork_id, id: { not: lot.id }, status: { in: [...FOR_SALE] } },
  });
  if (others === 0) await logged(tx, 'artworks', lot.artwork_id, () => tx.artworks.update({ where: { id: lot.artwork_id }, data: { status: 'sold', updated_at: now } }));
  return true;
}
