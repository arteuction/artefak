/**
 * Phase 0.3V — ArtworkService unit tests
 *
 * AW1  listArtworks default pagination
 * AW2  listArtworks with status + medium filters
 * AW3  getArtwork by numeric id — found
 * AW4  getArtwork by slug — found (single findFirst call, not numeric)
 * AW5  getArtwork — not found: throws NotFoundException
 * AW6  createArtwork — delegates to prisma.create
 * AW7  updateArtwork — owner updating: delegates to prisma.update
 * AW8  updateArtwork — non-owner non-admin: throws ForbiddenException
 * AW9  submitArtwork — owner: lists a draft
 * AW10 getLinkedArt — returns linked-art context
 * AW11 getRights — returns artwork_id and rights_statement
 * AW12 updateRights — non-admin: throws ForbiddenException
 * AW13 getQr — returns qr_url
 * AW14 presignImage — returns upload_url and key
 * AW15 generateDerivatives — non-admin: throws ForbiddenException
 * AW16 listEvidence — returns evidence for artwork
 * AW17 createEvidence — creates evidence row
 * AW18 listSdgClaims — returns claims for artwork
 * AW19 getEdm — returns EDM context object
 * AW20 getIiifManifest — returns IIIF manifest stub
 * AW21 getIiifInfo — returns IIIF image info stub
 * AW22 listRevisions — returns revisions
 * AW23 createRevision — creates first revision (version 1)
 * AW24 activateRevision — admin: sets status active
 * AW25 activateRevision — neither owner nor staff: throws ForbiddenException
 * AW26 createSdgClaim — creates pending claim
 * AW27 getSdgClaim — found: returns claim
 * AW28 getSdgClaim — not found: throws NotFoundException
 * AW29 reviewSdgClaim — admin approve: sets status approved
 * AW30 reviewSdgClaim — non-admin: throws ForbiddenException
 * AW31 getSalesHistory — queries ownership_transfers via art_lots relation
 * AW32 confirmImage — returns confirmed true
 * AW33 listArtLots — returns art lots for artwork
 * AW38 presignImage — non-owner: throws ForbiddenException
 * AW39 presignImage — unsupported MIME type: throws BadRequestException
 * AW40 presignImage — file exceeds 50 MB: throws BadRequestException
 * AW41 confirmImage — non-owner: throws ForbiddenException
 * AW42 confirmImage — key not in artwork quarantine prefix: throws BadRequestException
 * AW43 approveImage — non-admin/operator: throws ForbiddenException
 * AW44 approveImage — approved_key starts with quarantine/: throws BadRequestException
 */

import { jest } from '@jest/globals';
import { Test, TestingModule } from '@nestjs/testing';
import { NotFoundException, ForbiddenException, BadRequestException, UnprocessableEntityException } from '@nestjs/common';
import { ArtworkService } from './artwork.service';
import { PrismaService } from '../prisma.service';
import { S3Service } from '../s3/s3.service';

const STUB = {
  id: BigInt(1), user_id: BigInt(10), title: 'Test Artwork', slug: 'test-artwork',
  medium: 'painting', description: null, status: 'published',
  primary_image_key: null, year_created: 2024, dimensions: null,
  deleted_at: null, created_at: new Date(), image_derivatives: null,
  users: { id: BigInt(10), name: 'Artist', artist_profiles_artist_profiles_user_idTousers: null },
};

const OWNER = { id: 10, role: 'artist' };
const STRANGER = { id: 99, role: 'artist' };

const fn = () => jest.fn() as any;
const mockPrisma = {
  artworks: { findMany: fn(), findFirst: fn(), findUnique: fn(), findUniqueOrThrow: fn(), count: fn(), create: fn(), update: fn() },
  artwork_evidence: { findMany: fn(), create: fn() },
  artwork_sdg_claims: { findMany: fn(), findFirst: fn(), create: fn(), update: fn() },
  artwork_revisions: { findMany: fn(), findFirst: fn(), create: fn(), update: fn(), updateMany: fn() },
  art_lots: { findMany: fn() },
  ownership_transfers: { findMany: fn() },
  domain_events: { create: fn() },
  $transaction: fn(),
};

const mockS3 = {
  enabled: false,
  presignUpload: jest.fn() as any,
  stubUploadUrl: (key: string) => `https://stub-s3.local/presign?key=${key}`,
  presignDownload: jest.fn() as any,
  stubDownloadUrl: (key: string) => `https://stub-s3.local/download?key=${key}`,
};

describe('Phase 0.3V — ArtworkService', () => {
  let svc: ArtworkService;

  beforeAll(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ArtworkService,
        { provide: PrismaService, useValue: mockPrisma },
        { provide: S3Service, useValue: mockS3 },
      ],
    }).compile();
    svc = module.get(ArtworkService);
  });

  beforeEach(() => { jest.resetAllMocks(); });

  it('AW1: listArtworks default pagination', async () => {
    mockPrisma.$transaction.mockResolvedValueOnce([[STUB], 1]);
    const result = await svc.listArtworks();
    expect(result.data).toHaveLength(1);
    expect(result.meta.total).toBe(1);
  });

  it('AW2: listArtworks with status + medium filters', async () => {
    mockPrisma.$transaction.mockResolvedValueOnce([[], 0]);
    const result = await svc.listArtworks({ status: 'draft', medium: 'sculpture' });
    expect(result.data).toHaveLength(0);
  });

  it('AW3: getArtwork by numeric id — found', async () => {
    mockPrisma.artworks.findFirst.mockResolvedValueOnce(STUB);
    const result = await svc.getArtwork('1');
    expect(result.id).toEqual(BigInt(1));
  });

  it('AW4: getArtwork by slug — found', async () => {
    // non-numeric: byId=null (no call), one findFirst for slug
    mockPrisma.artworks.findFirst.mockResolvedValueOnce(STUB);
    const result = await svc.getArtwork('test-artwork');
    expect(result.slug).toBe('test-artwork');
  });

  it('AW5: getArtwork — not found: throws NotFoundException', async () => {
    mockPrisma.artworks.findFirst.mockResolvedValueOnce(null);
    await expect(svc.getArtwork('missing')).rejects.toThrow(NotFoundException);
  });

  it('AW6: createArtwork — delegates to prisma.create', async () => {
    mockPrisma.artworks.create.mockResolvedValueOnce(STUB);
    const result = await svc.createArtwork(10, { title: 'Test Artwork', slug: 'test-artwork' });
    expect(mockPrisma.artworks.create).toHaveBeenCalled();
    expect(result.title).toBe('Test Artwork');
  });

  it('AW7: updateArtwork — owner: delegates to prisma.update', async () => {
    mockPrisma.artworks.findFirst.mockResolvedValueOnce(STUB);
    mockPrisma.artworks.update.mockResolvedValueOnce({ ...STUB, title: 'Updated' });
    const result = await svc.updateArtwork('test-artwork', 10, 'artist', { title: 'Updated' });
    expect(result.title).toBe('Updated');
  });

  it('AW8: updateArtwork — non-owner non-admin: throws ForbiddenException', async () => {
    mockPrisma.artworks.findFirst.mockResolvedValueOnce(STUB); // user_id=10
    await expect(svc.updateArtwork('test-artwork', 99, 'buyer', { title: 'X' })).rejects.toThrow(ForbiddenException);
  });

  it('AW9: submitArtwork — owner: lists a draft', async () => {
    mockPrisma.artworks.findFirst.mockResolvedValueOnce({ ...STUB, status: 'draft' });
    mockPrisma.artworks.update.mockResolvedValueOnce({ ...STUB, status: 'listed' });
    await svc.submitArtwork('test-artwork', 10, 'artist');
    expect(mockPrisma.artworks.update.mock.calls[0][0].data.status).toBe('listed');
  });

  it('AW9b: submitArtwork — only drafts can be submitted', async () => {
    mockPrisma.artworks.findFirst.mockResolvedValueOnce({ ...STUB, status: 'sold' });
    await expect(svc.submitArtwork('test-artwork', 10, 'artist')).rejects.toThrow(UnprocessableEntityException);
    expect(mockPrisma.artworks.update).not.toHaveBeenCalled();
  });

  it('AW11: getRights — reads rights_statement from DB', async () => {
    mockPrisma.artworks.findFirst.mockResolvedValueOnce(STUB);
    mockPrisma.artworks.findUnique.mockResolvedValueOnce({
      id: BigInt(1), rights_statement: 'CC BY 4.0', license_spdx: 'CC-BY-4.0', provenance: null,
    });
    const result = await svc.getRights('test-artwork');
    expect(result.artwork_id).toEqual(BigInt(1));
    expect(result.rights_statement).toBe('CC BY 4.0');
    expect(result.license_spdx).toBe('CC-BY-4.0');
  });

  it('AW12: updateRights — admin: persists to DB', async () => {
    mockPrisma.artworks.findFirst.mockResolvedValueOnce(STUB);
    const updated = { id: BigInt(1), rights_statement: 'CC BY 4.0', license_spdx: 'CC-BY-4.0', provenance: null, updated_at: new Date() };
    mockPrisma.artworks.update.mockResolvedValueOnce(updated);
    const result = await svc.updateRights('test-artwork', 1, 'admin', { rights_statement: 'CC BY 4.0' });
    expect(mockPrisma.artworks.update).toHaveBeenCalled();
    expect(result.rights_statement).toBe('CC BY 4.0');
  });

  it('AW12b: updateRights — neither owner nor admin: throws ForbiddenException', async () => {
    mockPrisma.artworks.findFirst.mockResolvedValue(STUB);
    await expect(svc.updateRights('test-artwork', 1, 'artist', {})).rejects.toThrow(ForbiddenException);
    await expect(svc.updateRights('test-artwork', 1, 'operator', {})).rejects.toThrow(ForbiddenException);
  });

  it('AW14: presignImage — returns upload_url and quarantine key (stub mode when S3 not configured)', async () => {
    mockPrisma.artworks.findFirst.mockResolvedValueOnce(STUB);
    // userId 10 matches STUB.user_id (BigInt(10))
    const result = await svc.presignImage('test-artwork', OWNER, { filename: 'photo.jpg', content_type: 'image/jpeg' });
    expect(result.upload_url).toBeTruthy();
    // Originals go to quarantine prefix, not artworks/ directly
    expect(result.key).toMatch(/^quarantine\/1\//);
    expect(result.key).toMatch(/\.jpg$/);
    expect(result.expires_in).toBe(3600);
  });

  it('AW15: generateDerivatives — non-admin: throws ForbiddenException', async () => {
    await expect(svc.generateDerivatives('test-artwork', 1, 'artist')).rejects.toThrow(ForbiddenException);
  });

  it('AW15b: generateDerivatives — admin: queues domain event and returns queued:true', async () => {
    mockPrisma.artworks.findFirst.mockResolvedValueOnce(STUB);
    mockPrisma.domain_events.create.mockResolvedValueOnce({ id: BigInt(1) });
    const result = await svc.generateDerivatives('test-artwork', 1, 'admin');
    expect(result).toEqual({ queued: true });
    expect(mockPrisma.domain_events.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ event_type: 'artwork.derivatives_requested' }),
      }),
    );
  });

  it('AW16: listEvidence — returns evidence array', async () => {
    mockPrisma.artworks.findFirst.mockResolvedValueOnce(STUB);
    mockPrisma.artwork_evidence.findMany.mockResolvedValueOnce([{ id: BigInt(1), type: 'appraisal' }]);
    const result = await svc.listEvidence('test-artwork');
    expect(result).toHaveLength(1);
  });

  it('AW17: createEvidence — creates evidence row', async () => {
    mockPrisma.artworks.findFirst.mockResolvedValueOnce(STUB);
    const ev = { id: BigInt(1), type: 'certificate', issuer: 'MoMA', verification_status: 'pending', created_at: new Date() };
    mockPrisma.artwork_evidence.create.mockResolvedValueOnce(ev);
    const result = await svc.createEvidence('test-artwork', 10, 'artist', { type: 'certificate', issuer: 'MoMA' });
    expect(result.type).toBe('certificate');
  });

  it('AW18: listSdgClaims — returns claims', async () => {
    mockPrisma.artworks.findFirst.mockResolvedValueOnce(STUB);
    mockPrisma.artwork_sdg_claims.findMany.mockResolvedValueOnce([{ id: 1, sdg_number: 4 }]);
    const result = await svc.listSdgClaims('test-artwork');
    expect(result).toHaveLength(1);
  });

  it('AW22: listRevisions — returns revisions', async () => {
    mockPrisma.artworks.findFirst.mockResolvedValueOnce(STUB);
    mockPrisma.artwork_revisions.findMany.mockResolvedValueOnce([{ id: BigInt(1), version: 1 }]);
    const result = await svc.listRevisions('test-artwork');
    expect(result).toHaveLength(1);
  });

  it('AW23: createRevision — first revision gets version 1', async () => {
    mockPrisma.artworks.findFirst.mockResolvedValueOnce(STUB);
    mockPrisma.artwork_revisions.findFirst.mockResolvedValueOnce(null); // no prior revision
    mockPrisma.artwork_revisions.create.mockResolvedValueOnce({ id: BigInt(1), version: 1, status: 'draft' });
    const result = await svc.createRevision('test-artwork', 10, 'artist', { title: 'Rev title' });
    expect(result.version).toBe(1);
  });

  it('AW24: activateRevision — owner: activates it and supersedes the previous one', async () => {
    mockPrisma.artworks.findFirst.mockResolvedValueOnce(STUB);
    mockPrisma.artwork_revisions.findFirst.mockResolvedValueOnce({ id: BigInt(2), artwork_id: STUB.id, status: 'draft' });
    mockPrisma.$transaction.mockResolvedValueOnce([{ count: 1 }, { id: BigInt(2), status: 'active' }]);
    const result = await svc.activateRevision('test-artwork', 2, 10, 'artist');
    expect(result.status).toBe('active');
    expect(mockPrisma.artwork_revisions.updateMany.mock.calls[0][0]).toMatchObject({
      where: { artwork_id: STUB.id, status: 'active', id: { not: BigInt(2) } }, data: { status: 'superseded' },
    });
  });

  it('AW24b: activateRevision — a superseded revision cannot come back', async () => {
    mockPrisma.artworks.findFirst.mockResolvedValueOnce(STUB);
    mockPrisma.artwork_revisions.findFirst.mockResolvedValueOnce({ id: BigInt(1), artwork_id: STUB.id, status: 'superseded' });
    await expect(svc.activateRevision('test-artwork', 1, 10, 'artist')).rejects.toThrow(UnprocessableEntityException);
  });

  it('AW25: activateRevision — neither owner nor staff: throws ForbiddenException', async () => {
    mockPrisma.artworks.findFirst.mockResolvedValueOnce(STUB); // user_id=10
    await expect(svc.activateRevision('test-artwork', 1, 1, 'artist')).rejects.toThrow(ForbiddenException);
  });

  it('AW26: createSdgClaim — creates pending claim', async () => {
    mockPrisma.artworks.findFirst.mockResolvedValueOnce(STUB);
    mockPrisma.artwork_sdg_claims.create.mockResolvedValueOnce({ id: 1, sdg_number: 13, status: 'pending' });
    const result = await svc.createSdgClaim('test-artwork', 10, 'artist', { sdg_number: 13, rationale: 'Climate action' });
    expect(result.status).toBe('pending');
  });

  it('AW27: getSdgClaim — found: returns claim', async () => {
    mockPrisma.artwork_sdg_claims.findFirst.mockResolvedValueOnce({ id: 1, sdg_number: 13 });
    mockPrisma.artworks.findFirst.mockResolvedValueOnce(STUB);
    const result = await svc.getSdgClaim('test-artwork', '1');
    // Only an approved claim of this very artwork.
    expect(mockPrisma.artwork_sdg_claims.findFirst.mock.calls.at(-1)![0]).toMatchObject({ where: { artwork_id: STUB.id, status: 'approved' } });
    expect(result.sdg_number).toBe(13);
  });

  it('AW28: getSdgClaim — not found: throws NotFoundException', async () => {
    mockPrisma.artwork_sdg_claims.findFirst.mockResolvedValueOnce(null);
    mockPrisma.artworks.findFirst.mockResolvedValueOnce(STUB);
    await expect(svc.getSdgClaim('test-artwork', '999')).rejects.toThrow(NotFoundException);
  });

  it('AW29: reviewSdgClaim — admin approve: sets status approved', async () => {
    mockPrisma.artworks.findFirst.mockResolvedValueOnce(STUB);
    mockPrisma.artwork_sdg_claims.findFirst.mockResolvedValueOnce({ id: 1 });
    mockPrisma.artwork_sdg_claims.update.mockResolvedValueOnce({ id: 1, status: 'approved' });
    const result = await svc.reviewSdgClaim('test-artwork', '1', 1, 'admin', { approved: true });
    expect(result.status).toBe('approved');
  });

  it('AW30: reviewSdgClaim — non-admin: throws ForbiddenException', async () => {
    await expect(svc.reviewSdgClaim('test-artwork', '1', 1, 'artist', { approved: true })).rejects.toThrow(ForbiddenException);
  });

  it('AW30b: reviewSdgClaim — looks the claim up within the artwork', async () => {
    mockPrisma.artworks.findFirst.mockResolvedValueOnce(STUB);
    mockPrisma.artwork_sdg_claims.findFirst.mockResolvedValueOnce(null);
    await expect(svc.reviewSdgClaim('test-artwork', '1', 1, 'admin', { approved: true })).rejects.toThrow(NotFoundException);
    expect(mockPrisma.artwork_sdg_claims.findFirst.mock.calls[0][0].where.artwork_id).toEqual(STUB.id);
  });

  describe('who may see and change an artwork', () => {
    const OWNER = { id: 10, role: 'artist' };
    const OTHER = { id: 99, role: 'artist' };
    const OPERATOR = { id: 2, role: 'operator' };

    it.each(['draft', 'archived'])('AW43: a work with status %s is hidden from guests and others', async (status) => {
      mockPrisma.artworks.findFirst.mockResolvedValue({ ...STUB, status });
      await expect(svc.getVisibleArtwork('test-artwork', null)).rejects.toThrow(ForbiddenException);
      await expect(svc.getVisibleArtwork('test-artwork', OTHER)).rejects.toThrow(ForbiddenException);
      await expect(svc.getVisibleArtwork('test-artwork', OWNER)).resolves.toBeDefined();
      await expect(svc.getVisibleArtwork('test-artwork', OPERATOR)).resolves.toBeDefined();
    });

    it('AW44: guests see a listed work', async () => {
      mockPrisma.artworks.findFirst.mockResolvedValue({ ...STUB, status: 'listed' });
      await expect(svc.getVisibleArtwork('test-artwork', null)).resolves.toBeDefined();
    });

    it.each<[string, (u: typeof OWNER) => Promise<unknown>]>([
      ['createEvidence', (u) => svc.createEvidence('test-artwork', u.id, u.role, { type: 'certificate' })],
      ['createSdgClaim', (u) => svc.createSdgClaim('test-artwork', u.id, u.role, { sdg_number: 4, rationale: 'x' })],
      ['createRevision', (u) => svc.createRevision('test-artwork', u.id, u.role, { title: 'x' })],
      ['updateArtwork', (u) => svc.updateArtwork('test-artwork', u.id, u.role, { title: 'x' })],
    ])('AW45: %s is refused to others and allowed to operators', async (_name, run) => {
      mockPrisma.artworks.findFirst.mockResolvedValue(STUB);
      mockPrisma.artworks.update.mockResolvedValue(STUB);
      await expect(run(OTHER)).rejects.toThrow(ForbiddenException);
      await expect(run(OPERATOR)).resolves.not.toThrow();
    });

    it('AW46: only staff see evidence that is unverified or not public', async () => {
      mockPrisma.artworks.findFirst.mockResolvedValue(STUB);
      await svc.listEvidence('test-artwork', OWNER);
      await svc.listEvidence('test-artwork', OPERATOR);
      const [forOwner, forStaff] = mockPrisma.artwork_evidence.findMany.mock.calls.map(([arg]: any) => arg.where);
      expect(forOwner).toMatchObject({ verification_status: 'verified', visibility: 'public' });
      expect(forStaff).toEqual({ artwork_id: STUB.id });
    });

    it('AW47: only the owner and staff see claims that are not approved', async () => {
      mockPrisma.artworks.findFirst.mockResolvedValue(STUB);
      await svc.listSdgClaims('test-artwork', null);
      await svc.listSdgClaims('test-artwork', OWNER);
      const [forGuest, forOwner] = mockPrisma.artwork_sdg_claims.findMany.mock.calls.map(([arg]: any) => arg.where);
      expect(forGuest.status).toBe('approved');
      expect(forOwner).toEqual({ artwork_id: STUB.id });
    });
  });

  it('AW31: getSalesHistory — queries ownership_transfers via art_lots', async () => {
    mockPrisma.artworks.findFirst.mockResolvedValueOnce(STUB);
    const transfer = { id: BigInt(1), transfer_price_cents: BigInt(100000), currency: 'EUR', channel: 'auction', transferred_at: new Date(), created_at: new Date() };
    mockPrisma.ownership_transfers.findMany.mockResolvedValueOnce([transfer]);
    const result = await svc.getSalesHistory('test-artwork');
    expect(mockPrisma.ownership_transfers.findMany).toHaveBeenCalledTimes(1);
    const arg = mockPrisma.ownership_transfers.findMany.mock.calls[0][0] as any;
    expect(arg.where.art_lots.artwork_id).toEqual(BigInt(1));
    expect(result.data).toHaveLength(1);
  });

  it('AW32: confirmImage — returns confirmed:true and status:processing', async () => {
    mockPrisma.artworks.findFirst.mockResolvedValueOnce(STUB);
    mockPrisma.artworks.update.mockResolvedValueOnce({ ...STUB, primary_image_key: 'quarantine/1/img.jpg' });
    // Key must be in quarantine prefix for this artwork (id=1), userId must match owner (10)
    const result = await svc.confirmImage('test-artwork', OWNER, { key: 'quarantine/1/img.jpg' });
    expect(result.confirmed).toBe(true);
    expect(result.status).toBe('processing');
  });

  it('AW33a: approveImage — non-admin/operator: throws ForbiddenException', async () => {
    await expect(svc.approveImage('test-artwork', 'artist', { approved_key: 'artworks/1/final.jpg' })).rejects.toThrow(ForbiddenException);
  });

  it('AW33b: approveImage — quarantine key rejected', async () => {
    mockPrisma.artworks.findFirst.mockResolvedValueOnce(STUB);
    await expect(svc.approveImage('test-artwork', 'admin', { approved_key: 'quarantine/1/img.jpg' })).rejects.toThrow(BadRequestException);
  });

  it('AW33c: approveImage — admin with permanent key: marks it confirmed', async () => {
    mockPrisma.artworks.findFirst.mockResolvedValueOnce(STUB);
    mockPrisma.artworks.update.mockResolvedValueOnce({ ...STUB, primary_image_key: 'artworks/1/final.jpg', primary_image_status: 'confirmed' });
    const result = await svc.approveImage('test-artwork', 'admin', { approved_key: 'artworks/1/final.jpg' });
    expect(result.approved).toBe(true);
    expect(result.key).toBe('artworks/1/final.jpg');
    const updateCall = mockPrisma.artworks.update.mock.calls[0][0] as any;
    expect(updateCall.data.primary_image_status).toBe('confirmed');
  });

  it('AW33d: getImageUrl — throws ForbiddenException when status is not confirmed', async () => {
    mockPrisma.artworks.findFirst.mockResolvedValueOnce({ ...STUB, primary_image_status: 'processing', primary_image_key: 'quarantine/1/img.jpg' });
    await expect(svc.getImageUrl('test-artwork')).rejects.toThrow(ForbiddenException);
  });

  it('AW33e: getImageUrl — returns presigned URL when status is confirmed', async () => {
    mockPrisma.artworks.findFirst.mockResolvedValueOnce({ ...STUB, primary_image_status: 'confirmed', primary_image_key: 'artworks/1/final.jpg' });
    const result = await svc.getImageUrl('test-artwork');
    expect(result.url).toBeTruthy();
    expect(result.expires_in).toBe(3600);
  });

  it('AW33: listArtLots — returns art lots', async () => {
    mockPrisma.artworks.findFirst.mockResolvedValueOnce(STUB);
    mockPrisma.art_lots.findMany.mockResolvedValueOnce([{ id: BigInt(1), status: 'active' }]);
    const result = await svc.listArtLots('test-artwork');
    expect(result.data).toHaveLength(1);
    const query = mockPrisma.art_lots.findMany.mock.calls.at(-1)![0] as any;
    expect(query.where.status.in).not.toContain('draft');
    expect(query.select).not.toHaveProperty('reserve_price_cents');
  });

  it.each([
    ['listArtLots', (u: any) => svc.listArtLots('test-artwork', u)],
    ['getRights', (u: any) => svc.getRights('test-artwork', u)],
    ['listRevisions', (u: any) => svc.listRevisions('test-artwork', u)],
    ['getSalesHistory', (u: any) => svc.getSalesHistory('test-artwork', u)],
    ['getImageUrl', (u: any) => svc.getImageUrl('test-artwork', u)],
    ['listEvidence', (u: any) => svc.listEvidence('test-artwork', u)],
    ['listSdgClaims', (u: any) => svc.listSdgClaims('test-artwork', u)],
    ['getSdgClaim', (u: any) => svc.getSdgClaim('test-artwork', '1', u)],
  ])('AW33f: %s of a draft is for the owner and staff', async (_name, read) => {
    const draft = { ...STUB, status: 'draft', primary_image_status: 'confirmed', primary_image_key: 'k' };
    for (const viewer of [null, { id: 99, role: 'buyer' }]) {
      mockPrisma.artworks.findFirst.mockResolvedValueOnce(draft);
      await expect(read(viewer)).rejects.toThrow(ForbiddenException);
    }
    for (const viewer of [{ id: 10, role: 'artist' }, { id: 1, role: 'admin' }]) {
      mockPrisma.artworks.findFirst.mockResolvedValueOnce(draft);
      mockPrisma.artwork_sdg_claims.findFirst.mockResolvedValueOnce({ id: 1 });
      await read(viewer); // does not throw
      mockPrisma.artwork_sdg_claims.findFirst.mockReset();
    }
  });

  it('AW34: submitArtwork — non-owner non-admin: throws ForbiddenException', async () => {
    mockPrisma.artworks.findFirst.mockResolvedValueOnce(STUB); // owner_id=10
    await expect(svc.submitArtwork('test-artwork', 99, 'buyer')).rejects.toThrow(ForbiddenException);
    expect(mockPrisma.artworks.update).not.toHaveBeenCalled();
  });

  it('AW35: activateRevision — revision not found: throws NotFoundException', async () => {
    mockPrisma.artworks.findFirst.mockResolvedValueOnce(STUB);
    mockPrisma.artwork_revisions.findFirst.mockResolvedValueOnce(null);
    await expect(svc.activateRevision('test-artwork', 999, 1, 'admin')).rejects.toThrow(NotFoundException);
    expect(mockPrisma.artwork_revisions.update).not.toHaveBeenCalled();
  });

  it('AW36: reviewSdgClaim — claim not found: throws NotFoundException', async () => {
    mockPrisma.artwork_sdg_claims.findFirst.mockResolvedValueOnce(null);
    await expect(svc.reviewSdgClaim('test-artwork', '999', 1, 'admin', { approved: true })).rejects.toThrow(NotFoundException);
    expect(mockPrisma.artwork_sdg_claims.update).not.toHaveBeenCalled();
  });

  it('AW37: getImageUrl — image active but key missing: throws NotFoundException', async () => {
    mockPrisma.artworks.findFirst.mockResolvedValueOnce({ ...STUB, primary_image_status: 'confirmed', primary_image_key: null });
    await expect(svc.getImageUrl('test-artwork')).rejects.toThrow(NotFoundException);
  });

  it('AW38: presignImage — non-owner: throws ForbiddenException', async () => {
    mockPrisma.artworks.findFirst.mockResolvedValueOnce(STUB); // user_id=10
    await expect(svc.presignImage('test-artwork', STRANGER, { filename: 'x.jpg', content_type: 'image/jpeg' }))
      .rejects.toThrow(ForbiddenException);
  });

  it('AW39: presignImage — unsupported MIME type: throws BadRequestException', async () => {
    mockPrisma.artworks.findFirst.mockResolvedValueOnce(STUB);
    await expect(svc.presignImage('test-artwork', OWNER, { filename: 'x.gif', content_type: 'image/gif' }))
      .rejects.toThrow(BadRequestException);
  });

  it('AW40: presignImage — file exceeds 50 MB: throws BadRequestException', async () => {
    mockPrisma.artworks.findFirst.mockResolvedValueOnce(STUB);
    await expect(svc.presignImage('test-artwork', OWNER, { filename: 'x.jpg', content_type: 'image/jpeg', size_bytes: 60 * 1024 * 1024 }))
      .rejects.toThrow(BadRequestException);
  });

  it('AW41: confirmImage — non-owner: throws ForbiddenException', async () => {
    mockPrisma.artworks.findFirst.mockResolvedValueOnce(STUB); // user_id=10
    await expect(svc.confirmImage('test-artwork', STRANGER, { key: 'quarantine/1/img.jpg' }))
      .rejects.toThrow(ForbiddenException);
  });

  it('AW42: confirmImage — missing key or wrong quarantine prefix: throws BadRequestException', async () => {
    mockPrisma.artworks.findFirst.mockResolvedValue(STUB);
    await expect(svc.confirmImage('test-artwork', OWNER, {} as any)).rejects.toThrow(BadRequestException);
    await expect(svc.confirmImage('test-artwork', OWNER, { key: 'quarantine/999/img.jpg' }))
      .rejects.toThrow(BadRequestException);
  });

  it('AW43: approveImage — non-admin/operator: throws ForbiddenException', async () => {
    await expect(svc.approveImage('test-artwork', 'artist', { approved_key: 'artworks/1/final.jpg' }))
      .rejects.toThrow(ForbiddenException);
  });

  it('AW44: approveImage — approved_key starts with quarantine/: throws BadRequestException', async () => {
    mockPrisma.artworks.findFirst.mockResolvedValueOnce(STUB);
    await expect(svc.approveImage('test-artwork', 'admin', { approved_key: 'quarantine/1/img.jpg' }))
      .rejects.toThrow(BadRequestException);
  });

  it('AW45: getImageUrl — image not yet active: throws ForbiddenException', async () => {
    mockPrisma.artworks.findFirst.mockResolvedValueOnce({ ...STUB, primary_image_status: 'processing', primary_image_key: 'quarantine/1/img.jpg' });
    await expect(svc.getImageUrl('test-artwork')).rejects.toThrow(ForbiddenException);
  });
});
