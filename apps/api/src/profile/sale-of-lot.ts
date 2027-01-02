import { PrismaService } from '../prisma.service';
import { SETTLED_FOR_US } from '../settlement/payment-disputes';

type Progress = 'unpaid' | 'paid' | 'shipped' | 'delivered';
export interface SaleView { price_cents: bigint | null; progress: Progress | 'disputed' | null }
interface Sale { offer?: bigint; item?: bigint; price: bigint | null; progress: Progress | null; payment: string | null }

const PROGRESS: Record<string, Progress> = {
  accepted: 'unpaid', awaiting_payment: 'unpaid', payment_failed: 'unpaid', paid: 'paid', preparing: 'paid', shipped: 'shipped', delivered: 'delivered', closed: 'delivered',
};
const ORDER = [null, 'unpaid', 'paid', 'shipped', 'delivered'];

/**
 * For the seller of sold lots: the price, and how far the sale is. A lot can have several offers that were accepted, and
 * a won auction besides: then the one counts with which the work was handed over, or the one that is furthest.
 */
export async function salesOfLots(db: PrismaService, lotIds: bigint[]): Promise<Map<bigint, SaleView>> {
  if (lotIds.length === 0) return new Map();
  const lots = await db.art_lots.findMany({
    where: { id: { in: lotIds } },
    select: {
      id: true,
      sell_now_offers: { where: { status: { in: ['accepted', 'paid', 'delivered', 'closed'] } }, orderBy: { id: 'desc' }, select: { id: true, status: true, agreed_price_cents: true, stripe_payment_intent_id: true, delivery: { select: { shipped_at: true } } } },
      auction_items: {
        where: { status: 'sold' }, orderBy: { id: 'desc' },
        select: { id: true, fulfillment_status: true, bids_auction_items_winning_bid_idTobids: { select: { amount_cents: true, stripe_payment_intent_id: true } } },
      },
      ownership_transfers: { where: { channel: { not: 'private' } }, orderBy: { id: 'desc' }, take: 1, select: { auction_item_id: true, sell_now_offer_id: true, transfer_price_cents: true } },
    },
  });
  const chosen = lots.map((lot) => {
    const sales: Sale[] = [
      ...lot.sell_now_offers.map((offer) => ({ offer: offer.id, price: offer.agreed_price_cents, progress: offer.status === 'paid' && offer.delivery?.shipped_at ? 'shipped' as const : PROGRESS[offer.status] ?? null, payment: offer.stripe_payment_intent_id })),
      ...lot.auction_items.map(({ id, fulfillment_status, bids_auction_items_winning_bid_idTobids: bid }) =>
        ({ item: id, price: bid?.amount_cents ?? null, progress: PROGRESS[fulfillment_status ?? ''] ?? null, payment: bid?.stripe_payment_intent_id ?? null })),
    ];
    const [handedOver] = lot.ownership_transfers;
    if (handedOver) {
      const sale = sales.find(({ offer, item }) => (offer !== undefined && offer === handedOver.sell_now_offer_id) || (item !== undefined && item === handedOver.auction_item_id));
      return { id: lot.id, price: handedOver.transfer_price_cents, progress: 'delivered' as const, payment: sale?.payment ?? null };
    }
    const [furthest] = sales.sort((a, b) => ORDER.indexOf(b.progress) - ORDER.indexOf(a.progress)); // equal ones keep their order
    return { id: lot.id, price: furthest?.price ?? null, progress: furthest?.progress ?? null, payment: furthest?.payment ?? null };
  });
  const disputed = new Set((await db.payment_disputes.findMany({
    where: { stripe_payment_intent_id: { in: chosen.flatMap(({ payment }) => payment ?? []) }, status: { notIn: SETTLED_FOR_US } }, select: { stripe_payment_intent_id: true },
  })).map((dispute) => dispute.stripe_payment_intent_id));
  return new Map(chosen.map(({ id, price, progress, payment }) => [id, { price_cents: price, progress: payment !== null && disputed.has(payment) ? 'disputed' : progress }]));
}
