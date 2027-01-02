import type { disputes } from '@prisma/client';
import { PUBLIC_LOT_STATUSES } from '../art-lot/lot-rules';
import type { PrismaService } from '../prisma.service';

type Subject = Pick<disputes, 'art_lot_id' | 'auction_item_id' | 'sell_now_offer_id' | 'ownership_transfer_id'>;
export type Work = { id: bigint; title: string; slug: string };
type Lot = { status: string; consignor_id: bigint | null; artworks: Work };

const LOT = { select: { status: true, consignor_id: true, artworks: { select: { id: true, title: true, slug: true } } } } as const;

/**
 * The work that each dispute is about. The table has no foreign keys, so a row can point to something that is gone.
 * Anybody can open a dispute about any number. So a `reader` who is not staff gets no work that is hidden from them.
 */
export async function disputedWorks(db: PrismaService, rows: Subject[], reader?: bigint): Promise<(row: Subject) => Work | null> {
  const where = (field: keyof Subject) => ({ id: { in: [...new Set(rows.flatMap((row) => row[field] ?? []))] } });
  const [lots, items, offers, transfers] = await Promise.all([
    db.art_lots.findMany({ where: where('art_lot_id'), select: { id: true, ...LOT.select } }),
    db.auctionItem.findMany({ where: where('auction_item_id'), select: { id: true, winner_user_id: true, art_lots: LOT } }),
    db.sell_now_offers.findMany({ where: where('sell_now_offer_id'), select: { id: true, buyer_id: true, art_lots: LOT } }),
    db.ownership_transfers.findMany({ where: where('ownership_transfer_id'), select: { id: true, to_user_id: true, art_lots: LOT } }),
  ]);
  const shown = (lot?: Lot, buyer?: bigint | null) =>
    (lot && (reader === undefined || (PUBLIC_LOT_STATUSES as readonly string[]).includes(lot.status) || lot.consignor_id === reader || buyer === reader) ? lot.artworks : null);
  return (row) => {
    const [item, offer, transfer] = [items.find(({ id }) => id === row.auction_item_id), offers.find(({ id }) => id === row.sell_now_offer_id), transfers.find(({ id }) => id === row.ownership_transfer_id)];
    return shown(lots.find(({ id }) => id === row.art_lot_id)) ?? shown(item?.art_lots, item?.winner_user_id) ?? shown(offer?.art_lots, offer?.buyer_id) ?? shown(transfer?.art_lots, transfer?.to_user_id);
  };
}
