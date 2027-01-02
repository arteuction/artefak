import { Injectable } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma.service';
import { CreateSettlement } from './create-settlement';
import { Money } from './money';
import type { RecipientLine } from './recipient-line';
import { SettlementCalculator } from './settlement-calculator';
import { SplitProfile } from './split-profile';

export interface BookPayment {
  purchaseId:      bigint;
  paymentIntentId: string;
  stripeEventId:   string;
  amountCents:     number;
  currency:        string;
}

interface PurchaseRow {
  id: bigint; buyer_id: bigint; book_id: bigint; status: string; currency: string;
  gross_cents: number; split_base_cents: number; profile_key: string;
  stripe_payment_intent_id: string | null;
}

/**
 * Port of Laravel FinalizePaidBookPurchase + CreateBookSettlement, in one transaction:
 * verify the payment, mark the purchase paid, grant access, write settlement and ledger.
 * The split is taken from split_base_cents (gross - tax - fee), never from gross.
 * Idempotent: a purchase that is already paid is left as it is.
 */
@Injectable()
export class FinalizeBookPurchaseService {
  private readonly calc = new SettlementCalculator();

  constructor(
    private readonly prisma: PrismaService,
    private readonly writer: CreateSettlement,
  ) {}

  /** Returns true when this call finalised the purchase. */
  async execute(p: BookPayment): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      const [purchase] = await tx.$queryRaw<PurchaseRow[]>`
        SELECT id, buyer_id, book_id, status, currency, gross_cents, split_base_cents,
               profile_key, stripe_payment_intent_id
        FROM book_purchases WHERE id = ${p.purchaseId} FOR UPDATE
      `;
      if (!purchase) throw new Error(`Book purchase ${p.purchaseId} not found.`);
      if (purchase.stripe_payment_intent_id && purchase.stripe_payment_intent_id !== p.paymentIntentId)
        throw new Error(`Book purchase ${p.purchaseId}: payment_intent differs from the recorded one.`);
      if (purchase.status === 'paid') return false;
      if (purchase.status !== 'pending')
        throw new Error(`Cannot finalise book purchase ${p.purchaseId} in status ${purchase.status}.`);
      if (purchase.currency !== p.currency.toUpperCase())
        throw new Error(`Book purchase ${p.purchaseId}: expected ${purchase.currency}, Stripe sent ${p.currency}.`);
      if (Number(purchase.gross_cents) !== p.amountCents)
        throw new Error(`Book purchase ${p.purchaseId}: expected ${purchase.gross_cents} cents, Stripe sent ${p.amountCents}.`);

      const result = this.calc.calculate(
        Money.fromCents(Number(purchase.split_base_cents), purchase.currency),
        SplitProfile.fromKey(purchase.profile_key),
      );

      const now = new Date();
      await tx.book_purchases.update({
        where: { id: purchase.id },
        data: {
          status: 'paid', stripe_payment_intent_id: p.paymentIntentId, paid_at: now, updated_at: now,
          author_bps: result.artistBps, fund_bps: result.fundBps, ops_bps: result.opsBps,
        },
      });

      // A repurchase after a refund finds the revoked row (unique on user, book, source) and reopens it.
      const key = { user_id: purchase.buyer_id, book_id: purchase.book_id, source: 'paid' as const };
      await tx.book_entitlements.upsert({
        where:  { user_id_book_id_source: key },
        create: { ...key, book_purchase_id: purchase.id, granted_at: now },
        update: { book_purchase_id: purchase.id, granted_at: now, revoked_at: null },
      });

      await this.writer.execute(
        result, p.paymentIntentId, p.stripeEventId, await this.recipients(tx, purchase.book_id, result),
        undefined, Number(purchase.id),
        { status: 'completed', tx, ledgerKeyPrefix: 'book_settlement', ledgerNote: 'Book sale split' },
      );
      return true;
    });
  }

  private async recipients(
    tx: Prisma.TransactionClient,
    bookId: bigint,
    result: ReturnType<SettlementCalculator['calculate']>,
  ): Promise<RecipientLine[]> {
    let authors: { id: bigint; weight: number }[] = (
      await tx.bookAuthor.findMany({
        where: { book_id: bookId }, orderBy: { id: 'asc' }, select: { author_id: true, share_bps: true },
      })
    ).map((a) => ({ id: a.author_id, weight: a.share_bps }));

    if (authors.length === 0) {
      const book = await tx.book.findUniqueOrThrow({ where: { id: bookId }, select: { owner_id: true } });
      authors = [{ id: book.owner_id, weight: 10000 }];
    }

    // Allocated by position: an object keyed by id would be reordered numerically and could
    // give the rounding cent to a different author than Laravel does.
    const parts = result.artist.allocate(authors.map((a) => a.weight));
    if (parts.reduce((sum, m) => sum + m.cents, 0) !== result.artist.cents)
      throw new Error(`Book ${bookId}: author shares do not cover the author pool.`);

    const none = { legalEntityId: null, userId: null, entityName: null, entityEik: null, entityRole: null, stripeAccountId: null };
    return [
      ...authors.map((a, i): RecipientLine => ({
        ...none, type: 'author', legalEntityId: Number(a.id), userId: Number(a.id), amount: parts[i], weight: parts[i].cents,
      })),
      { ...none, type: 'fund', amount: result.fund, weight: 1 },
      { ...none, type: 'ops',  amount: result.ops,  weight: 1 },
    ];
  }
}
