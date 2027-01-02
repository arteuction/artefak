import { ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma.service';

@Injectable()
export class PayoutService {
  constructor(private readonly prisma: PrismaService) {}

  /** Artist's payout history — settlement lines where they are the recipient. */
  async artistPayouts(userId: number, page = 1, perPage = 20) {
    const skip  = (page - 1) * perPage;
    const where = { user_id: BigInt(userId), recipient_type: 'artist' as any };

    const [data, total] = await this.prisma.$transaction([
      this.prisma.settlement_lines.findMany({
        where,
        include: {
          settlements: {
            select: {
              id: true, gross_cents: true, currency: true,
              profile_key: true, status: true, created_at: true,
              stripe_payment_intent_id: true,
            },
          },
        },
        orderBy: { id: 'desc' },
        skip,
        take: perPage,
      }),
      this.prisma.settlement_lines.count({ where }),
    ]);

    return {
      data,
      meta: {
        current_page: page,
        last_page: Math.max(1, Math.ceil(total / perPage)),
        per_page: perPage,
        total,
      },
    };
  }

  /**
   * Gallery's payout history, for its active owner or finance staff only.
   * Matches lines by entity name, as Laravel does until lines carry a gallery id.
   */
  async galleryPayouts(galleryId: number, userId: number, page = 1, perPage = 20) {
    const skip = (page - 1) * perPage;

    const gallery = await this.prisma.galleries.findUnique({
      where: { id: BigInt(galleryId) },
      select: { id: true, name: true },
    });
    if (!gallery) throw new NotFoundException(`Gallery ${galleryId} not found`);

    const member = await this.prisma.gallery_staff.findFirst({
      where:  { gallery_id: gallery.id, user_id: BigInt(userId), status: 'active', role: { in: ['owner', 'finance'] } },
      select: { id: true },
    });
    if (!member) throw new ForbiddenException('Must hold owner or finance role at this gallery.');

    const where = { entity_name: gallery.name };

    const [data, total] = await this.prisma.$transaction([
      this.prisma.settlement_lines.findMany({
        where,
        include: {
          settlements: {
            select: {
              id: true, gross_cents: true, currency: true,
              profile_key: true, status: true, created_at: true,
              stripe_payment_intent_id: true,
            },
          },
        },
        orderBy: { id: 'desc' },
        skip,
        take: perPage,
      }),
      this.prisma.settlement_lines.count({ where }),
    ]);

    return {
      data,
      meta: {
        current_page: page,
        last_page: Math.max(1, Math.ceil(total / perPage)),
        per_page: perPage,
        total,
      },
    };
  }

  /** Pending transfer-outbox rows — items awaiting Stripe dispatch. */
  async pendingTransfers(page = 1, perPage = 20) {
    const skip  = (page - 1) * perPage;
    const where = { status: 'pending' as any };

    const [data, total] = await this.prisma.$transaction([
      this.prisma.transfer_outbox.findMany({
        where,
        orderBy: [{ next_attempt_at: 'asc' }, { id: 'asc' }],
        skip,
        take: perPage,
      }),
      this.prisma.transfer_outbox.count({ where }),
    ]);

    return {
      data,
      meta: {
        current_page: page,
        last_page: Math.max(1, Math.ceil(total / perPage)),
        per_page: perPage,
        total,
      },
    };
  }
}
