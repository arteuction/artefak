import { Injectable, NotFoundException, ForbiddenException, BadRequestException, UnprocessableEntityException } from '@nestjs/common';
import { recordAudit } from '../admin/audit';
import { logged, loggedCreate } from '../common/activity-log';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma.service';
import { assertNothingOpen, assertPageFree, assertSameEdition, belongsToBuyers, PUBLIC_LOT_STATUSES } from '../art-lot/lot-rules';
import type { PublicArtwork } from './museum-formats';
import { ARTWORK_EVIDENCE_TYPES, ARTWORK_FIELDS, artworkInput, artworkSlug, artworkView, MEDIUMS, WITH_ARTIST } from './artwork-view';
import { moment, oneOf, optionalDay, optionalText, optionalWhole, text, whole } from '../common/input';
import { containing } from '../common/paged';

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

type Json = Record<string, unknown>;

const REVISION_REASONS = ['initial', 'correction', 'restoration_documented', 'attribution_updated', 'provenance_expanded', 'certificate_added'] as const;

/** A name from the SPDX list, such as CC-BY-4.0. It goes into the formats for museums, which only know those. */
function licence(value: unknown): string | null {
  const name = optionalText(value, 'license_spdx', 100);
  if (name !== null && !/^[A-Za-z0-9][A-Za-z0-9.+-]*(\s+WITH\s+[A-Za-z0-9][A-Za-z0-9.+-]*)?$/.test(name)) throw new UnprocessableEntityException('license_spdx must be a name such as CC-BY-4.0.');
  return name;
}

const HIDDEN_STATUSES = ['draft', 'archived'];
const isStaff = (user: Viewer | null) => user?.role === 'admin' || user?.role === 'operator';
const canEdit = (artwork: { user_id: bigint }, user: Viewer | null) =>
  isStaff(user) || (user !== null && Number(artwork.user_id) === user.id);

@Injectable()
export class ArtworkService {
  constructor(private readonly prisma: PrismaService) {}

  async listArtworks(query: ArtworksQuery = {}) {
    const { status, medium, artist_id: artistId, search = query.q, page = 1, perPage = 20 } = query;
    const skip = (page - 1) * perPage;

    const where: Record<string, unknown> = { deleted_at: null, status: { notIn: HIDDEN_STATUSES } };
    if (status) where['status'] = HIDDEN_STATUSES.includes(status) ? { in: [] } : oneOf(status, 'status', ['listed', 'in_auction', 'sold']);
    if (medium) where['medium'] = oneOf(medium, 'medium', MEDIUMS);
    if (artistId) where['user_id'] = /^\d{1,18}$/.test(artistId) ? BigInt(artistId) : { in: [] };
    if (search) where['title'] = containing(String(search));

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
  async getEditableArtwork(idOrSlug: string, userId: number, role: string) {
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
    return this.saved(() => loggedCreate(this.prisma, 'artworks', (tx) => tx.artworks.create({
      data: { medium: 'other', ...data, title, slug: artworkSlug(dto.slug, title), user_id: BigInt(userId), status: 'draft', created_at: now, updated_at: now },
      select: ARTWORK_FIELDS,
    })));
  }

  async updateArtwork(idOrSlug: string, userId: number, role: string, dto: Record<string, unknown>) {
    const artwork = await this.getEditableArtwork(idOrSlug, userId, role);
    const fields = artworkInput(dto, artwork);
    return this.saved(() => this.prisma.$transaction(async (db) => {
      await assertSameEdition(db, artwork.id, fields);
      if (!isStaff({ id: userId, role })) await assertPageFree(db, artwork.id, fields);
      return logged(db, 'artworks', artwork.id, (tx) => tx.artworks.update({
        where: { id: artwork.id }, data: { ...fields, updated_at: new Date() }, select: ARTWORK_FIELDS,
      }));
    }, { isolationLevel: 'ReadCommitted' }));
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
    return logged(this.prisma, 'artworks', artwork.id, (tx) => tx.artworks.update({
      where: { id: artwork.id },
      data: { status: 'listed', updated_at: new Date() },
      select: { id: true, status: true, updated_at: true },
    }));
  }

  /** Takes a work off the website. Its artist can do that before anybody has got it, and the staff always, with a reason. */
  async archiveArtwork(idOrSlug: string, user: Viewer, dto: Record<string, unknown> = {}) {
    const { id } = await this.getEditableArtwork(idOrSlug, user.id, user.role);
    const reason = isStaff(user) ? text(dto?.reason, 'reason', 1000) : optionalText(dto?.reason, 'reason', 1000);
    return this.prisma.$transaction(async (tx) => {
      await assertNothingOpen(tx, id);
      const { status } = await tx.artworks.findUniqueOrThrow({ where: { id }, select: { status: true } });
      if (HIDDEN_STATUSES.includes(status)) throw new UnprocessableEntityException('The work is not on the website.');
      if (!isStaff(user) && await tx.ownership_transfers.count({ where: { art_lots: { artwork_id: id } } }))
        throw new UnprocessableEntityException('The work belongs to somebody else, and its page shows where it comes from. Please write to us.');
      await recordAudit(tx, user.id, 'Artwork', id, 'artwork.archived', { reason, from: status });
      return this.changeStatus(tx, id, 'archived');
    }, { isolationLevel: 'ReadCommitted' });
  }

  /** Back as a draft, or as sold when somebody has it. What the staff took away only the staff brings back. */
  async restoreArtwork(idOrSlug: string, user: Viewer) {
    const { id } = await this.getEditableArtwork(idOrSlug, user.id, user.role);
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM artworks WHERE id = ${id} FOR UPDATE`;
      const { status } = await tx.artworks.findUniqueOrThrow({ where: { id }, select: { status: true } });
      if (status !== 'archived') throw new UnprocessableEntityException('The work was not taken off the website.');
      const last = await tx.admin_audit_log.findFirst({ where: { subject_type: 'App\\Models\\Artwork', subject_id: id, action: 'artwork.archived' }, orderBy: { id: 'desc' }, select: { actor_id: true } });
      if (!isStaff(user) && last?.actor_id !== BigInt(user.id)) throw new ForbiddenException('Our staff took this work off the website. Please write to us.');
      const sold = await belongsToBuyers(tx, id);
      await recordAudit(tx, user.id, 'Artwork', id, 'artwork.restored');
      return this.changeStatus(tx, id, sold ? 'sold' : 'draft');
    }, { isolationLevel: 'ReadCommitted' });
  }

  private changeStatus(db: Prisma.TransactionClient, id: bigint, status: 'archived' | 'draft' | 'sold') {
    return logged(db, 'artworks', id, (tx) => tx.artworks.update({ where: { id }, data: { status, updated_at: new Date() }, select: { id: true, status: true, updated_at: true } }));
  }

  /** Guests and users see only verified public evidence; staff see all. */
  async listEvidence(idOrSlug: string, user: Viewer | null = null) {
    const artwork = await this.getVisibleArtwork(idOrSlug, user);
    return this.prisma.artwork_evidence.findMany({
      where: { artwork_id: artwork.id, ...(isStaff(user) ? {} : { verification_status: 'verified', visibility: 'public' }) },
      select: { id: true, type: true, issuer: true, issued_at: true, verification_status: true, visibility: true, created_at: true, ...(isStaff(user) && { document_path: true, notes: true }) },
      orderBy: [{ issued_at: 'desc' }, { id: 'desc' }],
    });
  }

  async createEvidence(idOrSlug: string, userId: number, role: string, dto: Record<string, unknown>) {
    const artwork = await this.getEditableArtwork(idOrSlug, userId, role);
    const now = new Date();
    return this.prisma.artwork_evidence.create({
      data: {
        artwork_id: artwork.id,
        type: oneOf(dto?.type, 'type', ARTWORK_EVIDENCE_TYPES),
        issuer: optionalText(dto.issuer, 'issuer', 200),
        issued_at: optionalDay(dto.issued_at, 'issued_at'),
        document_path: optionalText(dto.document_path, 'document_path', 500),
        notes: optionalText(dto.notes, 'notes', 2000),
        created_at: now, updated_at: now,
      },
      select: { id: true, type: true, issuer: true, issued_at: true, verification_status: true, created_at: true },
    });
  }

  /** Others see only approved claims; the owner and staff see all. */
  async listSdgClaims(idOrSlug: string, user: Viewer | null = null) {
    const artwork = await this.getVisibleArtwork(idOrSlug, user);
    return this.prisma.artwork_sdg_claims.findMany({
      where: { artwork_id: artwork.id, ...(canEdit(artwork, user) ? {} : { status: 'approved' }) },
      select: { id: true, sdg_number: true, status: true, created_at: true },
      orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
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
      select: { id: true, rights_statement: true, license_spdx: true, resale_royalty_bps: true, provenance: true },
    });
    return {
      artwork_id:       artwork.id,
      rights_statement: row?.rights_statement ?? null,
      license_spdx:     row?.license_spdx     ?? null,
      resale_royalty_bps: row?.resale_royalty_bps ?? null,
      provenance:       row?.provenance        ?? null,
    };
  }

  /** The owner or an admin, not operators (Laravel RightsController). */
  async updateRights(idOrSlug: string, userId: number, role: string, dto: Json) {
    const artwork = await this.getArtwork(idOrSlug);
    if (role !== 'admin' && Number(artwork.user_id) !== userId) throw new ForbiddenException('Only the artist or an admin may update rights.');
    const data = {
      ...(dto?.rights_statement !== undefined && { rights_statement: optionalText(dto.rights_statement, 'rights_statement', 512) }),
      ...(dto?.license_spdx !== undefined && { license_spdx: licence(dto.license_spdx) }),
      ...(dto?.resale_royalty_bps !== undefined && { resale_royalty_bps: optionalWhole(dto.resale_royalty_bps, 'resale_royalty_bps', 0, 5000) }),
      ...(dto?.provenance !== undefined && { provenance: optionalText(dto.provenance, 'provenance', 255) }),
    };
    const updated = await logged(this.prisma, 'artworks', artwork.id, (tx) => tx.artworks.update({
      where: { id: artwork.id }, data: { ...data, updated_at: new Date() },
      select: { id: true, rights_statement: true, license_spdx: true, resale_royalty_bps: true, provenance: true, updated_at: true },
    }));
    return { artwork_id: artwork.id, ...updated };
  }

  async listRevisions(idOrSlug: string, user: Viewer | null = null) {
    const artwork = await this.getVisibleArtwork(idOrSlug, user);
    return this.prisma.artwork_revisions.findMany({
      where: { artwork_id: artwork.id },
      select: { id: true, artwork_id: true, version: true, status: true, reason: true, created_at: true },
      orderBy: [{ version: 'desc' }],
    });
  }

  /** A record of the work as it was described at one time. A sale refers to it. */
  async createRevision(idOrSlug: string, userId: number, role: string, dto: Json) {
    const artwork = await this.getEditableArtwork(idOrSlug, userId, role);
    const data = {
      title: text(dto?.title, 'title', 255), reason: oneOf(dto.reason, 'reason', REVISION_REASONS),
      year_created: optionalWhole(dto.year_created, 'year_created', 1000, 2100), medium: optionalText(dto.medium, 'medium', 200),
      dimensions_notes: optionalText(dto.dimensions_notes, 'dimensions_notes', 200), description: optionalText(dto.description, 'description', 15_000),
      edition_info: optionalText(dto.edition_info, 'edition_info', 100),
    };
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM artworks WHERE id = ${artwork.id} FOR UPDATE`; // two people at once would take the same version
      const last = await tx.artwork_revisions.findFirst({ where: { artwork_id: artwork.id }, orderBy: [{ version: 'desc' }], select: { version: true } });
      const now = new Date();
      return tx.artwork_revisions.create({
        data: { ...data, artwork_id: artwork.id, revised_by: BigInt(userId), version: (last?.version ?? 0) + 1, status: 'draft', created_at: now, updated_at: now },
      });
    }, { isolationLevel: 'ReadCommitted' });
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

  /**
   * How the work serves one of the 17 goals of the United Nations. There is one claim for each goal: sending it again
   * replaces the text, and staff must look at it again, also when they had approved the old one.
   */
  async createSdgClaim(idOrSlug: string, userId: number, role: string, dto: Json) {
    const artwork = await this.getEditableArtwork(idOrSlug, userId, role);
    const sdg_number = whole(dto?.sdg_number, 'sdg_number', 1, 17);
    const now = new Date();
    const claim = {
      rationale: text(dto.rationale, 'rationale', 5000), evidence: optionalText(dto.evidence, 'evidence', 5000),
      status: 'pending' as const, reviewed_by: null, reviewed_at: null, review_note: null, updated_at: now,
    };
    const save = () => this.prisma.artwork_sdg_claims.upsert({
      where: { artwork_id_sdg_number: { artwork_id: artwork.id, sdg_number } },
      create: { artwork_id: artwork.id, sdg_number, ...claim, created_at: now }, update: claim,
      select: { id: true, sdg_number: true, rationale: true, evidence: true, status: true, created_at: true, updated_at: true },
    });
    return save().catch((error) => { // the first claim for this goal was sent twice at once: replace the other one
      if (error?.code !== 'P2002') throw error;
      return save();
    });
  }

  /** A claim of this artwork. Others see it only after it was approved. */
  async getSdgClaim(artworkIdOrSlug: string, claimId: number, user: Viewer | null = null) {
    const artwork = await this.getVisibleArtwork(artworkIdOrSlug, user);
    const claim = await this.prisma.artwork_sdg_claims.findFirst({
      where: { id: BigInt(claimId), artwork_id: artwork.id, ...(canEdit(artwork, user) ? {} : { status: 'approved' }) },
    });
    if (!claim) throw new NotFoundException(`SDG claim ${claimId} not found`);
    if (canEdit(artwork, user)) return claim;
    const { id, artwork_id, sdg_number, rationale, status, created_at } = claim; // not the review and its evidence
    return { id, artwork_id, sdg_number, rationale, status, created_at };
  }

  /**
   * Staff decide once. The artist reads the note and can send a better text. They can also do that while somebody reads
   * the old one, so the reviewer sends the `updated_at` of the text that they have read.
   */
  async reviewSdgClaim(artworkIdOrSlug: string, claimId: number, userId: number, role: string, dto: Json) {
    if (role !== 'admin' && role !== 'operator') throw new ForbiddenException();
    const decision = oneOf(dto?.decision, 'decision', ['approved', 'rejected']);
    const review_note = optionalText(dto.review_note, 'review_note', 2000);
    const read = dto.updated_at == null ? null : moment(dto.updated_at, 'updated_at');
    const artwork = await this.getArtwork(artworkIdOrSlug);
    const id = BigInt(claimId);
    return this.prisma.$transaction(async (tx) => {
      const now = new Date();
      const { count } = await tx.artwork_sdg_claims.updateMany({
        where: { id, artwork_id: artwork.id, status: 'pending', ...(read && { updated_at: read }) }, data: { status: decision, reviewed_by: BigInt(userId), reviewed_at: now, review_note, updated_at: now },
      });
      const claim = await tx.artwork_sdg_claims.findFirst({ where: { id, artwork_id: artwork.id } });
      if (!claim) throw new NotFoundException(`SDG claim ${claimId} not found`);
      if (count === 0) throw new UnprocessableEntityException(claim.status === 'pending' ? 'The text was changed after you read it. Please read it again.' : `The claim is already '${claim.status}'.`);
      await recordAudit(tx, userId, 'ArtworkSdgClaim', id, `sdg_claim.${decision}`, { sdg_number: claim.sdg_number, artwork_id: Number(artwork.id) });
      return claim;
    });
  }

  async getSalesHistory(artworkIdOrSlug: string, user: Viewer | null = null) {
    const artwork = await this.getVisibleArtwork(artworkIdOrSlug, user);
    const data = await this.prisma.ownership_transfers.findMany({
      where: { art_lots: { artwork_id: artwork.id } },
      select: {
        id: true, transfer_price_cents: true, currency: true, channel: true,
        transferred_at: true, created_at: true, art_lot_id: true, auction_item_id: true, sell_now_offer_id: true,
      },
      orderBy: [{ transferred_at: 'desc' }, { id: 'desc' }],
    });
    // A work that came back after a refund was not sold. See OwnershipTransferService.returnWork.
    const returned = new Set(data.filter((row) => row.channel === 'private' && (row.auction_item_id ?? row.sell_now_offer_id) !== null).map((row) => row.art_lot_id));
    return { data: data.filter((row) => !returned.has(row.art_lot_id)).map(({ art_lot_id: _lot, auction_item_id: _item, sell_now_offer_id: _offer, ...row }) => row) };
  }

  async listArtLots(artworkIdOrSlug: string, user: Viewer | null = null) {
    const artwork = await this.getVisibleArtwork(artworkIdOrSlug, user);

    const data = await this.prisma.art_lots.findMany({
      // Lots that are not announced yet are between the seller and the staff. The reserve price stays secret even then.
      where: { artwork_id: artwork.id, ...(canEdit(artwork, user) ? {} : { status: { in: [...PUBLIC_LOT_STATUSES] } }) },
      select: {
        id: true, sale_mode: true, status: true, starting_bid_cents: true, buy_now_price_cents: true, currency: true,
        estimate_low_cents: true, estimate_high_cents: true, published_at: true, closed_at: true, buy_now_expires_at: true,
        consignor_id: true, consignments: { select: { owner_id: true } },
        auction_items: {
          where: { auction: { status: { in: ['published', 'live'] } } }, orderBy: { id: 'desc' }, take: 1,
          select: { status: true, auction: { select: { id: true, title: true, starts_at: true, ends_at: true, status: true } } },
        },
      },
      orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
    });
    return {
      data: data.map(({ consignor_id, consignments: consignment, auction_items: [item], ...lot }) => ({
        ...lot, auction: item ? { ...item.auction, item_status: item.status } : null,
        // The reader sells it, or somebody sells it for them. Who the seller is stays out of the answer.
        own: user !== null && [consignor_id, consignment?.owner_id].includes(BigInt(user.id)),
      })),
    };
  }
}
