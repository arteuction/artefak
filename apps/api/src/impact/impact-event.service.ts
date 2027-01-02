import { Injectable, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { optionalText, optionalWhole, oneOf, text, whole } from '../common/input';
import { filterOf, idOf, paged, sdgOf } from '../common/paged';
import { PrismaService } from '../prisma.service';
import { appendDomainEvent } from '../settlement/append-domain-event';

const METRICS = ['sale_amount_eur', 'donation_amount_eur', 'audience_reach', 'artworks_exhibited', 'artworks_sold', 'books_sold', 'donors_count'] as const;
const MONETARY: readonly string[] = ['sale_amount_eur', 'donation_amount_eur'];
const EVIDENCE_TYPES = ['report', 'photo', 'certification', 'url', 'other'] as const;
const SOURCES = ['art_lot_id', 'donation_id', 'auction_item_id', 'sell_now_offer_id'] as const;

const EVENT = 'impact.recorded';
const PUBLIC = { id: true, sdg_number: true, metric: true, magnitude: true, currency: true, type: true, created_at: true } as const;

@Injectable()
export class ImpactEventService {
  constructor(private readonly prisma: PrismaService) {}

  async listEvents(query: Record<string, unknown> = {}) {
    return paged(this.prisma.impact_events, {
      where: { ...sdgOf(query, 'sdg_number'), ...filterOf(query, 'metric', METRICS), ...idOf(query, 'art_lot_id') },
      select: PUBLIC, orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
    }, query);
  }

  /** Only staff see the note, the key and the sale or donation behind an event. */
  async getEvent(id: number, viewer: { role: string } | null = null) {
    const staff = viewer?.role === 'admin' || viewer?.role === 'operator';
    const event = staff
      ? await this.prisma.impact_events.findUnique({ where: { id: BigInt(id) } })
      : await this.prisma.impact_events.findUnique({ where: { id: BigInt(id) }, select: { ...PUBLIC, artwork_sdg_claim_id: true } });
    if (!event) throw new NotFoundException(`ImpactEvent ${id} not found`);
    return event;
  }

  async getEventEvidence(eventId: number) {
    const event = await this.getEvent(eventId);
    return this.prisma.impact_evidence.findMany({
      where: { impact_event_id: event.id, deleted_at: null },
      select: { id: true, type: true, url: true, description: true, created_at: true },
      orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
    });
  }

  /** `url` is a web address, an IPFS address, or the name of a file in our storage. */
  async createEventEvidence(eventId: number, uploadedBy: number, dto: Record<string, unknown>) {
    const data = {
      type: oneOf(dto?.type, 'type', EVIDENCE_TYPES), url: text(dto.url, 'url', 1024), description: optionalText(dto.description, 'description', 512),
    };
    // Everybody can open it, and an address such as `javascript:` would run in their browser.
    if (URL.canParse(data.url) && !/^(https?|ipfs):$/.test(new URL(data.url).protocol)) throw new UnprocessableEntityException('url must be a web address, an IPFS address or the name of a file.');
    const event = await this.getEvent(eventId);
    const now = new Date();
    return this.prisma.impact_evidence.create({
      data: { ...data, impact_event_id: event.id, uploaded_by: BigInt(uploadedBy), created_at: now, updated_at: now },
      select: { id: true, type: true, url: true, description: true, created_at: true },
    });
  }

  /**
   * Records what an approved SDG claim achieved. This is a record of its own: it never writes to the
   * ledger or to donations. Repeating a request with the same key returns the first record.
   */
  async record(claimId: number, dto: Record<string, unknown>) {
    const metric = oneOf(dto?.metric, 'metric', METRICS);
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
