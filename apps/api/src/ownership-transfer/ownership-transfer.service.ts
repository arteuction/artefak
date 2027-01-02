import { ForbiddenException, Injectable, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { recordAudit } from '../admin/audit';
import { assertNotForSale, currentOwnerId, refundedLots } from '../art-lot/lot-rules';
import { listAgain } from '../art-lot/mark-lot-sold';
import { text } from '../common/input';
import { appendDomainEvent } from '../settlement/append-domain-event';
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

  /**
   * The buyer sent the work back and has the whole payment back. The seller owns it again and can sell it. The
   * channels of the table have none for this, so it is a private transfer without a price that names the same sale.
   */
  async returnWork(transferId: number, staffId: number, dto: Record<string, unknown> = {}) {
    const reason = text(dto?.reason, 'reason', 2000);
    return this.prisma.$transaction(async (tx) => {
      const transfer = await tx.ownership_transfers.findUnique({
        where: { id: BigInt(transferId) }, include: { art_lots: { select: { artwork_id: true, consignments: { select: { owner_id: true } } } } },
      });
      if (!transfer) throw new NotFoundException(`OwnershipTransfer ${transferId} not found`);
      const { artwork_id: artworkId, consignments: consignment } = transfer.art_lots;
      await tx.$queryRaw`SELECT id FROM auction_items WHERE art_lot_id = ${transfer.art_lot_id} ORDER BY id FOR UPDATE`;
      await tx.$queryRaw`SELECT id FROM art_lots WHERE id = ${transfer.art_lot_id} FOR UPDATE`;
      await assertNotForSale(tx, artworkId, { hiddenToo: true }); // the buyer can have put it up for sale; this also locks the artwork
      const last = await tx.ownership_transfers.findFirst({ where: { art_lots: { artwork_id: artworkId } }, orderBy: [{ transferred_at: 'desc' }, { id: 'desc' }], select: { id: true } });
      if (last?.id !== transfer.id || !['auction', 'sell_now'].includes(transfer.channel)) throw new UnprocessableEntityException('Only the last sale of a work can be taken back.');
      if (await currentOwnerId(tx, Number(artworkId)) !== transfer.to_user_id) throw new UnprocessableEntityException('Of this edition many copies were sold, so none of them has an owner here.');
      if (!(await refundedLots(tx, [transfer.art_lot_id])).has(transfer.art_lot_id)) throw new UnprocessableEntityException('The buyer does not have the whole payment back yet.');
      const owner = consignment?.owner_id ?? transfer.from_user_id;
      if (owner === null) throw new UnprocessableEntityException('It is not known who sold this work.');

      const now = new Date();
      const back = await tx.ownership_transfers.create({
        data: {
          art_lot_id: transfer.art_lot_id, auction_item_id: transfer.auction_item_id, sell_now_offer_id: transfer.sell_now_offer_id, from_user_id: transfer.to_user_id, to_user_id: owner,
          transfer_price_cents: 0n, currency: transfer.currency, channel: 'private', transferred_at: now, created_at: now, updated_at: now,
        },
      });
      await listAgain(tx, artworkId, now);
      await recordAudit(tx, staffId, 'OwnershipTransfer', back.id, 'ownership.returned', { returned_transfer_id: transferId, reason });
      await appendDomainEvent(tx, {
        aggregateType: 'ArtLot', aggregateId: transfer.art_lot_id, eventType: 'ownership.returned',
        payload: { from_user_id: Number(transfer.to_user_id), to_user_id: Number(owner), returned_by: staffId }, idempotencyKey: `ownership.returned:${transfer.id}`,
      });
      return back;
    }, { isolationLevel: 'ReadCommitted' });
  }
}
