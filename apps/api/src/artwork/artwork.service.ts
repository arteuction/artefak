import { Injectable, NotFoundException, ForbiddenException, BadRequestException, UnprocessableEntityException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma.service';
import { S3Service } from '../s3/s3.service';
import { PUBLIC_LOT_STATUSES } from '../art-lot/lot-rules';
import type { PublicArtwork } from './museum-formats';
import { ARTWORK_FIELDS, artworkInput, artworkSlug, artworkView, MEDIUMS, WITH_ARTIST } from './artwork-view';
import { oneOf } from '../common/input';

export interface ArtworksQuery {
  status?: string;
  medium?: string;
  artist_id?: string;
  /** Part of the title. `search` is the name that the website uses, `q` that of Laravel. */
  search?: string;
  q?: string;
  page?: number;
  perPage?: number;
}

export interface Viewer { id: number; role: string }

const HIDDEN_STATUSES = ['draft', 'archived'];
const isStaff = (user: Viewer | null) => user?.role === 'admin' || user?.role === 'operator';
const canEdit = (artwork: { user_id: bigint }, user: Viewer | null) =>
  isStaff(user) || (user !== null && Number(artwork.user_id) === user.id);

@Injectable()
export class ArtworkService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly s3: S3Service,
  ) {}

  async listArtworks(query: ArtworksQuery = {}) {
    const { status, medium, artist_id: artistId, search = query.q, page = 1, perPage = 20 } = query;
    const skip = (page - 1) * perPage;

    const where: Record<string, unknown> = { deleted_at: null, status: { notIn: HIDDEN_STATUSES } };
    if (status) where['status'] = HIDDEN_STATUSES.includes(status) ? { in: [] } : oneOf(status, 'status', ['listed', 'in_auction', 'sold']);
    if (medium) where['medium'] = oneOf(medium, 'medium', MEDIUMS);
    if (artistId) where['user_id'] = /^\d{1,18}$/.test(artistId) ? BigInt(artistId) : { in: [] };
    if (search) where['title'] = { contains: String(search) };

    const [data, total] = await this.prisma.$transaction([
      this.prisma.artworks.findMany({
        where,
        select: ARTWORK_FIELDS,
        orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
        skip,
        take: perPage,
      }),
      this.prisma.artworks.count({ where }),
    ]);

    return {
      data: data.map(artworkView),
      meta: {
        current_page: page,
        last_page: Math.max(1, Math.ceil(total / perPage)),
        per_page: perPage,
        total,
      },
    };
  }

  /** Drafts and archived works are visible only to their owner and staff. `user` is null for guests. */
  async getVisibleArtwork(idOrSlug: string, user: Viewer | null) {
    const artwork = await this.getArtwork(idOrSlug);
    if (HIDDEN_STATUSES.includes(artwork.status) && !canEdit(artwork, user)) throw new ForbiddenException();
    return artwork;
  }

  /** The owner, admins and operators may change an artwork (Laravel ArtworkPolicy). */
  private async getEditableArtwork(idOrSlug: string, userId: number, role: string) {
    const artwork = await this.getArtwork(idOrSlug);
    if (!canEdit(artwork, { id: userId, role })) throw new ForbiddenException();
    return artwork;
  }

  /** The artwork for its page. Others do not learn where the original image is stored. */
  async showArtwork(idOrSlug: string, user: Viewer | null) {
    const { id } = await this.getVisibleArtwork(idOrSlug, user);
    const { primary_image_key, ...artwork } = await this.prisma.artworks.findUniqueOrThrow({ where: { id }, include: WITH_ARTIST });
    return { ...artworkView(artwork), ...(canEdit(artwork, user) ? { primary_image_key } : {}) };
  }

  async getArtwork(idOrSlug: string) {
    const byId = /^\d+$/.test(idOrSlug)
      ? await this.prisma.artworks.findFirst({ where: { id: BigInt(idOrSlug), deleted_at: null } })
      : null;

    const artwork = byId ?? await this.prisma.artworks.findFirst({
      where: { slug: idOrSlug, deleted_at: null },
    });

    if (!artwork) throw new NotFoundException(`Artwork "${idOrSlug}" not found`);
    return artwork;
  }

  async createArtwork(userId: number, dto: Record<string, unknown>) {
    const { title, ...data } = artworkInput({ ...dto, title: dto?.title ?? null }) as Prisma.artworksUncheckedCreateInput;
    const now = new Date();
    return this.saved(() => this.prisma.artworks.create({
      data: { medium: 'other', ...data, title, slug: artworkSlug(dto.slug, title), user_id: BigInt(userId), status: 'draft', created_at: now, updated_at: now },
      select: ARTWORK_FIELDS,
    }));
  }

  async updateArtwork(idOrSlug: string, userId: number, role: string, dto: Record<string, unknown>) {
    const artwork = await this.getEditableArtwork(idOrSlug, userId, role);
    return this.saved(() => this.prisma.artworks.update({
      where: { id: artwork.id }, data: { ...artworkInput(dto, artwork), updated_at: new Date() }, select: ARTWORK_FIELDS,
    }));
  }

  private async saved<T extends Parameters<typeof artworkView>[0]>(write: () => Promise<T>) {
    try {
      return artworkView(await write());
    } catch (err: any) {
      if (err?.code === 'P2002') throw new UnprocessableEntityException('This slug is already used.');
      throw err;
    }
  }

  async submitArtwork(idOrSlug: string, userId: number, role: string) {
    const artwork = await this.getEditableArtwork(idOrSlug, userId, role);
    if (artwork.status !== 'draft') throw new UnprocessableEntityException('Only draft artworks can be submitted.');
    return this.prisma.artworks.update({
      where: { id: artwork.id },
      data: { status: 'listed', updated_at: new Date() },
      select: { id: true, status: true, updated_at: true },
    });
  }

  /** Guests and users see only verified public evidence; staff see all. */
  async listEvidence(idOrSlug: string, user: Viewer | null = null) {
    const artwork = await this.getVisibleArtwork(idOrSlug, user);
    return this.prisma.artwork_evidence.findMany({
      where: { artwork_id: artwork.id, ...(isStaff(user) ? {} : { verification_status: 'verified', visibility: 'public' }) },
      select: { id: true, type: true, issuer: true, verification_status: true, visibility: true, created_at: true },
      orderBy: [{ created_at: 'desc' }],
    });
  }

  async createEvidence(idOrSlug: string, userId: number, role: string, dto: { type: string; issuer?: string; notes?: string }) {
    const artwork = await this.getEditableArtwork(idOrSlug, userId, role);
    return this.prisma.artwork_evidence.create({
      data: {
        artwork_id: artwork.id,
        type: dto.type as any,
        issuer: dto.issuer ?? null,
        notes: dto.notes ?? null,
      },
      select: { id: true, type: true, issuer: true, verification_status: true, created_at: true },
    });
  }

  /** Others see only approved claims; the owner and staff see all. */
  async listSdgClaims(idOrSlug: string, user: Viewer | null = null) {
    const artwork = await this.getVisibleArtwork(idOrSlug, user);
    return this.prisma.artwork_sdg_claims.findMany({
      where: { artwork_id: artwork.id, ...(canEdit(artwork, user) ? {} : { status: 'approved' }) },
      select: { id: true, sdg_number: true, status: true, created_at: true },
      orderBy: [{ created_at: 'desc' }],
    });
  }

  /** A listed artwork for public formats. Everything else is hidden from them. */
  async getListed(idOrSlug: string): Promise<PublicArtwork> {
    const { id, status } = await this.getArtwork(idOrSlug);
    if (status !== 'listed') throw new NotFoundException(`Artwork "${idOrSlug}" not found`);
    return this.prisma.artworks.findUniqueOrThrow({
      where: { id },
      select: {
        id: true, slug: true, title: true, medium: true, description: true, year_created: true, license_spdx: true, rights_statement: true,
        primary_image_status: true, image_derivatives: true, users: { select: { name: true } },
      },
    });
  }

  async getRights(idOrSlug: string, user: Viewer | null = null) {
    const artwork = await this.getVisibleArtwork(idOrSlug, user);
    const row = await this.prisma.artworks.findUnique({
      where: { id: artwork.id },
      select: { id: true, rights_statement: true, license_spdx: true, provenance: true },
    });
    return {
      artwork_id:       artwork.id,
      rights_statement: row?.rights_statement ?? null,
      license_spdx:     row?.license_spdx     ?? null,
      provenance:       row?.provenance        ?? null,
    };
  }

  /** The owner or an admin, not operators (Laravel RightsController). */
  async updateRights(idOrSlug: string, userId: number, role: string, dto: { rights_statement?: string; license_spdx?: string; provenance?: string }) {
    const artwork = await this.getArtwork(idOrSlug);
    if (role !== 'admin' && Number(artwork.user_id) !== userId) throw new ForbiddenException('Only the artist or an admin may update rights.');
    const updated = await this.prisma.artworks.update({
      where: { id: artwork.id },
      data:  {
        ...(dto.rights_statement !== undefined ? { rights_statement: dto.rights_statement } : {}),
        ...(dto.license_spdx     !== undefined ? { license_spdx:     dto.license_spdx     } : {}),
        ...(dto.provenance       !== undefined ? { provenance:       dto.provenance       } : {}),
      },
      select: { id: true, rights_statement: true, license_spdx: true, provenance: true, updated_at: true },
    });
    return { artwork_id: artwork.id, ...updated };
  }

  async listRevisions(idOrSlug: string, user: Viewer | null = null) {
    const artwork = await this.getVisibleArtwork(idOrSlug, user);
    return this.prisma.artwork_revisions.findMany({
      where: { artwork_id: artwork.id },
      select: { id: true, artwork_id: true, version: true, status: true, reason: true, created_at: true },
      orderBy: [{ created_at: 'desc' }],
    });
  }

  async createRevision(idOrSlug: string, userId: number, role: string, dto: { title: string; version?: number; medium?: string; description?: string; reason?: string }) {
    const artwork = await this.getEditableArtwork(idOrSlug, userId, role);
    const lastRevision = await this.prisma.artwork_revisions.findFirst({ where: { artwork_id: artwork.id }, orderBy: [{ version: 'desc' }] });
    const nextVersion = lastRevision ? Number(lastRevision.version) + 1 : 1;
    return this.prisma.artwork_revisions.create({
      data: {
        artwork_id: artwork.id,
        revised_by: BigInt(userId),
        version: nextVersion,
        title: dto.title,
        medium: dto.medium,
        description: dto.description,
        reason: (dto.reason as any) ?? 'correction',
      },
      select: { id: true, artwork_id: true, version: true, status: true, created_at: true },
    });
  }

  async activateRevision(idOrSlug: string, revisionId: number, userId: number, role: string) {
    const artwork = await this.getEditableArtwork(idOrSlug, userId, role);
    const revision = await this.prisma.artwork_revisions.findFirst({ where: { id: BigInt(revisionId), artwork_id: artwork.id } });
    if (!revision) throw new NotFoundException(`Revision ${revisionId} not found`);
    if (revision.status !== 'draft' && revision.status !== 'active') {
      throw new UnprocessableEntityException(`Cannot activate a revision with status '${revision.status}'.`);
    }
    // An artwork has one active revision, so the previous one is superseded.
    const [, activated] = await this.prisma.$transaction([
      this.prisma.artwork_revisions.updateMany({
        where: { artwork_id: artwork.id, status: 'active', id: { not: revision.id } },
        data: { status: 'superseded', updated_at: new Date() },
      }),
      this.prisma.artwork_revisions.update({
        where: { id: revision.id },
        data: { status: 'active', effective_from: revision.effective_from ?? new Date(), updated_at: new Date() },
        select: { id: true, artwork_id: true, version: true, status: true, updated_at: true },
      }),
    ]);
    return activated;
  }

  async createSdgClaim(idOrSlug: string, userId: number, role: string, dto: { sdg_number: number; rationale: string }) {
    const artwork = await this.getEditableArtwork(idOrSlug, userId, role);
    return this.prisma.artwork_sdg_claims.create({
      data: {
        artwork_id: artwork.id,
        sdg_number: dto.sdg_number,
        rationale: dto.rationale,
        status: 'pending' as any,
      },
      select: { id: true, sdg_number: true, status: true, created_at: true },
    });
  }

  /** A claim of this artwork. Others see it only after it was approved. */
  async getSdgClaim(artworkIdOrSlug: string, claimId: string, user: Viewer | null = null) {
    const artwork = await this.getVisibleArtwork(artworkIdOrSlug, user);
    const claim = await this.prisma.artwork_sdg_claims.findFirst({
      where: { id: parseInt(claimId, 10), artwork_id: artwork.id, ...(canEdit(artwork, user) ? {} : { status: 'approved' }) },
    });
    if (!claim) throw new NotFoundException(`SDG claim ${claimId} not found`);
    if (canEdit(artwork, user)) return claim;
    const { id, artwork_id, sdg_number, rationale, status, created_at } = claim; // not the review and its evidence
    return { id, artwork_id, sdg_number, rationale, status, created_at };
  }

  async reviewSdgClaim(artworkIdOrSlug: string, claimId: string, _userId: number, role: string, dto: { approved: boolean; notes?: string }) {
    if (role !== 'admin' && role !== 'operator') throw new ForbiddenException();
    const artwork = await this.getArtwork(artworkIdOrSlug);
    const claim = await this.prisma.artwork_sdg_claims.findFirst({ where: { id: parseInt(claimId, 10), artwork_id: artwork.id } });
    if (!claim) throw new NotFoundException(`SDG claim ${claimId} not found`);
    return this.prisma.artwork_sdg_claims.update({
      where: { id: claim.id },
      data: { status: (dto.approved ? 'approved' : 'rejected') as any },
      select: { id: true, sdg_number: true, status: true, updated_at: true },
    });
  }

  async getSalesHistory(artworkIdOrSlug: string, user: Viewer | null = null) {
    const artwork = await this.getVisibleArtwork(artworkIdOrSlug, user);
    const data = await this.prisma.ownership_transfers.findMany({
      where: { art_lots: { artwork_id: artwork.id } },
      select: {
        id: true, transfer_price_cents: true, currency: true, channel: true,
        transferred_at: true, created_at: true,
      },
      orderBy: [{ transferred_at: 'desc' }],
    });
    return { data };
  }

  private static readonly ALLOWED_IMAGE_TYPES = new Set([
    'image/jpeg', 'image/png', 'image/webp', 'image/tiff',
  ]);
  private static readonly MAX_IMAGE_SIZE_BYTES = 50 * 1024 * 1024; // 50 MB

  async presignImage(artworkIdOrSlug: string, user: Viewer, dto: { filename: string; content_type: string; size_bytes?: number }) {
    const artwork = await this.getEditableArtwork(artworkIdOrSlug, user.id, user.role);

    if (!ArtworkService.ALLOWED_IMAGE_TYPES.has(dto.content_type)) {
      throw new BadRequestException(
        `Unsupported image type "${dto.content_type}". Allowed: ${[...ArtworkService.ALLOWED_IMAGE_TYPES].join(', ')}`
      );
    }
    if (dto.size_bytes !== undefined && dto.size_bytes > ArtworkService.MAX_IMAGE_SIZE_BYTES) {
      throw new BadRequestException(`Image exceeds 50 MB limit (received ${dto.size_bytes} bytes)`);
    }

    // Upload to a private quarantine prefix — originals are never publicly accessible
    // until content validation (magic bytes, decode check) has passed.
    // See S3_SECURITY_VALIDATION.md for the full quarantine pipeline design.
    const ext = dto.filename.split('.').pop() ?? 'bin';
    const quarantineKey = `quarantine/${String(artwork.id)}/${Date.now()}.${ext}`;
    const upload_url = this.s3.enabled
      ? await this.s3.presignUpload(quarantineKey, dto.content_type)
      : this.s3.stubUploadUrl(quarantineKey);
    return { upload_url, key: quarantineKey, expires_in: 3600 };
  }

  async confirmImage(artworkIdOrSlug: string, user: Viewer, dto: { key: string }) {
    const artwork = await this.getEditableArtwork(artworkIdOrSlug, user.id, user.role);

    // Validate the key belongs to this artwork's quarantine prefix
    if (typeof dto?.key !== 'string' || !dto.key.startsWith(`quarantine/${String(artwork.id)}/`)) {
      throw new BadRequestException('key must be a quarantine key for this artwork');
    }

    // Image is uploaded but not yet verified — status remains pending_verification.
    // It will not be served publicly until approveImage() is called by admin/operator
    // after content validation (magic bytes, decode check).
    await this.prisma.artworks.update({
      where: { id: artwork.id },
      data: {
        primary_image_key: dto.key,
        primary_image_status: 'processing', // quarantine → processing → confirmed
        updated_at: new Date(),
      },
    });
    return { confirmed: true, status: 'processing', updated_at: new Date().toISOString() };
  }

  /**
   * Called by the image-processing worker (or admin override) after content validation.
   * Sets primary_image_key to the permanent (non-quarantine) key and marks it confirmed.
   */
  async approveImage(artworkIdOrSlug: string, role: string, dto: { approved_key: string }) {
    if (role !== 'admin' && role !== 'operator') throw new ForbiddenException('Insufficient permissions');
    const artwork = await this.getArtwork(artworkIdOrSlug);

    // Approved key must be in the permanent artworks/ prefix, not quarantine/
    if (dto.approved_key.startsWith('quarantine/')) {
      throw new BadRequestException('approved_key must be a permanent (non-quarantine) key');
    }

    await this.prisma.artworks.update({
      where: { id: artwork.id },
      data: {
        primary_image_key: dto.approved_key,
        primary_image_status: 'confirmed',
        updated_at: new Date(),
      },
    });
    return { approved: true, key: dto.approved_key, updated_at: new Date().toISOString() };
  }

  /**
   * Returns a presigned GET URL for an artwork image.
   * Refuses if primary_image_status is not 'confirmed' — originals are never
   * publicly accessible before content validation passes.
   */
  async getImageUrl(artworkIdOrSlug: string, user: Viewer | null = null) {
    const artwork = await this.getVisibleArtwork(artworkIdOrSlug, user);

    if (artwork.primary_image_status !== 'confirmed') {
      throw new ForbiddenException('Image is not yet approved for public access');
    }
    if (!artwork.primary_image_key) {
      throw new NotFoundException('No image uploaded for this artwork');
    }

    const url = this.s3.enabled
      ? await this.s3.presignDownload(artwork.primary_image_key)
      : this.s3.stubDownloadUrl(artwork.primary_image_key);
    return { url, expires_in: 3600 };
  }

  async generateDerivatives(artworkIdOrSlug: string, _userId: number, role: string) {
    if (role !== 'admin' && role !== 'operator') throw new ForbiddenException();
    const artwork = await this.getArtwork(artworkIdOrSlug);
    if (!artwork) throw new NotFoundException(`Artwork not found: ${artworkIdOrSlug}`);

    await this.prisma.domain_events.create({
      data: {
        event_type: 'artwork.derivatives_requested',
        aggregate_type: 'artwork',
        aggregate_id: artwork.id,
        idempotency_key: `artwork.derivatives_requested:${String(artwork.id)}:${Date.now()}`,
        payload: JSON.stringify({ artwork_id: Number(artwork.id), slug: artwork.slug }),
        status: 'pending' as any,
        attempt: 0,
        next_attempt_at: new Date(),
      },
    });

    return { queued: true };
  }

  async listArtLots(artworkIdOrSlug: string, user: Viewer | null = null) {
    const artwork = await this.getVisibleArtwork(artworkIdOrSlug, user);

    const data = await this.prisma.art_lots.findMany({
      // Lots that are not announced yet are between the seller and the staff. The reserve price stays secret even then.
      where: { artwork_id: artwork.id, ...(canEdit(artwork, user) ? {} : { status: { in: [...PUBLIC_LOT_STATUSES] } }) },
      select: {
        id: true, sale_mode: true, status: true, starting_bid_cents: true, buy_now_price_cents: true, currency: true,
        estimate_low_cents: true, estimate_high_cents: true, published_at: true, closed_at: true,
      },
      orderBy: [{ created_at: 'desc' }],
    });
    return { data };
  }
}
