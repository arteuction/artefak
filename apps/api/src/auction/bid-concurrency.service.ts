import { moneyText } from '../common/money-text';
import { Injectable, Logger, Optional } from '@nestjs/common';
import { PrismaService } from '../prisma.service';
import type { Prisma } from '@prisma/client';
import { appendDomainEvent } from '../settlement/append-domain-event';
import { BidGateway } from '../realtime/bid.gateway';
import { sellsLot } from '../art-lot/lot-rules';
import { automaticBidding, nextBidCents } from './next-bid';

export class BidRejected extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BidRejected';
  }
}

type Db = Prisma.TransactionClient | PrismaService;

export interface BidRequest {
  auctionItemId: number;
  bidderId: number;
  amountCents: bigint;
  /** The amount is a maximum: bid for the user, only as much as it takes to lead. */
  automatic?: boolean;
  ipAddress?: string;
  authorization?: { paymentIntentId: string; expiresAt: Date };
}

/** The highest bid. `ceiling_cents` is set while its bidder has a maximum. */
interface Leader {
  id: bigint; user_id: bigint; amount_cents: bigint; max_bid_id: bigint | null; ceiling_cents: bigint | null;
  stripe_payment_intent_id: string | null; authorization_expires_at: Date | null; payment_status: 'authorized' | 'authorization_expired' | null;
}

interface Placed { bidId: bigint; amountCents: bigint; status: string; replacedPayment?: string }

/**
 * Port of Laravel PlaceBid without Stripe, which BidPaymentService handles.
 *
 * SELECT ... FOR UPDATE on the auction item lets one bid at a time through. A bid that
 * waited reads the new highest bid and must beat it.
 *
 * Automatic bids: only the leader can have an active maximum, and the leading bid points to it. The
 * card has reserved the whole maximum once. That payment moves from bid to bid with the lead, so a
 * payment always belongs to one bid, and to the leading one while its bidder leads.
 */
@Injectable()
export class BidConcurrencyService {
  private readonly logger = new Logger(BidConcurrencyService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly gateway?: BidGateway,
  ) {}

  /** Throws BidRejected when the bid would be refused now. Takes no lock. */
  async assertAcceptable(bid: Pick<BidRequest, 'auctionItemId' | 'bidderId' | 'amountCents' | 'automatic'>): Promise<void> {
    await this.check(this.prisma, bid, false);
  }

  /**
   * The status is `outbid` when somebody else has a maximum that is at least as high.
   * `replacedPayment` belongs to no bid any more, and the caller releases it.
   */
  async placeBid(request: BidRequest): Promise<Placed> {
    try {
      // ReadCommitted: a bid that waited for the lock must read what the previous one committed.
      const { result, bids, outbid, currency } = await this.prisma.$transaction((tx) => this.place(tx, request), {
        isolationLevel: 'ReadCommitted', timeout: 10_000,
      });

      // Only after the commit: a rolled back bid must never be broadcast.
      const lotId = request.auctionItemId;
      for (const bid of bids) {
        this.logger.log(`Bid ${bid.status}: id=${bid.id} item=${lotId} bidder=${bid.user_id} amount=${bid.amount_cents}`);
        this.gateway?.emitBidPlaced({
          lotId, bidId: Number(bid.id), amount_cents: Number(bid.amount_cents), currency,
          bidder_id: Number(bid.user_id), placed_at: new Date().toISOString(),
        });
      }
      if (outbid) this.gateway?.emitBidOutbid({
        user_id: Number(outbid.userId), lotId, previous_bid_cents: Number(outbid.amountCents),
        leading_bid_cents: Number(bids[bids.length - 1].amount_cents), currency,
      });
      return result;
    } catch (err: unknown) {
      // Re-throw BidRejected (our domain error) unchanged.
      // Convert Prisma deadlock / write-conflict errors into BidRejected so callers
      // receive a typed business error rather than a raw DB error.
      if (err instanceof BidRejected) throw err;
      const msg = err instanceof Error ? err.message : String(err);
      if (
        msg.includes('deadlock') ||
        msg.includes('write conflict') ||
        msg.includes('Transaction failed due to')
      ) {
        throw new BidRejected(`Bid serialization conflict — please retry (${msg})`);
      }
      throw err;
    }
  }

  private async place(tx: Prisma.TransactionClient, request: BidRequest) {
    const { auctionItemId, bidderId, amountCents: limit, automatic = false, ipAddress, authorization } = request;
    const { item, leader, next } = await this.check(tx, request, true);
    const now = new Date();
    const bids: { id: bigint; user_id: bigint; amount_cents: bigint; status: string }[] = [];

    /** An automatic bid of at least `needed`. It goes to the reserve price at once when the maximum allows that. */
    const upTo = (maximum: bigint, needed: bigint) => {
      const reserve = item.reserve_enabled ? item.reserve_price_cents : null;
      if (reserve !== null && needed < reserve && reserve <= maximum) return reserve;
      return needed < maximum ? needed : maximum;
    };
    const add = async (bid: {
      userId: bigint; amount: bigint; status: 'accepted' | 'outbid'; maxBidId?: bigint | null;
      payment: Pick<Leader, 'stripe_payment_intent_id' | 'authorization_expires_at' | 'payment_status'> | null; ip?: string | null;
    }) => {
      const type = bid.maxBidId ? 'proxy' : 'live';
      const row = await tx.bid.create({
        data: {
          auction_item_id: auctionItemId, user_id: bid.userId, amount_cents: bid.amount, status: bid.status, ip_address: bid.ip ?? null,
          created_at: now, updated_at: now, bid_type: type, max_bid_id: bid.maxBidId ?? null, ...bid.payment,
        },
      });
      await appendDomainEvent(tx, {
        aggregateType: 'AuctionItem', aggregateId: BigInt(auctionItemId), eventType: 'bid.placed',
        payload: { bid_id: Number(row.id), bidder_id: Number(bid.userId), amount_cents: Number(bid.amount), bid_type: type, auction_id: Number(item.auction_id) },
        idempotencyKey: `bid.placed:${row.id}`,
      });
      bids.push({ id: row.id, user_id: bid.userId, amount_cents: bid.amount, status: bid.status });
      return row.id;
    };

    const me = BigInt(bidderId);
    const myPayment = authorization ? {
      stripe_payment_intent_id: authorization.paymentIntentId, authorization_expires_at: authorization.expiresAt, payment_status: 'authorized' as const,
    } : null;
    const addMine = async (amount: bigint, status: 'accepted' | 'outbid') => ({
      bidId: await add({
        userId: me, amount, status, payment: myPayment, ip: ipAddress,
        maxBidId: automatic ? await this.storeMaximum(tx, item, request, status === 'accepted' ? 'active' : 'exhausted') : null,
      }),
      amountCents: amount, status,
    });

    // The leader gives a (higher) maximum. The price changes only if that reaches the reserve.
    if (leader && automatic && leader.user_id === me) {
      const amount = upTo(limit, leader.amount_cents);
      const replacedPayment = await this.takePayment(tx, leader);
      if (amount > leader.amount_cents) {
        await this.endLead(tx, auctionItemId);
        return { result: { ...await addMine(amount, 'accepted'), replacedPayment }, bids, outbid: null, currency: item.currency };
      }
      const maxBidId = await this.storeMaximum(tx, item, request, 'active');
      await tx.bid.update({ where: { id: leader.id }, data: { ...myPayment, max_bid_id: maxBidId, updated_at: now } });
      return { result: { bidId: leader.id, amountCents: amount, status: 'accepted', replacedPayment }, bids, outbid: null, currency: item.currency };
    }

    // An UPDATE on an empty range of bids could lock its neighbours, so only when somebody leads.
    if (leader) await this.endLead(tx, auctionItemId);

    const theirs = leader?.ceiling_cents ?? null;
    const defend = async (amount: bigint, status: 'accepted' | 'outbid') => {
      const { stripe_payment_intent_id, authorization_expires_at, payment_status } = leader!;
      await this.takePayment(tx, leader!);
      await add({
        userId: leader!.user_id, amount, status, maxBidId: leader!.max_bid_id,
        payment: { stripe_payment_intent_id, authorization_expires_at, payment_status },
      });
    };

    if (theirs !== null && (limit < theirs || (limit === theirs && item.tie_policy !== 'last_wins'))) {
      const result: Placed = await addMine(limit, 'outbid');
      await defend(upTo(theirs, next(limit)), 'accepted');
      return { result, bids, outbid: { userId: me, amountCents: limit }, currency: item.currency };
    }

    if (leader && theirs !== null) {
      // Their maximum explains the price of an automatic bid, so it is shown as their last bid.
      if (automatic && theirs > leader.amount_cents) await defend(theirs, 'outbid');
      await tx.max_bids.update({ where: { id: leader.max_bid_id! }, data: { status: 'exhausted', updated_at: now } });
    }
    const result: Placed = await addMine(automatic ? upTo(limit, next(theirs ?? leader?.amount_cents ?? null)) : limit, 'accepted');
    const outbid = leader && leader.user_id !== me ? { userId: leader.user_id, amountCents: automatic && theirs !== null ? theirs : leader.amount_cents } : null;
    return { result, bids, outbid, currency: item.currency };
  }

  private endLead(tx: Prisma.TransactionClient, auctionItemId: number) {
    return tx.bid.updateMany({ where: { auction_item_id: auctionItemId, status: 'accepted' }, data: { status: 'outbid' } });
  }

  /** Takes the payment off a bid, because another bid or another payment replaces it. */
  private async takePayment(tx: Prisma.TransactionClient, bid: Leader): Promise<string | undefined> {
    if (!bid.stripe_payment_intent_id) return undefined;
    await tx.bid.update({ where: { id: bid.id }, data: { stripe_payment_intent_id: null, authorization_expires_at: null, payment_status: null } });
    return bid.stripe_payment_intent_id;
  }

  /** One row for each user and lot: the table allows each status only once. */
  private async storeMaximum(tx: Prisma.TransactionClient, item: { currency: string }, bid: BidRequest, status: 'active' | 'exhausted'): Promise<bigint> {
    const owner = { auction_item_id: BigInt(bid.auctionItemId), user_id: BigInt(bid.bidderId) };
    const data = { ceiling_cents: bid.amountCents, status, updated_at: new Date() };
    const old = await tx.max_bids.findFirst({ where: { ...owner, status: { in: ['active', 'exhausted'] } }, select: { id: true } });
    const row = old
      ? await tx.max_bids.update({ where: { id: old.id }, data, select: { id: true } })
      : await tx.max_bids.create({ data: { ...owner, ...data, currency: item.currency, created_at: data.updated_at }, select: { id: true } });
    return row.id;
  }

  /** The rules of a bid. With `lock` the auction item stays locked until the transaction ends. */
  private async check(db: Db, bid: Pick<BidRequest, 'auctionItemId' | 'bidderId' | 'amountCents' | 'automatic'>, lock: boolean) {
    const { auctionItemId, amountCents, automatic = false } = bid;
    // The database compares the time, so a different clock on this server does not matter.
    const rows = await db.$queryRawUnsafe<Array<{
      status: string; auction_status: string; auction_id: bigint; auction_ended: number; currency: string;
      bid_increment_cents: bigint | null; ruleset_increment: bigint | null; starting_bid_cents: bigint | null; consignor_id: bigint | null; consignment_id: bigint | null;
      reserve_price_cents: bigint | null; reserve_enabled: unknown; proxy_bid_enabled: unknown; max_bid_policy: string | null; tie_policy: string | null;
    }>>(
      `SELECT ai.status, ai.bid_increment_cents, a.id AS auction_id, a.status AS auction_status, a.currency,
              (UTC_TIMESTAMP() >= a.ends_at) AS auction_ended, al.starting_bid_cents, al.reserve_price_cents, al.consignor_id, al.consignment_id,
              ar.default_bid_increment_cents AS ruleset_increment, ar.reserve_enabled, ar.proxy_bid_enabled, ar.max_bid_policy, ar.tie_policy
       FROM auction_items ai
       JOIN auctions a ON a.id = ai.auction_id
       LEFT JOIN art_lots al ON al.id = ai.art_lot_id
       LEFT JOIN auction_rulesets ar ON ar.id = a.ruleset_id
       WHERE ai.id = ? ${lock ? 'FOR UPDATE' : ''}`,
      auctionItemId,
    );
    if (rows.length === 0) throw new BidRejected(`Auction item ${auctionItemId} not found`);
    const item = rows[0];

    if (item.auction_status !== 'live') throw new BidRejected('The auction is not live');
    if (item.status !== 'open') throw new BidRejected(`Lot ${auctionItemId} is not open for bidding (status: ${item.status})`);
    if (item.auction_ended) throw new BidRejected(`Lot ${auctionItemId} auction has ended`);
    if (await sellsLot(db, item, bid.bidderId)) throw new BidRejected('You cannot bid on your own lot.');
    const mode = automaticBidding(item);
    if (automatic && mode === 'disabled') throw new BidRejected('This auction has no automatic bids. Please bid the amount itself.');
    if (!automatic && mode === 'required') throw new BidRejected('In this auction you give a maximum, and we bid for you.');

    const [leader] = await db.$queryRaw<[Leader?]>`
      SELECT b.id, b.user_id, b.amount_cents, b.stripe_payment_intent_id, b.authorization_expires_at, b.payment_status,
             m.id AS max_bid_id, m.ceiling_cents
      FROM bids b LEFT JOIN max_bids m ON m.id = b.max_bid_id AND m.status = 'active'
      WHERE b.auction_item_id = ${auctionItemId} AND b.status = 'accepted'
      ORDER BY b.amount_cents DESC, b.id LIMIT 1`;
    const next = (best: bigint | null) => nextBidCents(best, {
      startingBidCents: item.starting_bid_cents, itemIncrementCents: item.bid_increment_cents, rulesetIncrementCents: item.ruleset_increment,
    });

    if (leader && leader.user_id === BigInt(bid.bidderId) && (automatic || leader.ceiling_cents !== null)) {
      const own = leader.ceiling_cents ?? leader.amount_cents;
      if (!automatic) throw new BidRejected(`You lead, and we bid for you up to ${moneyText(own, item.currency)}. To bid more, raise your maximum.`);
      if (amountCents <= own) throw new BidRejected(`You lead already. A new maximum must be above ${moneyText(own, item.currency)}`);
    } else {
      const minimum = next(leader?.amount_cents ?? null);
      if (amountCents < minimum) throw new BidRejected(`The bid is below the minimum of ${moneyText(minimum, item.currency)}`);
    }
    return { item, leader, next };
  }
}
