import type { disputes } from '@prisma/client';
import type { PrismaService } from '../prisma.service';

type Subject = Pick<disputes, 'art_lot_id' | 'auction_item_id' | 'sell_now_offer_id' | 'ownership_transfer_id'>;
export type Work = { id: bigint; title: string; slug: string };

const LOT = { select: { artworks: { select: { id: true, title: true, slug: true } } } } as const;

/** The work that each dispute is about. The table has no foreign keys, so a row can point to something that is gone. */
export async function disputedWorks(db: PrismaService, rows: Subject[]): Promise<(row: Subject) => Work | null> {
  const where = (field: keyof Subject) => ({ id: { in: [...new Set(rows.flatMap((row) => row[field] ?? []))] } });
  const byLot = { id: true, art_lots: LOT } as const;
  const [lots, items, offers, transfers] = await Promise.all([
    db.art_lots.findMany({ where: where('art_lot_id'), select: { id: true, ...LOT.select } }),
    db.auctionItem.findMany({ where: where('auction_item_id'), select: byLot }),
    db.sell_now_offers.findMany({ where: where('sell_now_offer_id'), select: byLot }),
    db.ownership_transfers.findMany({ where: where('ownership_transfer_id'), select: byLot }),
  ]);
  const of = (found: { id: bigint; art_lots: { artworks: Work } }[], id: bigint | null) => found.find((one) => one.id === id)?.art_lots.artworks;
  return (row) => lots.find((lot) => lot.id === row.art_lot_id)?.artworks ?? of(items, row.auction_item_id) ?? of(offers, row.sell_now_offer_id) ?? of(transfers, row.ownership_transfer_id) ?? null;
}
