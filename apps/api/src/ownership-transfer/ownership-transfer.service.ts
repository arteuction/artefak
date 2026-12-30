import { ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { filterOf, idOf, paged } from '../common/paged';
import { PrismaService } from '../prisma.service';

const CHANNELS = ['auction', 'sell_now', 'private', 'gift', 'inheritance'] as const;

/** Who gave a work to whom. The two people see it, and administrators. */
@Injectable()
export class OwnershipTransferService {
  constructor(private readonly prisma: PrismaService) {}

  async listTransfers(userId: number, role: string, query: Record<string, unknown> = {}) {
    const me = BigInt(userId);
    return paged(this.prisma.ownership_transfers, {
      where: {
        ...(role !== 'admin' && { OR: [{ from_user_id: me }, { to_user_id: me }] }),
        ...idOf(query, 'art_lot_id'), ...filterOf(query, 'channel', CHANNELS),
      },
      select: {
        id: true, from_user_id: true, to_user_id: true, transfer_price_cents: true, currency: true, channel: true, transferred_at: true, created_at: true,
        art_lot_id: true, auction_item_id: true, sell_now_offer_id: true,
      },
      orderBy: [{ transferred_at: 'desc' }, { id: 'desc' }],
    }, query);
  }

  async getTransfer(transferId: number, userId: number, role: string) {
    const transfer = await this.prisma.ownership_transfers.findUnique({ where: { id: BigInt(transferId) } });
    if (!transfer) throw new NotFoundException(`OwnershipTransfer ${transferId} not found`);
    if (role !== 'admin' && ![transfer.from_user_id, transfer.to_user_id].includes(BigInt(userId))) throw new ForbiddenException('Access denied');
    return transfer;
  }
}
