import { ForbiddenException, Injectable, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { ARTWORK_FIELDS, artworkView } from '../artwork/artwork-view';
import { oneOf, optionalText, text, whole } from '../common/input';
import { byIdOrSlug, freshSlug } from '../common/slug';
import { PrismaService } from '../prisma.service';

export interface CollectionsQuery { page?: number; perPage?: number }
type Viewer = { id: number } | null;

/** `unlisted`: whoever has the address may open it, but it stands in no list. */
const VISIBILITIES = ['private', 'unlisted', 'public'] as const;
const HIDDEN = ['draft', 'archived'] as const;
const FIELDS = {
  id: true, title: true, slug: true, description: true, cover_image_url: true, visibility: true, created_at: true, updated_at: true,
} satisfies Prisma.collectionsSelect;

/** Works that somebody put together. A collection says nothing about who owns them: that is in ownership_transfers. */
@Injectable()
export class CollectionService {
  constructor(private readonly prisma: PrismaService) {}

  /** The public collections of everybody. */
  listPublicCollections(query: CollectionsQuery = {}) {
    return collectionsPage(this.prisma, { visibility: 'public' }, null, query);
  }

  async getCollection(key: string, viewer: Viewer) {
    const { collection_artworks: items, users: owner, ...collection } = await this.visible(key, viewer);
    return { ...collection, owner, artworks: items.map(({ artworks, position, note }) => ({ ...artworkView(artworks), position, note })) };
  }

  async getCollectionArtworks(key: string, viewer: Viewer) {
    return (await this.getCollection(key, viewer)).artworks;
  }

  /** Private, unless the person chooses something else. */
  async createCollection(userId: number, dto: Record<string, unknown>) {
    const title = text(dto?.title, 'title', 200);
    const now = new Date();
    return this.prisma.collections.create({
      data: {
        owner_id: BigInt(userId), title, slug: freshSlug(title, 'collection'),
        description: optionalText(dto.description, 'description', 5000),
        visibility: dto.visibility == null ? 'private' : oneOf(dto.visibility, 'visibility', VISIBILITIES),
        created_at: now, updated_at: now,
      },
      select: FIELDS,
    });
  }

  async updateCollection(key: string, userId: number, dto: Record<string, unknown> = {}) {
    const data = {
      ...(dto?.title !== undefined && { title: text(dto.title, 'title', 200) }),
      ...(dto?.description !== undefined && { description: optionalText(dto.description, 'description', 5000) }),
      ...(dto?.visibility !== undefined && { visibility: oneOf(dto.visibility, 'visibility', VISIBILITIES) }),
    };
    const id = await this.own(key, userId);
    return this.prisma.collections.update({ where: { id }, data: { ...data, updated_at: new Date() }, select: FIELDS }).catch(justDeleted);
  }

  async deleteCollection(key: string, userId: number) {
    await this.prisma.collections.deleteMany({ where: { id: await this.own(key, userId) } });
    return { deleted: true };
  }

  /** The work goes to the end. Adding it again changes nothing. */
  async addArtwork(key: string, userId: number, dto: Record<string, unknown>) {
    const artworkId = BigInt(whole(dto?.artwork_id, 'artwork_id', 1));
    const note = optionalText(dto.note, 'note', 500);
    const id = await this.own(key, userId);
    if (!await this.prisma.artworks.findFirst({ where: { id: artworkId, ...worksFor({ id: userId }) }, select: { id: true } }))
      throw new UnprocessableEntityException('artwork_id: this work does not exist.');
    const { _max: { position } } = await this.prisma.collection_artworks.aggregate({ where: { collection_id: id }, _max: { position: true } });
    const now = new Date();
    try {
      await this.prisma.collection_artworks.create({ data: { collection_id: id, artwork_id: artworkId, position: (position ?? 0) + 1, note, created_at: now, updated_at: now } });
    } catch (error: any) {
      if (error?.code !== 'P2002') justDeleted(error); // otherwise it is in the collection already
    }
    return { added: true };
  }

  /** By id or slug of the work. A work that is not there any more is no error. */
  async removeArtwork(key: string, userId: number, artwork: string) {
    await this.prisma.collection_artworks.deleteMany({ where: { collection_id: await this.own(key, userId), artworks: byIdOrSlug(artwork) } });
    return { deleted: true };
  }

  private async visible(key: string, viewer: Viewer) {
    const byId = /^\d{1,18}$/.test(key);
    const collection = await this.prisma.collections.findFirst({
      where: byIdOrSlug(key),
      select: {
        ...FIELDS, owner_id: true, users: { select: { id: true, name: true } },
        collection_artworks: {
          where: { artworks: worksFor(viewer) }, orderBy: [{ position: 'asc' }, { id: 'asc' }],
          select: { position: true, note: true, artworks: { select: ARTWORK_FIELDS } },
        },
      },
    });
    const own = collection && viewer?.id === Number(collection.owner_id);
    // Numbers can be guessed, so an unlisted collection opens only with its slug.
    if (!collection || (!own && (collection.visibility === 'private' || (byId && collection.visibility !== 'public'))))
      throw new NotFoundException(`Collection "${key}" not found`);
    return collection;
  }

  /** The number of a collection of this person. Nobody else changes it, not even an administrator. */
  private async own(key: string, userId: number): Promise<bigint> {
    const collection = await this.prisma.collections.findFirst({ where: byIdOrSlug(key), select: { id: true, owner_id: true, visibility: true } });
    const own = collection?.owner_id === BigInt(userId);
    if (!collection || (!own && collection.visibility !== 'public')) throw new NotFoundException(`Collection "${key}" not found`);
    if (!own) throw new ForbiddenException();
    return collection.id;
  }
}

/** Another request deleted the collection or the work after it was looked up. */
function justDeleted(error: { code?: string }): never {
  throw error?.code === 'P2025' || error?.code === 'P2003' ? new NotFoundException('This was deleted a moment ago.') : error;
}

/** One page of collections, with the number of works that the viewer can see in each. */
export async function collectionsPage(prisma: PrismaService, where: Prisma.collectionsWhereInput, viewer: Viewer, { page = 1, perPage = 20 }: CollectionsQuery) {
  const [rows, total] = await prisma.$transaction([
    prisma.collections.findMany({
      where, orderBy: [{ created_at: 'desc' }, { id: 'desc' }], skip: (page - 1) * perPage, take: perPage,
      select: { ...FIELDS, _count: { select: { collection_artworks: { where: { artworks: worksFor(viewer) } } } } },
    }),
    prisma.collections.count({ where }),
  ]);
  return {
    data: rows.map(({ _count, ...row }) => ({ ...row, artworks_count: _count.collection_artworks })),
    meta: { current_page: page, last_page: Math.max(1, Math.ceil(total / perPage)), per_page: perPage, total },
  };
}

/** Drafts and archived works are only for their artist. */
const worksFor = (viewer: Viewer): Prisma.artworksWhereInput => ({
  deleted_at: null,
  OR: [{ status: { notIn: [...HIDDEN] } }, ...(viewer ? [{ user_id: BigInt(viewer.id) }] : [])],
});
