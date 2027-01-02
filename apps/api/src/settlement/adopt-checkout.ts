import { appUrl } from '../common/public-urls';
import type { PrismaService } from '../prisma.service';

/** Stripe and this server do not have exactly the same time. */
const CLOCKS_SECONDS = 60;

/**
 * Writes down the page on which an offer or a purchase is paid, when this database does not know it. After a restore from
 * a backup the page can be newer than the database. Without its number the sale stays unpaid, and the buyer could pay again.
 *
 * Only for a page that leads back to this website and has the same price. A row that is newer than the page is another
 * sale, which has the number of a lost one.
 */
export async function adoptCheckout(prisma: PrismaService, page: any): Promise<void> {
  const { id, amount_total: cents, created, success_url: back, metadata } = page ?? {};
  if (!id || !Number.isSafeInteger(cents) || !Number.isSafeInteger(created) || !String(back ?? '').startsWith(`${appUrl()}/`)) return;
  const { sell_now_offer_id: offer, book_purchase_id: purchase } = metadata ?? {};
  const made = new Date((created + CLOCKS_SECONDS) * 1000);
  if (/^\d{1,18}$/.test(offer ?? '')) await prisma.$executeRaw`
    UPDATE sell_now_offers SET stripe_checkout_session_id = ${id}
    WHERE id = ${BigInt(offer)} AND status = 'accepted' AND stripe_payment_intent_id IS NULL AND COALESCE(agreed_price_cents, offered_price_cents) = ${cents}
      AND (stripe_checkout_session_id IS NULL OR stripe_checkout_session_id <> ${id}) AND (created_at IS NULL OR created_at <= ${made})`;
  if (/^\d{1,18}$/.test(purchase ?? '')) await prisma.$executeRaw`
    UPDATE book_purchases SET stripe_checkout_session_id = ${id}
    WHERE id = ${BigInt(purchase)} AND status = 'pending' AND stripe_payment_intent_id IS NULL AND gross_cents = ${cents}
      AND (stripe_checkout_session_id IS NULL OR stripe_checkout_session_id <> ${id}) AND (created_at IS NULL OR created_at <= ${made})`;
}
