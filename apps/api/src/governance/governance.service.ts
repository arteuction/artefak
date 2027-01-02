import { randomBytes } from 'node:crypto';
import { Injectable, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { FINISHED_LOTS } from '../art-lot/lot-rules';
import { UNDECIDED } from '../auction/undecided-bids';
import { retryOnDeadlock } from '../auth/auth.service';
import { SIGN_INS } from '../auth/auth.types';
import { ERASED_DOMAIN, isErased } from '../auth/erased-user';
import { endSessions } from '../auth/replace-password';
import { logged } from '../common/activity-log';
import { DELIVERY } from '../common/shipping-address';
import { PrismaService } from '../prisma.service';
import { appendDomainEvent } from '../settlement/append-domain-event';

/** What this person sells, or somebody else sells for them. */
const lotsOf = (id: bigint) => ({ OR: [{ consignor_id: id }, { consignments: { is: { owner_id: id } } }] }) satisfies Prisma.art_lotsWhereInput;

const CONSENT = { id: true, governance_policy_id: true, consented_at: true, withdrawn_at: true } as const;

@Injectable()
export class GovernanceService {
  constructor(private readonly prisma: PrismaService) {}

  async listPolicies() {
    return this.prisma.governance_policies.findMany({
      where: { is_active: true },
      select: { id: true, type: true, version: true, effective_from: true, content_url: true, created_at: true },
      orderBy: [{ effective_from: 'desc' }, { id: 'desc' }],
    });
  }

  /** The row is the proof that somebody agreed (GDPR Art. 7), so it says when, from where and to which version. */
  async giveConsent(userId: number, policyId: number, ip?: string, userAgent?: string) {
    const policy = await this.prisma.governance_policies.findUnique({ where: { id: BigInt(policyId) } });
    if (!policy) throw new NotFoundException(`Policy ${policyId} not found`);
    if (!policy.is_active) throw new UnprocessableEntityException(`Policy ${policy.type} v${policy.version} is not active.`);
    const now = new Date();
    const consent = { consented_at: now, withdrawn_at: null, ip_address: ip ?? null, user_agent: userAgent?.slice(0, 512) ?? null, updated_at: now };
    const key = { user_id: BigInt(userId), governance_policy_id: policy.id };
    const save = () => this.prisma.user_consents.upsert({
      where: { user_id_governance_policy_id: key }, create: { ...key, ...consent, created_at: now }, update: consent, select: CONSENT,
    });
    return save().catch((error) => { // two clicks at once: the other one has just saved it
      if (error?.code !== 'P2002') throw error;
      return save();
    });
  }

  /** Asking again keeps the first date. */
  async withdrawConsent(userId: number, policyId: number) {
    const key = { user_id: BigInt(userId), governance_policy_id: BigInt(policyId) };
    const now = new Date();
    await this.prisma.user_consents.updateMany({ where: { ...key, withdrawn_at: null }, data: { withdrawn_at: now, updated_at: now } });
    const consent = await this.prisma.user_consents.findUnique({ where: { user_id_governance_policy_id: key }, select: CONSENT });
    if (!consent) throw new NotFoundException(`Consent for policy ${policyId} not found`);
    return consent;
  }

  /** Also for versions that were replaced since. */
  async myConsents(userId: number) {
    const consents = await this.prisma.user_consents.findMany({
      where: { user_id: BigInt(userId) }, orderBy: [{ consented_at: 'desc' }, { id: 'desc' }],
      select: { ...CONSENT, governance_policies: { select: { id: true, type: true, version: true, effective_from: true, content_url: true } } },
    });
    return consents.map(({ governance_policies: policy, ...consent }) => ({ ...consent, policy }));
  }

  /**
   * GDPR Art. 17. The account stays without name, e-mail and password, because the financial records must be
   * kept. This cannot be undone. It includes the public artist profile and the scans.
   * Not while a sale is open: the other side needs somebody to pay, to send or to receive (Art. 17 (3) b and e).
   * Sessions end first and every step may run twice, so a repeated call is harmless.
   */
  async requestErasure(userId: number) {
    const id = BigInt(userId);
    await retryOnDeadlock(() => this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`;
      const user = await tx.user.findUniqueOrThrow({ where: { id }, select: { email: true, role: true } });
      if (user.role === 'admin') throw new UnprocessableEntityException('Admin accounts cannot be erased.');

      const now = new Date();
      // First, so that nobody can put a work of this person up for sale, or accept an offer of theirs, any more.
      await tx.consignments.updateMany({ where: { OR: [{ owner_id: id }, { consignor_id: id }], status: { in: ['draft', 'active'] } }, data: { status: 'terminated', updated_at: now } });
      for (const { id: lot } of await tx.art_lots.findMany({ where: { ...lotsOf(id), status: 'draft' }, select: { id: true }, orderBy: { id: 'asc' } }))
        await logged(tx, 'art_lots', lot, () => tx.art_lots.updateMany({ where: { id: lot, status: 'draft' }, data: { status: 'archived', updated_at: now } }));
      await tx.sell_now_offers.updateMany({ where: { buyer_id: id, status: { in: ['submitted', 'countered'] } }, data: { status: 'expired', updated_at: now } });
      const open = await this.unfinished(tx, id);
      if (open.length > 0) throw new UnprocessableEntityException(`Your account cannot be erased yet. ${open.join(' ')}`);

      await endSessions(tx, id);
      await tx.password_reset_tokens.deleteMany({ where: { email: user.email } });
      await tx.gallery_staff.updateMany({ where: { user_id: id, status: 'active' }, data: { status: 'revoked', updated_at: now } }); // the admin page shows a gallery without an owner
      await tx.collections.deleteMany({ where: { owner_id: id } }); // nobody else can change or remove them
      await tx.api_clients.updateMany({ where: { user_id: id, deleted_at: null }, data: { is_active: false, deleted_at: now, updated_at: now } });
      await tx.user_consents.updateMany({ where: { user_id: id, withdrawn_at: null }, data: { withdrawn_at: now } });
      await tx.admin_audit_log.updateMany({ where: { actor_id: id, action: { in: SIGN_INS } }, data: { payload: null } }); // the address of each sign-in
      await tx.artmetro_artifact_scans.updateMany({ where: { user_id: id }, data: { ip_address: null, user_agent: null, referrer: null } });

      const profile = await tx.artist_profiles.findUnique({ where: { user_id: id }, select: { id: true } });
      if (profile) {
        await tx.artist_profiles.update({ where: { id: profile.id }, data: {
          display_name: 'Erased artist', slug: `erased_artist_${profile.id}`, bio: null, website: null, instagram_handle: null, review_note: null,
          status: 'suspended', updated_at: now, // no longer public
        } });
        await tx.artist_applications.updateMany({ where: { artist_profile_id: profile.id }, data: { portfolio_url: null, motivation: null, review_note: null, updated_at: now } });
        await tx.artist_applications.updateMany({ where: { artist_profile_id: profile.id, status: { in: ['draft', 'submitted', 'under_review'] } }, data: { status: 'rejected' } }); // nobody waits for an answer
      }

      if (isErased(user.email)) return;
      const name = `erased_user_${userId}`;
      // The random part: nobody can take the address in advance and so block the erasure.
      const email = `${name}_${randomBytes(6).toString('hex')}${ERASED_DOMAIN}`;
      await tx.user.update({ where: { id }, data: { name, email, password: '', remember_token: null, email_verified_at: null, updated_at: now } });
      await appendDomainEvent(tx, {
        aggregateType: 'User', aggregateId: id, eventType: 'user.erased',
        payload: { reason: 'GDPR Art. 17 erasure request' }, idempotencyKey: `user.erased:${userId}`,
      });
    }, { isolationLevel: 'ReadCommitted' }));
    return { message: 'Your account and profile have been erased. Records of sales, bids and deliveries are kept. Your works stay on the website, without your name.' };
  }

  /** What still needs this person, in words for them. A sale whose whole payment was given back is finished. */
  private async unfinished(tx: Prisma.TransactionClient, id: bigint): Promise<string[]> {
    const sold = lotsOf(id);
    const [leading, forSale, offers, wins] = [
      await tx.bid.count({ where: { user_id: id, status: 'accepted', auction_item: { OR: [{ status: { in: ['pending', 'open'] } }, UNDECIDED] } } }),
      await tx.art_lots.count({ where: { ...sold, status: { notIn: ['draft', ...FINISHED_LOTS] } } }),
      await tx.sell_now_offers.findMany({
        where: { status: { in: ['accepted', 'paid', 'delivered'] }, OR: [{ buyer_id: id }, { art_lots: sold }] }, select: { stripe_payment_intent_id: true },
      }),
      await tx.auctionItem.findMany({
        where: {
          status: 'sold', fulfillment_status: { in: ['awaiting_payment', 'paid', 'preparing', 'shipped'] },
          OR: [{ winner_user_id: id }, { bids_auction_items_winning_bid_idTobids: { is: { user_id: id } } }, { art_lots: sold }],
        },
        select: { bids_auction_items_winning_bid_idTobids: { select: { stripe_payment_intent_id: true } } },
      }),
    ];
    const payments = [...offers, ...wins.map((win) => win.bids_auction_items_winning_bid_idTobids)].map((sale) => sale?.stripe_payment_intent_id ?? null);
    const refunded = await tx.settlements.count({ where: { stripe_payment_intent_id: { in: payments.filter((payment) => payment !== null) }, status: 'refunded' } });
    return [
      ...(leading > 0 ? ['You have the highest bid in an auction that is not decided.'] : []),
      ...(forSale > 0 ? ['A work of yours is for sale. Take it back under My sales, or write to us if somebody else sells it for you.'] : []),
      ...(payments.length > refunded ? ['A work that you bought or sold is not paid or delivered yet.'] : []),
    ];
  }

  /** GDPR Art. 15 and 20: the data of the user as one document. The first sections are the ones of Laravel. */
  async exportData(userId: number) {
    const id = BigInt(userId);
    const lots = { artworks: { user_id: id, deleted_at: null } };
    const [subject, artworks, offers, bids, donations, impact, watchlist, sales, wins, artist_profile, consignments, deliveries, direct_deliveries, book_purchases, books, book_reviews, consents, reports, lots_for_sale, galleries, collections] = await Promise.all([
      this.prisma.user.findUniqueOrThrow({ where: { id }, select: { id: true, name: true, email: true, role: true, created_at: true } }),
      this.prisma.artworks.findMany({ where: lots.artworks, select: { id: true, title: true, medium: true, year_created: true, status: true, created_at: true } }),
      this.prisma.sell_now_offers.findMany({ where: { buyer_id: id }, select: {
        id: true, art_lot_id: true, status: true, offered_price_cents: true, agreed_price_cents: true, currency: true, created_at: true, updated_at: true,
      } }),
      this.prisma.bid.findMany({ where: { user_id: id }, select: { id: true, auction_item_id: true, amount_cents: true, status: true, created_at: true } }),
      this.prisma.donations.findMany({ where: { donor_id: id }, select: { id: true, donated_cents: true, currency: true, status: true, created_at: true } }),
      this.prisma.impact_events.findMany({ where: { art_lots: lots }, select: { id: true, sdg_number: true, metric: true, magnitude: true, currency: true, type: true, created_at: true } }),
      this.prisma.watchlist.findMany({ where: { user_id: id }, select: { id: true, subject_type: true, subject_id: true, created_at: true } }),
      this.prisma.sell_now_offers.findMany({ where: { art_lots: lots, stripe_payment_intent_id: { not: null } }, select: { stripe_payment_intent_id: true } }),
      this.prisma.bid.findMany({ where: { auction_item: { art_lots: lots }, status: 'won', stripe_payment_intent_id: { not: null } }, select: { stripe_payment_intent_id: true } }),
      this.prisma.artist_profiles.findUnique({ where: { user_id: id }, select: {
        display_name: true, slug: true, bio: true, website: true, instagram_handle: true, status: true, review_note: true, terms_accepted_at: true, terms_version: true, created_at: true,
        artist_applications: { select: { status: true, portfolio_url: true, motivation: true, review_note: true, reviewed_at: true, created_at: true }, orderBy: { id: 'asc' } },
      } }),
      this.prisma.consignments.findMany({ where: { OR: [{ owner_id: id }, { consignor_id: id }] }, select: { id: true, artwork_id: true, gallery_id: true, commission_bps: true, status: true, starts_at: true, ends_at: true, created_at: true } }),
      this.prisma.auction_fulfillments.findMany({ where: { winner_user_id: id }, select: { auction_item_id: true, ...DELIVERY.select } }),
      this.prisma.direct_sale_deliveries.findMany({ where: { sell_now_offers: { buyer_id: id } }, select: { sell_now_offer_id: true, ...DELIVERY.select, notes: true } }),
      this.prisma.book_purchases.findMany({ where: { buyer_id: id }, select: { id: true, book_id: true, status: true, price_cents: true, refunded_cents: true, currency: true, paid_at: true, created_at: true } }),
      this.prisma.book_entitlements.findMany({ where: { user_id: id }, select: { book_id: true, source: true, granted_at: true, revoked_at: true } }),
      this.prisma.book_reviews.findMany({ where: { user_id: id, deleted_at: null }, select: { book_id: true, rating: true, headline: true, body: true, is_approved: true, created_at: true } }),
      this.prisma.user_consents.findMany({ where: { user_id: id }, select: { consented_at: true, withdrawn_at: true, ip_address: true, user_agent: true, governance_policies: { select: { type: true, version: true } } } }),
      this.prisma.disputes.findMany({ where: { opened_by: id }, select: { id: true, type: true, description: true, status: true, resolution: true, created_at: true, resolved_at: true } }),
      this.prisma.art_lots.findMany({ where: lotsOf(id), select: {
        id: true, artwork_id: true, sale_mode: true, status: true, starting_bid_cents: true, reserve_price_cents: true, currency: true, created_at: true, closed_at: true,
        sell_now_offers: { where: { status: { in: ['accepted', 'paid', 'delivered', 'closed'] } }, select: { status: true, agreed_price_cents: true } },
        auction_items: { where: { status: 'sold' }, select: { fulfillment_status: true, bids_auction_items_winning_bid_idTobids: { select: { amount_cents: true } } } },
      } }),
      this.prisma.gallery_staff.findMany({ where: { user_id: id }, select: { gallery_id: true, role: true, status: true, invited_at: true, accepted_at: true } }),
      this.prisma.collections.findMany({ where: { owner_id: id }, select: { title: true, description: true, visibility: true, created_at: true, collection_artworks: { select: { artwork_id: true, note: true } } } }),
    ]);
    // Settlements are tied to the sale of the artwork only by its payment.
    const payments = [...sales, ...wins].map((sale) => sale.stripe_payment_intent_id!);
    const ledger = await this.prisma.ledger_entries.findMany({
      where: { settlements: { stripe_payment_intent_id: { in: payments } } },
      select: { id: true, settlement_id: true, type: true, amount_cents: true, currency: true, note: true, created_at: true },
    });
    return {
      exported_at: new Date().toISOString(), schema_version: '1.0',
      subject, artworks, sell_now_offers: offers, bids, donations, ledger_entries: ledger, impact_events: impact, watchlist,
      artist_profile, consignments, deliveries: [...deliveries, ...direct_deliveries], book_purchases, books, book_reviews, consents, reports,
      gallery_roles: galleries, collections,
      sales: lots_for_sale.map(({ auction_items, ...lot }) => ({
        ...lot, auction_items: auction_items.map((item) => ({ fulfillment_status: item.fulfillment_status, price_cents: item.bids_auction_items_winning_bid_idTobids?.amount_cents ?? null })),
      })),
    };
  }
}
