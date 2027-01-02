import { Injectable, Logger } from '@nestjs/common';
import { nextBidCents } from '../auction/next-bid';
import { isErased } from '../auth/erased-user';
import { disputedWorks } from '../dispute/disputed-works';
import { EmailService } from '../email/email.service';
import { claimMail, sendClaimed } from '../email/mail-record';
import { PrismaService } from '../prisma.service';
import { stoppedPayments } from '../settlement/assert-not-refunded';

export interface StoredEvent { id: bigint; event_type: string; aggregate_id: bigint; payload: string }
interface Person { id: bigint; email: string }

const PERSON = { select: { id: true, email: true } } as const;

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
      case 'auction_item.sold':              return this.lotSold(event);
      case 'bid.authorization_expired':      return this.cardExpired(event);
      case 'reserve.not_met':                return this.reserveNotMet(event);
      case 'artwork.shipped':                return this.shipped(event);
      case 'offer.submitted':
      case 'offer.countered':                return this.offerWaits(event, BigInt(payload.offer_id as number));
      case 'payment.confirmed':              return this.salePaid(event, payload);
      case 'offer.accepted':                 return this.offerAccepted(event, BigInt(payload.offer_id as number));
      case 'consignment.changes_requested':  return this.changesRequested(event, String(payload.reason ?? ''));
      case 'dispute.resolved':
      case 'dispute.dismissed':              return this.reportAnswered(event);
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

  /** To the winner, unless the sale is paid, ended or renewed meanwhile. */
  private async cardExpired(event: StoredEvent): Promise<void> {
    const item = await this.item(event.aggregate_id);
    const bid = item?.bids_auction_items_winning_bid_idTobids;
    if (item?.fulfillment_status !== 'awaiting_payment' || bid?.payment_status !== 'authorization_expired') return;
    await this.once(event, bid.user, (to) => this.email.sendConfirmCardAgain(to, { title: item.art_lots.artworks.title, until: item.payment_deadline }));
  }

  private item(id: bigint) {
    return this.prisma.auctionItem.findUnique({ where: { id }, select: {
      status: true, fulfillment_status: true, payment_deadline: true, auction: { select: { currency: true } }, art_lots: { select: { users: PERSON, artworks: { select: { title: true } } } },
      bids_auction_items_winning_bid_idTobids: { select: { amount_cents: true, payment_status: true, user: PERSON } },
      reserves: { select: { status: true, highest_bid_cents: true } }, auction_fulfillments: { select: { carrier: true, tracking_number: true } },
    } });
  }

  /** To the winner and to the seller. */
  private async lotSold(event: StoredEvent): Promise<void> {
    const item = await this.item(event.aggregate_id);
    const bid = item?.bids_auction_items_winning_bid_idTobids;
    if (item?.status !== 'sold' || !bid) return;
    const lot = { title: item.art_lots.artworks.title, cents: bid.amount_cents, currency: item.auction.currency };
    const seller = item.art_lots.users;
    await this.both(
      this.once(event, bid.user, (to) => this.email.sendLotWon(to, lot)),
      seller && this.once(event, seller, (to) => this.email.sendLotSold(to, lot), ':seller'),
    );
  }

  private async reserveNotMet(event: StoredEvent): Promise<void> {
    const item = await this.item(event.aggregate_id);
    if (item?.status !== 'reserve_not_met' || item.reserves?.status !== 'not_reached' || !item.art_lots.users) return; // decided meanwhile
    const lot = { title: item.art_lots.artworks.title, cents: item.reserves.highest_bid_cents, currency: item.auction.currency };
    await this.once(event, item.art_lots.users, (to) => this.email.sendReserveNotMet(to, lot));
  }

  private async shipped(event: StoredEvent): Promise<void> {
    const { offer_id: offer } = JSON.parse(event.payload) as { offer_id?: number };
    if (offer) return this.directShipped(event, BigInt(offer));
    const item = await this.item(event.aggregate_id);
    const [bid, delivery] = [item?.bids_auction_items_winning_bid_idTobids, item?.auction_fulfillments];
    if (!item || !bid || !delivery?.carrier || !delivery.tracking_number) return;
    const shipment = { title: item.art_lots.artworks.title, carrier: delivery.carrier, trackingNumber: delivery.tracking_number };
    await this.once(event, bid.user, (to) => this.email.sendShipped(to, shipment));
  }

  private async directShipped(event: StoredEvent, offerId: bigint): Promise<void> {
    const offer = await this.prisma.sell_now_offers.findUnique({
      where: { id: offerId }, select: { users: PERSON, delivery: { select: { carrier: true, tracking_number: true } }, art_lots: { select: { artworks: { select: { title: true } } } } },
    });
    if (!offer?.delivery?.carrier || !offer.delivery.tracking_number) return;
    const shipment = { title: offer.art_lots.artworks.title, carrier: offer.delivery.carrier, trackingNumber: offer.delivery.tracking_number };
    await this.once(event, offer.users, (to) => this.email.sendShipped(to, shipment, '/offers'));
  }

  /** To the side that answers next, while the offer still waits for it. */
  private async offerWaits(event: StoredEvent, offerId: bigint): Promise<void> {
    const offer = await this.prisma.sell_now_offers.findUnique({
      where: { id: offerId },
      select: { status: true, offered_price_cents: true, counter_price_cents: true, currency: true, users: PERSON, art_lots: { select: { users: PERSON, artworks: { select: { title: true } } } } },
    });
    const title = offer?.art_lots.artworks.title ?? '';
    if (event.event_type === 'offer.submitted' && offer?.status === 'submitted' && offer.art_lots.users)
      await this.once(event, offer.art_lots.users, (to) => this.email.sendOfferReceived(to, { title, cents: offer.offered_price_cents, currency: offer.currency }));
    if (event.event_type === 'offer.countered' && offer?.status === 'countered' && offer.counter_price_cents !== null) {
      const cents = offer.counter_price_cents;
      await this.once(event, offer.users, (to) => this.email.sendOfferCountered(to, { title, cents, currency: offer.currency }));
    }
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

  /** A direct sale was paid: to the buyer and to the seller. */
  private async salePaid(event: StoredEvent, { channel, offer_id }: Record<string, unknown>): Promise<void> {
    if (channel !== 'sell_now' || !offer_id) return;
    const offer = await this.prisma.sell_now_offers.findUnique({
      where: { id: BigInt(offer_id as number) },
      select: { status: true, agreed_price_cents: true, offered_price_cents: true, currency: true, stripe_payment_intent_id: true, users: PERSON, art_lots: { select: { users: PERSON, artworks: { select: { title: true } } } } },
    });
    if (offer?.status !== 'paid') return; // delivered meanwhile
    if ((await stoppedPayments(this.prisma, [offer.stripe_payment_intent_id])).size > 0) return;
    const sale = { title: offer.art_lots.artworks.title, cents: offer.agreed_price_cents ?? offer.offered_price_cents, currency: offer.currency };
    const seller = offer.art_lots.users;
    await this.both(
      this.once(event, offer.users, (to) => this.email.sendSalePaid(to, sale)),
      seller && this.once(event, seller, (to) => this.email.sendSalePaidToSeller(to, sale), ':seller'),
    );
  }

  /** A mailbox that refuses one of them must not keep the other from hearing it. */
  private async both(...mails: (Promise<void> | null)[]): Promise<void> {
    for (const one of await Promise.allSettled(mails)) if (one.status === 'rejected') throw one.reason;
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

  /** To the person who reported the problem. */
  private async reportAnswered(event: StoredEvent): Promise<void> {
    const dispute = await this.prisma.disputes.findUnique({ where: { id: event.aggregate_id } });
    if (!dispute?.resolution) return;
    const [person, work] = await Promise.all([this.prisma.user.findUnique({ where: { id: dispute.opened_by }, ...PERSON }), disputedWorks(this.prisma, [dispute], dispute.opened_by)]);
    if (!person) return;
    const answer = { title: work(dispute)?.title ?? null, text: dispute.resolution };
    await this.once(event, person, (to) => this.email.sendReportAnswered(to, answer));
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
   * Sends the e-mail of an event at most once to each person (`part` tells them apart), also when the event is handled again. A process that
   * stops while it is sending leaves 'queued'; the next attempt then sends it again.
   */
  private async once(event: StoredEvent, person: Person, send: (to: string) => Promise<void>, part = ''): Promise<void> {
    if (isErased(person.email)) return;
    if (!this.email.enabled) return this.logger.warn(`E-mail is not configured: nothing sent for domain_event ${event.id} (${event.event_type})`);

    const key = `domain_event:${event.id}${part}`;
    const claim = await claimMail(this.prisma, key, person.id, event.event_type);
    if (claim === 'busy') throw new Error('Another process is sending this e-mail.');
    if (claim === 'mine') await sendClaimed(this.prisma, [key], () => send(person.email));
  }
}
