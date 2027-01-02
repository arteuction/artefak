import { Injectable, NotFoundException } from '@nestjs/common';
import { ARTWORK_FIELDS, artworkView } from '../artwork/artwork-view';
import { PrismaService } from '../prisma.service';

export interface ArtistsQuery {
  page?: number;
  perPage?: number;
}

@Injectable()
export class ArtistService {
  constructor(private readonly prisma: PrismaService) {}

  async listArtists(query: ArtistsQuery = {}) {
    const { page = 1, perPage = 20 } = query;
    const skip = (page - 1) * perPage;

    const where = { status: 'approved' as const, deleted_at: null };

    const [data, total] = await this.prisma.$transaction([
      this.prisma.artist_profiles.findMany({
        where,
        select: {
          id: true, display_name: true, slug: true, bio: true,
          website: true, instagram_handle: true, status: true, created_at: true,
        },
        orderBy: [{ display_name: 'asc' }, { id: 'asc' }],
        skip,
        take: perPage,
      }),
      this.prisma.artist_profiles.count({ where }),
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

  async getArtist(idOrSlug: string) {
    const byId = /^\d+$/.test(idOrSlug)
      ? await this.prisma.artist_profiles.findUnique({ where: { id: BigInt(idOrSlug) } })
      : null;

    const profile = byId ?? await this.prisma.artist_profiles.findUnique({ where: { slug: idOrSlug } });

    if (!profile || profile.status !== 'approved' || profile.deleted_at) {
      throw new NotFoundException(`Artist "${idOrSlug}" not found`);
    }
    return profile;
  }

  /** The page of an artist: the profile, the works that are for sale and the last auction sales. */
  async showArtist(idOrSlug: string, page = 1) {
    const { id, user_id, display_name, slug, bio, website, instagram_handle } = await this.getArtist(idOrSlug);
    const [artworks, sales] = await Promise.all([
      this.getArtistArtworks(idOrSlug, page),
      this.prisma.auctionItem.findMany({
        where: { status: 'sold', art_lots: { artworks: { user_id, status: 'sold', deleted_at: null } } },
        orderBy: [{ updated_at: 'desc' }, { id: 'desc' }], take: 5,
        select: { id: true, status: true, art_lots: { select: { artworks: { select: { id: true, title: true, slug: true } } } } },
      }),
    ]);
    return {
      profile: { id, display_name, slug, bio, website, instagram_handle },
      artworks,
      recent_sales: sales.map((item) => ({ ...item.art_lots.artworks, auction_item_id: item.id, auction_item_status: item.status })),
    };
  }

  async getArtistArtworks(idOrSlug: string, page = 1, perPage = 20) {
    const artist = await this.getArtist(idOrSlug);
    const skip = (page - 1) * perPage;

    const where = { user_id: artist.user_id, status: 'listed' as const, deleted_at: null }; // as in Laravel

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
}
