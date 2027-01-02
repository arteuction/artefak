import { Injectable, Logger } from '@nestjs/common';
import { nextBidCents } from '../auction/next-bid';
import { isErased } from '../auth/erased-user';
import { EmailService } from '../email/email.service';
import { PrismaService } from '../prisma.service';

export interface StoredEvent { id: bigint; event_type: string; aggregate_id: bigint; payload: string }
interface Person { id: bigint; email: string }

const PERSON = { select: { id: true, email: true } } as const;
/** Shorter than the lease of an event, longer than sending can take. */
const STALE_MS = 3 * 60_000;

/** The e-mails that belong to domain events. */
@Injectable()
export class EventMailsService {
  private readonly logger = new Logger(EventMailsService.name);

  constructor(private readonly prisma: PrismaService, private readonly email: EmailService) {}

  /** Does nothing for an event without an e-mail. Throws when the event has to be tried again. */
  async handle(event: StoredEvent): Promise<void> {
    const payload = JSON.parse(event.payload) as Record<string, unknown>;
    switch (event.event_type) {
      case 'bid.placed':                     return this.outbid(event, BigInt(payload.bid_id as number));
      case 'offer.accepted':                 return this.offerAccepted(event, BigInt(payload.offer_id as number));
      case 'consignment.changes_requested':  return this.changesRequested(event, String(payload.reason ?? ''));
      case 'artist_application.approved':
      case 'artist_application.rejected':    return this.applicationReviewed(event);
    }
  }

  /**
   * To the bidder who has just lost the lead. Laravel writes to everybody who was ever outbid on the
   * lot, again after each new bid.
   */
  private async outbid(event: StoredEvent, bidId: bigint): Promise<void> {
    const bid = await this.prisma.bid.findUnique({
      where: { id: bidId },
      select: {
        user_id: true,
        auction_item: {
          select: {
            id: true, status: true, bid_increment_cents: true,
            auction: { select: { id: true, status: true, ends_at: true, currency: true, auction_rulesets: { select: { default_bid_increment_cents: true } } } },
            art_lots: { select: { starting_bid_cents: true, artworks: { select: { title: true } } } },
          },
        },
      },
    });
    if (!bid) return;
    const item = bid.auction_item;
    // The message invites to bid again.
    if (item.status !== 'open' || item.auction.status !== 'live' || item.auction.ends_at <= new Date()) return;

    const counted = { auction_item_id: item.id, status: { in: ['accepted', 'outbid'] as ('accepted' | 'outbid')[] } };
    const [previous, best] = await Promise.all([
      this.prisma.bid.findFirst({ where: { ...counted, id: { lt: bidId } }, orderBy: { id: 'desc' }, select: { user: PERSON } }),
      this.prisma.bid.findFirst({ where: { ...counted, status: 'accepted' }, orderBy: { amount_cents: 'desc' }, select: { amount_cents: true } }),
    ]);
    if (!previous || !best || previous.user.id === bid.user_id) return;
    // Has bid again since. Losing the lead after that is another event.
    if (await this.prisma.bid.count({ where: { ...counted, user_id: previous.user.id, id: { gt: bidId } } })) return;

    const next = nextBidCents(best.amount_cents, {
      startingBidCents: item.art_lots.starting_bid_cents, itemIncrementCents: item.bid_increment_cents,
      rulesetIncrementCents: item.auction.auction_rulesets?.default_bid_increment_cents ?? null,
    });
    await this.once(event, previous.user, (to) => this.email.sendOutbidNotification(to, {
      title: item.art_lots.artworks.title, auctionId: item.auction.id, bestCents: best.amount_cents, nextCents: next, currency: item.auction.currency,
    }));
  }

  private async offerAccepted(event: StoredEvent, offerId: bigint): Promise<void> {
    const offer = await this.prisma.sell_now_offers.findUnique({
      where: { id: offerId },
      select: { agreed_price_cents: true, currency: true, users: PERSON, art_lots: { select: { artworks: { select: { title: true } } } } },
    });
    if (!offer?.agreed_price_cents) return;
    const cents = offer.agreed_price_cents;
    await this.once(event, offer.users, (to) =>
      this.email.sendOfferAccepted(to, { title: offer.art_lots.artworks.title, cents, currency: offer.currency }));
  }

  private async changesRequested(event: StoredEvent, reason: string): Promise<void> {
    const consignment = await this.prisma.consignments.findUnique({
      where: { id: event.aggregate_id },
      select: { users_consignments_owner_idTousers: PERSON, artworks: { select: { title: true } }, galleries: { select: { name: true } } },
    });
    if (!consignment) return;
    await this.once(event, consignment.users_consignments_owner_idTousers, (to) =>
      this.email.sendConsignmentChanges(to, { title: consignment.artworks.title, gallery: consignment.galleries?.name ?? null, reason }));
  }

  private async applicationReviewed(event: StoredEvent): Promise<void> {
    const application = await this.prisma.artist_applications.findUnique({
      where: { id: event.aggregate_id }, select: { review_note: true, artist_profiles: { select: { users_artist_profiles_user_idTousers: { select: { ...PERSON.select, role: true } } } } },
    });
    if (!application) return;
    const person = application.artist_profiles.users_artist_profiles_user_idTousers;
    const approved = event.event_type === 'artist_application.approved';
    await this.once(event, person, (to) => this.email.sendApplicationReviewed(to, { approved, note: application.review_note, sells: ['artist', 'admin', 'operator'].includes(person.role) }));
  }

  /**
   * Sends the e-mail of an event at most once, also when the event is handled again. A process that
   * stops while it is sending leaves 'queued'; the next attempt then sends it again.
   */
  private async once(event: StoredEvent, person: Person, send: (to: string) => Promise<void>): Promise<void> {
    if (isErased(person.email)) return;
    if (!this.email.enabled) return this.logger.warn(`E-mail is not configured: nothing sent for domain_event ${event.id} (${event.event_type})`);

    const key = `domain_event:${event.id}`;
    const now = new Date();
    const { count } = await this.prisma.notification_records.createMany({
      data: { idempotency_key: key, user_id: person.id, type: event.event_type, created_at: now, updated_at: now }, skipDuplicates: true,
    });
    if (count === 0) {
      const again = await this.prisma.notification_records.updateMany({
        where: { idempotency_key: key, OR: [{ status: 'failed' }, { status: 'queued', updated_at: { lt: new Date(now.getTime() - STALE_MS) } }] },
        data: { status: 'queued', error: null, updated_at: now },
      });
      if (again.count === 0) {
        const record = await this.prisma.notification_records.findUnique({ where: { idempotency_key: key }, select: { status: true } });
        if (record?.status === 'sent') return;
        throw new Error('Another process is sending this e-mail.');
      }
    }

    const record = (status: 'sent' | 'failed', error: string | null) =>
      this.prisma.notification_records.updateMany({ where: { idempotency_key: key }, data: { status, error, updated_at: new Date() } });
    try {
      await send(person.email);
    } catch (err) {
      // The text of a mail server often repeats the address, and this one goes to the log.
      const { code, responseCode } = err as { code?: string; responseCode?: number };
      const reason = `The e-mail was not sent (${[code, responseCode].filter(Boolean).join(' ') || 'unknown error'}).`;
      await record('failed', reason);
      throw new Error(reason);
    }
    await record('sent', null);
  }
}
