import { moneyText } from '../common/money-text';
import { Injectable, Logger, Optional } from '@nestjs/common';
import { PrismaService } from '../prisma.service';
import type { Prisma } from '@prisma/client';
import { appendDomainEvent } from '../settlement/append-domain-event';
import { BidGateway } from '../realtime/bid.gateway';
import { nextBidCents } from './next-bid';

export class BidRejected extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BidRejected';
  }
}

type Db = Prisma.TransactionClient | PrismaService;

/**
 * Port of Laravel PlaceBid without Stripe, which BidPaymentService handles.
 *
 * SELECT ... FOR UPDATE on the auction item lets one bid at a time through. A bid that
 * waited reads the new highest bid and must beat it.
 */
@Injectable()
export class BidConcurrencyService {
  private readonly logger = new Logger(BidConcurrencyService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly gateway?: BidGateway,
  ) {}

  /** Throws BidRejected when the bid would be refused now. Takes no lock. */
  async assertAcceptable(auctionItemId: number, amountCents: bigint): Promise<void> {
    await this.check(this.prisma, auctionItemId, amountCents, false);
  }

  async placeBid(params: {
    auctionItemId: number;
    bidderId: number;
    amountCents: bigint;
    ipAddress?: string;
    authorization?: { paymentIntentId: string; expiresAt: Date };
  }): Promise<{ bidId: bigint; amountCents: bigint; status: string }> {
    const { auctionItemId, bidderId, amountCents, ipAddress, authorization } = params;

    try {
     const { announce, ...placed } = await this.prisma.$transaction(
      async (tx) => {
        const { item, currentBest } = await this.check(tx, auctionItemId, amountCents, true);

        // ── Outbid the previous leader ───────────────────────────
        // Only call updateMany when there IS a current leader — avoids acquiring a
        // next-key/supremum lock on an empty bids range, which would deadlock
        // concurrent transactions on different auction items.
        let previous: { user_id: bigint; amount_cents: bigint } | null = null;
        if (currentBest !== null) {
          previous = await tx.bid.findFirst({
            where:   { auction_item_id: auctionItemId, status: 'accepted' },
            orderBy: { amount_cents: 'desc' },
            select:  { user_id: true, amount_cents: true },
          });
          await tx.bid.updateMany({
            where: { auction_item_id: auctionItemId, status: 'accepted' },
            data: { status: 'outbid' },
          });
        }

        // ── Insert the new accepted bid ──────────────────────────────
        const now = new Date();
        const bid = await tx.bid.create({
          data: {
            auction_item_id: auctionItemId,
            user_id: bidderId,
            amount_cents: amountCents,
            status: 'accepted',
            ip_address: ipAddress ?? null,
            created_at: now,
            updated_at: now,
            ...(authorization && {
              stripe_payment_intent_id: authorization.paymentIntentId,
              authorization_expires_at: authorization.expiresAt,
              payment_status: 'authorized' as const,
            }),
          },
        });
        await appendDomainEvent(tx, {
          aggregateType: 'AuctionItem', aggregateId: BigInt(auctionItemId), eventType: 'bid.placed',
          payload: {
            bid_id: Number(bid.id), bidder_id: bidderId, amount_cents: Number(amountCents),
            bid_type: bid.bid_type ?? 'live', auction_id: Number(item.auction_id),
          },
          idempotencyKey: `bid.placed:${bid.id}`,
        });

        this.logger.log(
          `Bid accepted: id=${bid.id} item=${auctionItemId} bidder=${bidderId} amount=${amountCents}`,
        );

        return {
          bidId: bid.id,
          amountCents: bid.amount_cents,
          status: bid.status,
          announce: { previous, currency: item.currency },
        };
      },
      {
        // A bid that waited for the lock must read what the previous one committed.
        isolationLevel: 'ReadCommitted',
        timeout: 10_000,
      },
    );

      // Only after the commit: a rolled back bid must never be broadcast.
      this.gateway?.emitBidPlaced({
        lotId: auctionItemId,
        bidId: Number(placed.bidId),
        amount_cents: Number(amountCents),
        currency: announce.currency,
        bidder_id: bidderId,
        placed_at: new Date().toISOString(),
      });
      if (announce.previous && Number(announce.previous.user_id) !== bidderId) {
        this.gateway?.emitBidOutbid({
          user_id: Number(announce.previous.user_id),
          lotId: auctionItemId,
          previous_bid_cents: Number(announce.previous.amount_cents),
          leading_bid_cents: Number(amountCents),
          currency: announce.currency,
        });
      }
      return placed;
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

  /** The rules of a bid. With `lock` the auction item stays locked until the transaction ends. */
  private async check(db: Db, auctionItemId: number, amountCents: bigint, lock: boolean) {
    // The database compares the time, so a different clock on this server does not matter.
    const rows = await db.$queryRawUnsafe<Array<{
      status: string; auction_status: string; auction_id: bigint; auction_ended: number; currency: string;
      bid_increment_cents: bigint | null; ruleset_increment: bigint | null; starting_bid_cents: bigint | null;
    }>>(
      `SELECT ai.status, ai.bid_increment_cents, a.id AS auction_id, a.status AS auction_status, a.currency,
              (UTC_TIMESTAMP() >= a.ends_at) AS auction_ended, al.starting_bid_cents,
              ar.default_bid_increment_cents AS ruleset_increment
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

    const [{ max_amount: currentBest }] = await db.$queryRaw<[{ max_amount: bigint | null }]>`
      SELECT MAX(amount_cents) AS max_amount FROM bids WHERE auction_item_id = ${auctionItemId} AND status = 'accepted'`;
    const minimum = nextBidCents(currentBest, {
      startingBidCents: item.starting_bid_cents, itemIncrementCents: item.bid_increment_cents, rulesetIncrementCents: item.ruleset_increment,
    });
    if (amountCents < minimum) throw new BidRejected(`The bid is below the minimum of ${moneyText(minimum, item.currency)}`);

    return { item, currentBest };
  }
}
