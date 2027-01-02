import { randomBytes } from 'node:crypto';
import { Injectable, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { ERASED_DOMAIN, isErased } from '../auth/erased-user';
import { PrismaService } from '../prisma.service';
import { appendDomainEvent } from '../settlement/append-domain-event';

@Injectable()
export class GovernanceService {
  constructor(private readonly prisma: PrismaService) {}

  async listPolicies() {
    return this.prisma.governance_policies.findMany({
      where: { is_active: true },
      select: { id: true, type: true, version: true, effective_from: true, content_url: true, created_at: true },
      orderBy: [{ effective_from: 'desc' }],
    });
  }

  async giveConsent(userId: number, policyId: number, ip?: string, userAgent?: string) {
    const policy = await this.prisma.governance_policies.findFirst({ where: { id: BigInt(policyId) } });
    if (!policy) throw new NotFoundException(`Policy ${policyId} not found`);
    return this.prisma.user_consents.upsert({
      where: { user_id_governance_policy_id: { user_id: BigInt(userId), governance_policy_id: BigInt(policyId) } },
      create: {
        user_id: BigInt(userId),
        governance_policy_id: BigInt(policyId),
        consented_at: new Date(),
        ip_address: ip ?? null,
        user_agent: userAgent ?? null,
      },
      update: {
        consented_at: new Date(),
        withdrawn_at: null,
        ip_address: ip ?? null,
      },
      select: { id: true, governance_policy_id: true, consented_at: true },
    });
  }

  async withdrawConsent(userId: number, policyId: number) {
    const consent = await this.prisma.user_consents.findFirst({
      where: { user_id: BigInt(userId), governance_policy_id: BigInt(policyId) },
    });
    if (!consent) throw new NotFoundException(`Consent for policy ${policyId} not found`);
    return this.prisma.user_consents.update({
      where: { id: consent.id },
      data: { withdrawn_at: new Date() },
      select: { id: true, governance_policy_id: true, withdrawn_at: true },
    });
  }

  async myConsents(userId: number) {
    return this.prisma.user_consents.findMany({
      where: { user_id: BigInt(userId) },
      select: { id: true, governance_policy_id: true, consented_at: true, withdrawn_at: true },
      orderBy: [{ consented_at: 'desc' }],
    });
  }

  /**
   * GDPR Art. 17. The account stays without name, e-mail and password, because the financial records must be
   * kept. This cannot be undone. It includes the public artist profile and the scans.
   * Sessions end first and every step may run twice, so a repeated call is harmless.
   */
  async requestErasure(userId: number) {
    const id = BigInt(userId);
    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`;
      const user = await tx.user.findUniqueOrThrow({ where: { id }, select: { email: true, role: true } });
      if (user.role === 'admin') throw new UnprocessableEntityException('Admin accounts cannot be erased.');

      const now = new Date();
      await tx.personal_access_tokens.deleteMany({ where: { tokenable_type: 'App\\Models\\User', tokenable_id: id } });
      await tx.refresh_tokens.deleteMany({ where: { user_id: id } });
      await tx.sessions.deleteMany({ where: { user_id: id } });
      await tx.password_reset_tokens.deleteMany({ where: { email: user.email } });
      await tx.api_clients.updateMany({ where: { user_id: id, deleted_at: null }, data: { is_active: false, deleted_at: now, updated_at: now } });
      await tx.user_consents.updateMany({ where: { user_id: id, withdrawn_at: null }, data: { withdrawn_at: now } });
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
    }, { isolationLevel: 'ReadCommitted' });
    return { message: 'Your account and profile have been erased. Records of sales, bids and deliveries are kept.' };
  }

  /** GDPR Art. 20: the data of the user as one document, with the sections of Laravel. */
  async exportData(userId: number) {
    const id = BigInt(userId);
    const lots = { artworks: { user_id: id, deleted_at: null } };
    const [subject, artworks, offers, bids, donations, impact, watchlist, sales, wins] = await Promise.all([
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
    };
  }
}
