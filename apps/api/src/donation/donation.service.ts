import { randomUUID } from 'node:crypto';
import { Injectable, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import type { donation_recipients_eligibility_basis, Prisma } from '@prisma/client';
import { optionalWhole, whole } from '../common/input';
import { filterOf, idOf, paged } from '../common/paged';
import { PrismaService } from '../prisma.service';
import { appendDomainEvent } from '../settlement/append-domain-event';

type Json = Record<string, unknown>;

/** The most that a donor may deduct, as a part of their taxable profit (art. 31 ZKPO). In basis points: 1000 is 10%. */
const DEDUCTION_BPS: Record<donation_recipients_eligibility_basis, number> = {
  ZKPO_ART31_1: 1000, ZKPO_ART31_3_PATRONAGE: 1500, ZKPO_ART31_2_NHI_CHILD_TREATMENT: 5000, ZKPO_ART31_2_ASSISTED_REPRODUCTION: 5000,
};
const STATUSES = ['pending', 'confirmed', 'reversed'] as const;
const SOURCES = ['art_lot_id', 'auction_item_id', 'sell_now_offer_id'] as const;
const FIELDS = {
  id: true, donor_id: true, donation_recipient_id: true, impact_project_id: true, donated_cents: true, currency: true, type: true, status: true,
  eligibility_basis: true, deduction_bps: true, created_at: true,
} satisfies Prisma.donationsSelect;
const EVENT = 'donation.recorded';

/** Donations are a ledger of their own. Nothing here reads or writes ledger_entries or impact_events. */
@Injectable()
export class DonationService {
  constructor(private readonly prisma: PrismaService) {}

  /** The donations of the caller, or of everybody for an administrator. */
  async listDonations(userId: number, role: string, query: Json = {}) {
    return paged(this.prisma.donations, {
      where: { ...(role !== 'admin' && { donor_id: BigInt(userId) }), ...filterOf(query, 'status', STATUSES), ...idOf(query, 'donation_recipient_id') },
      select: { ...FIELDS, donation_recipients: { select: { id: true, name: true } } }, orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
    }, query).then(({ data, meta }) => ({ data: data.map(({ donation_recipients: recipient, ...donation }) => ({ ...donation, recipient })), meta }));
  }

  /**
   * Records what somebody wants to give. The tax data comes from the recipient and the law, never from the donor,
   * and stays with the donation when either changes later.
   */
  async createDonation(userId: number, dto: Json) {
    const recipientId = BigInt(whole(dto?.donation_recipient_id, 'donation_recipient_id', 1));
    const cents = whole(dto.donated_cents, 'donated_cents', 100);
    const projectId = optionalWhole(dto.impact_project_id, 'impact_project_id', 1);
    const given = (dto.source ?? {}) as Json;
    const source = SOURCES.flatMap((field) => { const id = optionalWhole(given[field], `source.${field}`, 1); return id === null ? [] : [[field, BigInt(id)] as const]; });
    if (source.length > 1) throw new UnprocessableEntityException(`source must be at most one of: ${SOURCES.join(', ')}.`);
    const key = `donation_${randomUUID()}`;
    try {
      return await this.prisma.$transaction(async (tx) => {
        const recipient = await tx.donation_recipients.findUnique({ where: { id: recipientId }, select: { status: true, eligibility_basis: true } });
        if (!recipient) throw new UnprocessableEntityException('donation_recipient_id: this recipient does not exist.');
        if (recipient.status !== 'active') throw new UnprocessableEntityException(`Recipient is not active (status: ${recipient.status}).`);
        const now = new Date();
        const donation = await tx.donations.create({
          data: {
            donor_id: BigInt(userId), donation_recipient_id: recipientId, impact_project_id: projectId === null ? null : BigInt(projectId), ...Object.fromEntries(source),
            donated_cents: BigInt(cents), max_deductible_cents: BigInt(cents), currency: 'EUR',
            eligibility_basis: recipient.eligibility_basis, deduction_bps: DEDUCTION_BPS[recipient.eligibility_basis],
            type: 'donation', status: 'pending', idempotency_key: key, created_at: now, updated_at: now,
          },
          select: FIELDS,
        });
        await appendDomainEvent(tx, {
          aggregateType: 'Donation', aggregateId: donation.id, eventType: EVENT, idempotencyKey: `${EVENT}:${key}`,
          payload: {
            recipient_id: Number(recipientId), donor_id: userId, donated_cents: cents, eligibility_basis: recipient.eligibility_basis, max_deductible_cents: cents, currency: 'EUR',
          },
        });
        return donation;
      });
    } catch (error: any) {
      if (error?.code === 'P2003') throw new UnprocessableEntityException('The impact project or the source does not exist.');
      throw error;
    }
  }

  async getDonation(donationId: number, userId: number, role: string) {
    const donation = await this.prisma.donations.findUnique({ where: { id: BigInt(donationId) } });
    if (!donation || (role !== 'admin' && donation.donor_id !== BigInt(userId))) throw new NotFoundException(`Donation ${donationId} not found`);
    return donation;
  }

  /** Confirmed donations of one year, with the donor's stored fiscal-year summary. Same shape as Laravel. Without a year, the current one. */
  async taxReceipt(userId: number, asked?: string) {
    const year = asked === undefined || Number(asked) === 0 ? new Date().getUTCFullYear() : whole(/^\d{4}$/.test(asked) ? Number(asked) : null, 'year', 1901, 2155);
    const donorId = BigInt(userId);
    const [summary, donations] = await Promise.all([
      this.prisma.donor_fiscal_years.findFirst({ where: { donor_id: donorId, fiscal_year: year } }),
      this.prisma.donations.findMany({
        where: {
          donor_id: donorId, status: 'confirmed',
          created_at: { gte: new Date(Date.UTC(year, 0, 1)), lt: new Date(Date.UTC(year + 1, 0, 1)) },
        },
        select: {
          id: true, donation_recipient_id: true, donated_cents: true, currency: true, impact_project_id: true, created_at: true,
          donation_recipients: { select: { id: true, name: true, eik: true } },
        },
        orderBy: [{ created_at: 'asc' }, { id: 'asc' }],
      }),
    ]);
    return {
      fiscal_year: year,
      summary,
      donations: donations.map(({ donation_recipients: recipient, ...donation }) => ({ ...donation, recipient })),
    };
  }
}
