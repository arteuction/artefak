import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma.service';

export interface ConnectedPayout {
  payoutId:       string;
  accountId:      string;
  stripeEventId:  string;
  amountCents:    number;
  currency:       string;
  status:         'paid' | 'failed' | 'canceled';
  failureCode:    string | null;
  failureMessage: string | null;
  /** Unix seconds, as Stripe sends it */
  arrivalDate:    number | null;
}

/**
 * Port of Laravel HandleConnectedAccountPayout: records payouts from a connected account
 * to its bank. Audit only: it never touches settlement lines or any ledger.
 *
 * Differs from Laravel in one case: Stripe can report a payout as paid and later as failed.
 * Laravel keeps the first status; here 'failed' replaces 'paid', and is never replaced by it.
 */
@Injectable()
export class ConnectedPayoutService {
  private readonly logger = new Logger(ConnectedPayoutService.name);

  constructor(private readonly prisma: PrismaService) {}

  async record(p: ConnectedPayout): Promise<void> {
    const now = new Date();
    const failure = { failure_code: p.failureCode, failure_message: p.failureMessage };
    try {
      await this.prisma.connected_account_payouts.create({
        data: {
          stripe_payout_id:  p.payoutId,
          stripe_account_id: p.accountId,
          stripe_event_id:   p.stripeEventId,
          amount_cents:      BigInt(p.amountCents),
          currency:          p.currency,
          status:            p.status,
          ...failure,
          arrival_date:      p.arrivalDate !== null ? new Date(p.arrivalDate * 1000) : null,
          created_at:        now,
          updated_at:        now,
        },
      });
      return;
    } catch (err: any) {
      if (err?.code !== 'P2002') throw err; // already recorded
    }

    if (p.status !== 'failed') return;
    const { count } = await this.prisma.connected_account_payouts.updateMany({
      where: { stripe_payout_id: p.payoutId, stripe_account_id: p.accountId, status: 'paid' },
      data:  { status: 'failed', stripe_event_id: p.stripeEventId, ...failure, updated_at: now },
    });
    if (count > 0) this.logger.warn(`Payout ${p.payoutId} failed after it was reported paid`);
  }
}
