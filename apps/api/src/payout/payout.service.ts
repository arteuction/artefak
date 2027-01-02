import { ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { paged } from '../common/paged';
import { PrismaService } from '../prisma.service';

type Json = Record<string, unknown>;
type Lines = Prisma.settlement_linesWhereInput;

/** What a recipient may know of a sale. Not the payment of the buyer. */
const LINE = {
  id: true, settlement_id: true, recipient_type: true, amount_cents: true, currency: true, status: true, stripe_transfer_id: true,
  settlements: { select: { gross_cents: true, profile_key: true, artist_bps: true, status: true, created_at: true } },
  refund_lines: { select: { amount_cents: true } },
} satisfies Prisma.settlement_linesSelect;

/**
 * Where the part of a line is that was not given back to the buyer. A refund can stop a transfer that never reached Stripe:
 * such a line has no transfer and still waits. A canceled line is not paid out any more.
 */
const PLACES = {
  pending_cents: { OR: [{ status: { in: ['pending', 'processing'] } }, { status: 'reversal_pending', stripe_transfer_id: null }] },
  transferred_cents: { OR: [{ status: { in: ['transferred', 'reversed'] } }, { status: 'reversal_pending', stripe_transfer_id: { not: null } }] },
  reversed_cents: { status: 'canceled' },
} satisfies Record<string, Lines>;
type Place = keyof typeof PLACES;

/** Reads what the settlements gave to somebody. It never changes or pays anything. */
@Injectable()
export class PayoutService {
  constructor(private readonly prisma: PrismaService) {}

  /** The shares of the caller in sold works and books. */
  async artistPayouts(userId: number, query: Json = {}) {
    const me = BigInt(userId);
    // A line without a user has the number of the user in legal_entity_id. The other recipients are the fund and the operations.
    const payouts = await this.payouts({ recipient_type: { in: ['artist', 'author', 'co_author'] }, OR: [{ user_id: me }, { user_id: null, legal_entity_id: me }] }, query);
    const subjects = await this.subjects(payouts.data.map(({ settlement_id }) => settlement_id));
    return { ...payouts, data: payouts.data.map((line) => ({ ...line, subject: subjects.get(line.settlement_id) ?? null })) };
  }

  /** The shares of a gallery, for its active owner or finance staff only. A line has no number of a gallery yet, so the role and the name find it. */
  async galleryPayouts(galleryId: number, userId: number, query: Json = {}) {
    const gallery = await this.prisma.galleries.findUnique({ where: { id: BigInt(galleryId) }, select: { id: true, name: true } });
    if (!gallery) throw new NotFoundException(`Gallery ${galleryId} not found`);
    const member = await this.prisma.gallery_staff.findFirst({
      where: { gallery_id: gallery.id, user_id: BigInt(userId), status: 'active', role: { in: ['owner', 'finance'] } }, select: { id: true },
    });
    if (!member) throw new ForbiddenException('Must hold owner or finance role at this gallery.');
    return { gallery, ...await this.payouts({ entity_role: 'gallery', entity_name: gallery.name }, query) };
  }

  /** Which work or book each of the settlements was for. */
  private async subjects(settlementIds: bigint[]) {
    const sales = await this.prisma.settlements.findMany({ where: { id: { in: settlementIds } }, select: { id: true, stripe_payment_intent_id: true, book_purchase_id: true } });
    const where = { stripe_payment_intent_id: { in: sales.map((sale) => sale.stripe_payment_intent_id) } };
    const named = { select: { title: true, slug: true } } as const;
    const lot = { select: { artworks: named } } as const;
    const [bids, offers, purchases] = await Promise.all([
      this.prisma.bid.findMany({ where, select: { stripe_payment_intent_id: true, auction_item: { select: { art_lots: lot } } } }),
      this.prisma.sell_now_offers.findMany({ where, select: { stripe_payment_intent_id: true, art_lots: lot } }),
      this.prisma.book_purchases.findMany({ where: { id: { in: sales.flatMap((sale) => sale.book_purchase_id ?? []) } }, select: { id: true, books: named } }),
    ]);
    const works = new Map([...bids.map((bid) => [bid.stripe_payment_intent_id, bid.auction_item.art_lots?.artworks] as const), ...offers.map((offer) => [offer.stripe_payment_intent_id, offer.art_lots.artworks] as const)]);
    const books = new Map(purchases.map((purchase) => [purchase.id, purchase.books]));
    return new Map(sales.map(({ id, stripe_payment_intent_id, book_purchase_id }) => {
      const book = book_purchase_id !== null && books.get(book_purchase_id);
      const work = works.get(stripe_payment_intent_id);
      return [id, book ? { type: 'book', ...book } : work ? { type: 'artwork', ...work } : null] as const;
    }));
  }

  private async payouts(where: Lines, query: Json) {
    const [{ data, meta }, summary] = await Promise.all([
      paged<Prisma.settlement_linesGetPayload<{ select: typeof LINE }>>(this.prisma.settlement_lines, { where, select: LINE, orderBy: { id: 'desc' } }, query),
      this.summary(where),
    ]);
    return { summary, data: data.map(({ settlements: settlement, refund_lines, ...line }) => ({ ...line, refunded_cents: refund_lines.reduce((sum, { amount_cents }) => sum + amount_cents, 0), settlement })), meta };
  }

  /**
   * All lines together, for each currency: what waits, what was sent, and what went or goes back to buyers. The three add up
   * to `allocated_cents`, also when only a part of a sale was given back. `gross_cents` counts a sale once and leaves out
   * those that were given back completely.
   */
  private async summary(where: Lines) {
    const [sales, kept, places] = await Promise.all([
      this.prisma.settlements.groupBy({ by: ['currency'], where: { settlement_lines: { some: where } }, _count: true }),
      this.prisma.settlements.groupBy({ by: ['currency'], where: { settlement_lines: { some: where }, status: { not: 'refunded' } }, _sum: { gross_cents: true } }),
      Promise.all((Object.keys(PLACES) as Place[]).map(async (place) => {
        const lines = { AND: [where, PLACES[place]] };
        const [amounts, refunds] = await Promise.all([
          this.prisma.settlement_lines.groupBy({ by: ['currency'], where: lines, _sum: { amount_cents: true } }),
          this.prisma.refund_lines.groupBy({ by: ['currency'], where: { settlement_lines: lines }, _sum: { amount_cents: true } }),
        ]);
        return { place, amounts, refunds };
      })),
    ]);
    return sales.map(({ currency, _count: settlement_count }) => {
      const of = (rows: { currency: string; _sum: { amount_cents: number | null } }[]) => rows.find((row) => row.currency === currency)?._sum.amount_cents ?? 0;
      const sum = { allocated_cents: 0, pending_cents: 0, transferred_cents: 0, reversed_cents: 0 };
      for (const { place, amounts, refunds } of places) {
        const [amount, back] = [of(amounts), of(refunds)];
        sum.allocated_cents += amount;
        sum[place] += amount - back;
        sum.reversed_cents += back;
      }
      return { currency, ...sum, gross_cents: kept.find((row) => row.currency === currency)?._sum.gross_cents ?? 0, settlement_count };
    });
  }
}
