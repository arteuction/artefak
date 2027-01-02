/**
 * ReserveService: who may decide, and input validation.
 * The decisions themselves run on MariaDB in scheduler/lots-and-transfers-db.spec.ts.
 */
import { jest } from '@jest/globals';
import type { AuthenticatedUser } from '../auth/auth.types';
import { ReserveService } from './reserve.service';

const fn = () => jest.fn() as any;
const prisma = { reserves: { findUnique: fn(), findUniqueOrThrow: fn() }, $transaction: fn() };
const svc = new ReserveService(prisma as any, {} as any, {} as any);
const user = (id: number, role = 'buyer') => ({ id, role, email: '', emailVerifiedAt: null }) as AuthenticatedUser;

describe('ReserveService', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    prisma.reserves.findUnique.mockResolvedValue({ auction_item_id: 3n, auction_items: { art_lots: { consignor_id: 7n } } });
    prisma.reserves.findUniqueOrThrow.mockResolvedValue({ id: 1n });
  });

  it('the consignor, admins and operators may read the secret reserve price; nobody else', async () => {
    for (const u of [user(7), user(1, 'admin'), user(1, 'operator')])
      await expect(svc.getReserve(1, u)).resolves.toEqual({ id: 1n });
    for (const u of [user(8), user(8, 'artist'), user(8, 'curator')])
      await expect(svc.getReserve(1, u)).rejects.toMatchObject({ status: 403 });
  });

  it('a lot without a consignor belongs to staff only', async () => {
    prisma.reserves.findUnique.mockResolvedValue({ auction_item_id: 3n, auction_items: { art_lots: { consignor_id: null } } });
    await expect(svc.getReserve(1, user(0))).rejects.toMatchObject({ status: 403 });
  });

  it('a missing reserve is 404', async () => {
    prisma.reserves.findUnique.mockResolvedValue(null);
    await expect(svc.waive(9, user(7))).rejects.toMatchObject({ status: 404 });
  });

  it('strangers cannot decide', async () => {
    await expect(svc.waive(1, user(8))).rejects.toMatchObject({ status: 403 });
    await expect(svc.decline(1, user(8))).rejects.toMatchObject({ status: 403 });
    await expect(svc.counterOffer(1, user(8), { counter_offer_cents: 5 })).rejects.toMatchObject({ status: 403 });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it.each([
    {}, { counter_offer_cents: 0 }, { counter_offer_cents: 1.5 }, { counter_offer_cents: '900' },
    { counter_offer_cents: 9, expires_in_hours: 169 }, { counter_offer_cents: 9, notes: 'x'.repeat(2001) },
  ])('invalid counter-offer %j is 422', async (dto) => {
    await expect(svc.counterOffer(1, user(7), dto as any)).rejects.toMatchObject({ status: 422 });
  });
});
