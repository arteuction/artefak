import { Injectable, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { optionalText, optionalWhole, oneOf, text, whole } from '../common/input';
import { PrismaService } from '../prisma.service';
import { appendDomainEvent } from '../settlement/append-domain-event';

const MONETARY = ['sale_amount_eur', 'donation_amount_eur'];
const METRICS = [...MONETARY, 'audience_reach', 'artworks_exhibited', 'artworks_sold', 'books_sold', 'donors_count'];
const SOURCES = ['art_lot_id', 'donation_id', 'auction_item_id', 'sell_now_offer_id'] as const;

const EVENT = 'impact.recorded';

@Injectable()
export class ImpactEventService {
  constructor(private readonly prisma: PrismaService) {}

  async listEvents(page = 1, perPage = 20) {
    const skip = (page - 1) * perPage;
    const [data, total] = await this.prisma.$transaction([
      this.prisma.impact_events.findMany({
        select: {
          id: true, sdg_number: true, metric: true, magnitude: true,
          currency: true, type: true, created_at: true,
        },
        orderBy: [{ created_at: 'desc' }],
        skip,
        take: perPage,
      }),
      this.prisma.impact_events.count(),
    ]);
    return {
      data,
      meta: {
        current_page: page,
        last_page: Math.max(1, Math.ceil(Number(total) / perPage)),
        per_page: perPage,
        total: Number(total),
      },
    };
  }

  /** For everybody, so without the note, the key and the sale or donation behind it. */
  async getEvent(id: number) {
    const event = await this.prisma.impact_events.findFirst({
      where: { id: BigInt(id) },
      select: { id: true, artwork_sdg_claim_id: true, sdg_number: true, metric: true, magnitude: true, currency: true, type: true, created_at: true },
    });
    if (!event) throw new NotFoundException(`ImpactEvent ${id} not found`);
    return event;
  }

  async getEventEvidence(eventId: number) {
    const event = await this.getEvent(eventId);
    return this.prisma.impact_evidence.findMany({
      where: { impact_event_id: event.id, deleted_at: null },
      select: { id: true, type: true, url: true, description: true, created_at: true },
      orderBy: [{ created_at: 'desc' }],
    });
  }

  async createEventEvidence(eventId: number, uploadedBy: number, dto: { type: string; url: string; description?: string }) {
    const event = await this.getEvent(eventId);
    return this.prisma.impact_evidence.create({
      data: {
        impact_event_id: event.id,
        uploaded_by:     BigInt(uploadedBy),
        type:            dto.type as any,
        url:             dto.url,
        description:     dto.description ?? null,
      },
      select: { id: true, type: true, url: true, description: true, created_at: true },
    });
  }

  /**
   * Records what an approved SDG claim achieved. This is a record of its own: it never writes to the
   * ledger or to donations. Repeating a request with the same key returns the first record.
   */
  async record(claimId: number, dto: Record<string, unknown>) {
    const metric = oneOf(dto?.metric, 'metric', METRICS) as any;
    const magnitude = BigInt(whole(dto.magnitude, 'magnitude', 1));
    const key = text(dto.idempotency_key, 'idempotency_key', 100 - EVENT.length - 1); // both key columns have 100 characters
    const note = optionalText(dto.note, 'note', 2000);
    const source = Object.fromEntries(SOURCES.map((field) => [field, optionalWhole(dto[field], field, 1)]).filter(([, id]) => id !== null).map(([field, id]) => [field, BigInt(id!)]));
    if (Object.keys(source).length > 1) throw new UnprocessableEntityException(`The source must be at most one of: ${SOURCES.join(', ')}.`);

    try {
      return await this.prisma.$transaction(async (tx) => {
        const claim = await tx.artwork_sdg_claims.findUnique({ where: { id: BigInt(claimId) }, select: { id: true, status: true, sdg_number: true } });
        if (!claim) throw new NotFoundException(`SDG claim ${claimId} not found`);
        if (claim.status !== 'approved') throw new UnprocessableEntityException(`The SDG claim must be approved before recording impact (status: ${claim.status}).`);
        const now = new Date();
        const event = await tx.impact_events.create({ data: {
          artwork_sdg_claim_id: claim.id, sdg_number: claim.sdg_number, metric, magnitude, currency: 'EUR', type: 'event',
          ...source, idempotency_key: key, note, created_at: now, updated_at: now,
        } });
        await appendDomainEvent(tx, {
          aggregateType: 'ImpactEvent', aggregateId: event.id, eventType: EVENT,
          payload: { sdg_number: claim.sdg_number, metric, magnitude: Number(magnitude), claim_id: Number(claim.id), is_monetary: MONETARY.includes(metric) },
          idempotencyKey: `${EVENT}:${key}`,
        });
        return event;
      });
    } catch (err: any) {
      if (err?.code === 'P2003') throw new UnprocessableEntityException('The source does not exist.');
      if (err?.code !== 'P2002') throw err;
      const first = await this.prisma.impact_events.findUnique({ where: { idempotency_key: key } });
      const same = first && first.artwork_sdg_claim_id === BigInt(claimId) && first.metric === metric && first.magnitude === magnitude
        && SOURCES.every((field) => (first as any)[field] === (source[field] ?? null));
      if (same) return first;
      throw new UnprocessableEntityException('This idempotency_key was already used for another record.');
    }
  }
}
