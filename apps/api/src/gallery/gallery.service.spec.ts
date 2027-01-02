/**
 * Phase 0.3V — GalleryService unit tests
 *
 * GS1  listGalleries default pagination
 * GS2  listGalleries with type filter
 * GS3  getGallery by numeric id — found
 * GS4  getGallery by slug — found
 * GS5  getGallery — not found: throws NotFoundException
 * GS6  createGallery — delegates to prisma.create
 * GS7  updateGallery — admin: delegates to prisma.update
 * GS8  updateGallery — non-admin: throws ForbiddenException
 * GS9  listStaff — delegates to prisma.findMany
 * GS10 addStaff — non-admin: throws ForbiddenException
 * GS11 removeStaff — not found: throws NotFoundException
 * GS12 getGalleryProfile — returns gallery with staff
 * GS13 updateStaff — admin: updates staff member
 * GS14 updateStaff — non-admin: throws ForbiddenException
 * GS15 listGalleryLots — returns art lots for gallery
 * GS16 addStaff — admin: creates gallery_staff row with correct gallery_id
 * GS17 removeStaff — found: revokes the roles and returns { deleted: true }
 * GS18 removeStaff — non-admin: throws ForbiddenException
 * GS19 updateStaff — staff not found: throws NotFoundException
 */

import { jest } from '@jest/globals';
import { Test, TestingModule } from '@nestjs/testing';
import { NotFoundException, ForbiddenException, UnprocessableEntityException } from '@nestjs/common';
import { GalleryService } from './gallery.service';
import { PrismaService } from '../prisma.service';

const STUB_GALLERY = {
  id: BigInt(1), name: 'Test Gallery', slug: 'test-gallery', type: 'private',
  status: 'active', website: null, contact_email: null, legal_name: null,
  created_at: new Date(),
};

const fn = () => jest.fn() as any;
const mockPrisma = {
  galleries: { findMany: fn(), findUnique: fn(), findUniqueOrThrow: fn(), count: fn(), create: fn(), update: fn() },
  gallery_staff: { findMany: fn(), findFirst: fn(), count: fn(), create: fn(), update: fn(), updateMany: fn() },
  art_lots: { findMany: fn() },
  activity_log: { create: fn() },
  $transaction: fn(),
};

describe('Phase 0.3V — GalleryService', () => {
  let svc: GalleryService;

  beforeAll(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [GalleryService, { provide: PrismaService, useValue: mockPrisma }],
    }).compile();
    svc = module.get(GalleryService);
  });

  beforeEach(() => {
    jest.resetAllMocks();
    // A write and its entry in the activity log share a transaction.
    mockPrisma.$transaction.mockImplementation(async (work: any) => work(mockPrisma));
    mockPrisma.galleries.findUniqueOrThrow.mockResolvedValue({});
  });

  it('GS1: listGalleries default pagination', async () => {
    mockPrisma.$transaction.mockResolvedValueOnce([[STUB_GALLERY], 1]);
    const result = await svc.listGalleries();
    expect(result.data).toHaveLength(1);
    expect(result.meta.current_page).toBe(1);
  });

  it('GS2: listGalleries with type filter', async () => {
    mockPrisma.$transaction.mockResolvedValueOnce([[], 0]);
    const result = await svc.listGalleries({ type: 'public' });
    expect(result.meta.total).toBe(0);
  });

  it('GS3: getGallery by numeric id — found', async () => {
    // numeric: one findUnique({ where: { id } })
    mockPrisma.galleries.findUnique.mockResolvedValueOnce(STUB_GALLERY);
    const result = await svc.getGallery('1');
    expect(result.id).toEqual(BigInt(1));
  });

  it('GS4: getGallery by slug — found', async () => {
    // non-numeric: byId=null (no call), then findUnique({ where: { slug } })
    mockPrisma.galleries.findUnique.mockResolvedValueOnce(STUB_GALLERY);
    const result = await svc.getGallery('test-gallery');
    expect(result.slug).toBe('test-gallery');
  });

  it('GS5: getGallery — not found: throws NotFoundException', async () => {
    mockPrisma.galleries.findUnique.mockResolvedValueOnce(null);
    await expect(svc.getGallery('missing')).rejects.toThrow(NotFoundException);
  });

  it('GS6: createGallery — delegates to prisma.create', async () => {
    mockPrisma.galleries.create.mockResolvedValueOnce(STUB_GALLERY);
    const result = await svc.createGallery({ name: 'Test Gallery', slug: 'test-gallery' });
    expect(mockPrisma.galleries.create).toHaveBeenCalled();
    expect(result.name).toBe('Test Gallery');
  });

  it('GS7: updateGallery — admin: delegates to prisma.update', async () => {
    mockPrisma.galleries.findUnique.mockResolvedValueOnce(STUB_GALLERY);
    mockPrisma.galleries.update.mockResolvedValueOnce({ ...STUB_GALLERY, name: 'Updated' });
    const result = await svc.updateGallery('test-gallery', 1, 'admin', { name: 'Updated' });
    expect(result.name).toBe('Updated');
  });

  it('GS8: updateGallery — non-admin: throws ForbiddenException', async () => {
    mockPrisma.galleries.findUnique.mockResolvedValueOnce(STUB_GALLERY);
    await expect(svc.updateGallery('test-gallery', 1, 'buyer', { name: 'X' })).rejects.toThrow(ForbiddenException);
  });

  it('GS9: listStaff — delegates to prisma.findMany', async () => {
    mockPrisma.galleries.findUnique.mockResolvedValueOnce(STUB_GALLERY);
    mockPrisma.gallery_staff.findMany.mockResolvedValueOnce([]);
    const result = await svc.listStaff('test-gallery');
    expect(Array.isArray(result)).toBe(true);
  });

  it('GS10: addStaff — non-admin: throws ForbiddenException', async () => {
    mockPrisma.galleries.findUnique.mockResolvedValueOnce(STUB_GALLERY);
    await expect(svc.addStaff('test-gallery', 1, 'buyer', { user_id: 2, role: 'curator' })).rejects.toThrow(ForbiddenException);
  });

  it('GS11: removeStaff — staff not found: throws NotFoundException', async () => {
    mockPrisma.galleries.findUnique.mockResolvedValueOnce(STUB_GALLERY);
    mockPrisma.gallery_staff.findMany.mockResolvedValueOnce([]);
    await expect(svc.removeStaff('test-gallery', 99, 1, 'admin')).rejects.toThrow(NotFoundException);
  });

  it('GS12: getGalleryProfile — returns gallery with staff', async () => {
    mockPrisma.galleries.findUnique.mockResolvedValueOnce(STUB_GALLERY); // getGallery by slug
    mockPrisma.galleries.findUnique.mockResolvedValueOnce({ ...STUB_GALLERY, gallery_staff: [] }); // profile
    const result = await svc.getGalleryProfile('test-gallery');
    expect(result).toBeTruthy();
  });

  it('GS13: updateStaff — admin: updates staff member', async () => {
    mockPrisma.galleries.findUnique.mockResolvedValueOnce(STUB_GALLERY);
    mockPrisma.gallery_staff.findFirst.mockResolvedValueOnce({ id: BigInt(1), gallery_id: STUB_GALLERY.id });
    mockPrisma.gallery_staff.update.mockResolvedValueOnce({ id: BigInt(1), role: 'finance', status: 'active' });
    const result = await svc.updateStaff('test-gallery', 1, 1, 'admin', { role: 'finance' });
    expect(result.role).toBe('finance');
  });

  it('GS14: updateStaff — non-admin: throws ForbiddenException', async () => {
    mockPrisma.galleries.findUnique.mockResolvedValueOnce(STUB_GALLERY);
    await expect(svc.updateStaff('test-gallery', 1, 1, 'artist', { role: 'finance' })).rejects.toThrow(ForbiddenException);
  });

  it('GS15: listGalleryLots — returns art lots for gallery', async () => {
    mockPrisma.galleries.findUnique.mockResolvedValueOnce(STUB_GALLERY);
    mockPrisma.art_lots.findMany.mockResolvedValueOnce([{ id: BigInt(1), status: 'active' }]);
    const result = await svc.listGalleryLots('test-gallery');
    expect(result).toHaveLength(1);
  });

  it('GS16: addStaff — admin: creates gallery_staff row with correct gallery_id', async () => {
    mockPrisma.galleries.findUnique.mockResolvedValueOnce(STUB_GALLERY);
    mockPrisma.gallery_staff.create.mockResolvedValueOnce({ id: BigInt(1), gallery_id: BigInt(1), user_id: BigInt(20), role: 'curator', status: 'invited', invited_at: new Date() });
    const result = await svc.addStaff('test-gallery', 1, 'admin', { user_id: 20, role: 'curator' });
    expect(mockPrisma.gallery_staff.create).toHaveBeenCalledTimes(1);
    const arg = mockPrisma.gallery_staff.create.mock.calls[0][0] as any;
    expect(arg.data.gallery_id).toEqual(BigInt(1));
    expect(arg.data.user_id).toEqual(BigInt(20));
    expect(arg.data.role).toBe('curator');
    expect(result.role).toBe('curator');
  });

  it('GS17: removeStaff — found: revokes the roles and returns { deleted: true }', async () => {
    mockPrisma.galleries.findUnique.mockResolvedValueOnce(STUB_GALLERY);
    mockPrisma.gallery_staff.findMany.mockResolvedValueOnce([{ role: 'curator' }]);
    const result = await svc.removeStaff('test-gallery', 20, 1, 'admin');
    expect(mockPrisma.gallery_staff.updateMany.mock.calls[0][0]).toMatchObject({
      where: { gallery_id: BigInt(1), user_id: BigInt(20), status: 'active' }, data: { status: 'revoked' },
    });
    expect(result.deleted).toBe(true);
  });

  it('GS18: removeStaff — non-admin: throws ForbiddenException', async () => {
    mockPrisma.galleries.findUnique.mockResolvedValueOnce(STUB_GALLERY);
    await expect(svc.removeStaff('test-gallery', 20, 1, 'buyer')).rejects.toThrow(ForbiddenException);
    expect(mockPrisma.gallery_staff.updateMany).not.toHaveBeenCalled();
  });

  it('GS19: updateStaff — staff not found: throws NotFoundException', async () => {
    mockPrisma.galleries.findUnique.mockResolvedValueOnce(STUB_GALLERY);
    mockPrisma.gallery_staff.findFirst.mockResolvedValueOnce(null);
    await expect(svc.updateStaff('test-gallery', 999, 1, 'admin', { role: 'curator' })).rejects.toThrow(NotFoundException);
    expect(mockPrisma.gallery_staff.update).not.toHaveBeenCalled();
  });

  it('GS20: a gallery owner may add, change and remove staff', async () => {
    mockPrisma.galleries.findUnique.mockResolvedValue(STUB_GALLERY);
    mockPrisma.gallery_staff.findFirst.mockImplementation(async ({ where }: any) =>
      where.role?.in ? (where.role.in.includes('owner') ? { id: BigInt(9) } : null) : where.id ? { id: BigInt(5) } : null);
    mockPrisma.gallery_staff.findMany.mockResolvedValue([{ role: 'sales' }]);
    await svc.addStaff('test-gallery', 7, 'buyer', { user_id: 20, role: 'sales' });
    await svc.updateStaff('test-gallery', 5, 7, 'buyer', { role: 'finance' });
    await svc.removeStaff('test-gallery', 20, 7, 'buyer');
    expect(mockPrisma.gallery_staff.create).toHaveBeenCalledTimes(1);
    expect(mockPrisma.gallery_staff.update).toHaveBeenCalledTimes(1);
    expect(mockPrisma.gallery_staff.updateMany).toHaveBeenCalledTimes(1);
    expect(mockPrisma.gallery_staff.findFirst.mock.calls[0][0].where)
      .toEqual({ gallery_id: BigInt(1), user_id: BigInt(7), status: 'active', role: { in: ['owner'] } });
    // Owning a gallery does not make somebody its manager.
    await expect(svc.updateGallery('test-gallery', 7, 'buyer', { name: 'x' })).rejects.toThrow(ForbiddenException);
  });

  it('GS21: a manager may update the gallery, but not its status', async () => {
    mockPrisma.galleries.findUnique.mockResolvedValue(STUB_GALLERY);
    mockPrisma.gallery_staff.findFirst.mockResolvedValue({ id: BigInt(9) });
    await svc.updateGallery('test-gallery', 7, 'buyer', { name: 'x', stripe_account_id: 'acct_other' } as any);
    expect(mockPrisma.galleries.update.mock.calls[0][0].data).not.toHaveProperty('stripe_account_id');
    await expect(svc.updateGallery('test-gallery', 7, 'buyer', { status: 'inactive' })).rejects.toThrow(UnprocessableEntityException);
    expect(mockPrisma.galleries.update).toHaveBeenCalledTimes(1);
  });

  it('GS22: adding a revoked member activates the same row', async () => {
    mockPrisma.galleries.findUnique.mockResolvedValue(STUB_GALLERY);
    mockPrisma.gallery_staff.findFirst.mockResolvedValue({ id: BigInt(5), status: 'revoked' });
    await svc.addStaff('test-gallery', 1, 'admin', { user_id: 20, role: 'sales' });
    expect(mockPrisma.gallery_staff.create).not.toHaveBeenCalled();
    expect(mockPrisma.gallery_staff.update.mock.calls[0][0]).toMatchObject({ where: { id: BigInt(5) }, data: { status: 'active' } });
  });

  it('GS23: the last owner cannot be removed, and unknown roles are refused', async () => {
    mockPrisma.galleries.findUnique.mockResolvedValue(STUB_GALLERY);
    mockPrisma.gallery_staff.findMany.mockResolvedValue([{ role: 'owner' }]);
    mockPrisma.gallery_staff.count.mockResolvedValue(0);
    await expect(svc.removeStaff('test-gallery', 20, 1, 'admin')).rejects.toThrow(UnprocessableEntityException);
    await expect(svc.addStaff('test-gallery', 1, 'admin', { user_id: 2, role: 'agent' })).rejects.toThrow(UnprocessableEntityException);
    expect(mockPrisma.gallery_staff.updateMany).not.toHaveBeenCalled();
  });
});
