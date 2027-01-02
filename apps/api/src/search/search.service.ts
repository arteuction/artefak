import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ARTWORK_FIELDS, artworkView, MEDIUMS } from '../artwork/artwork-view';
import { ArtworkService } from '../artwork/artwork.service';
import { schemaOrg } from '../artwork/museum-formats';
import { oneOf, optionalText, optionalWhole } from '../common/input';
import { PrismaService } from '../prisma.service';

type Filter = 'q' | 'medium' | 'sdg' | 'min_price' | 'max_price' | 'sort';
export type SearchQuery = { [K in Filter]?: unknown } & { page?: number; perPage?: number };

/** What the work costs now: the fixed price of its open lot, else the starting bid. */
const PRICE = Prisma.sql`(SELECT MIN(COALESCE(l.buy_now_price_cents, l.starting_bid_cents)) FROM art_lots l
  WHERE l.artwork_id = a.id AND l.status IN ('active', 'scheduled'))`;

const ORDER = {
  newest: Prisma.sql`a.created_at DESC, a.id DESC`,
  // Works without a price come last in both directions.
  price_asc: Prisma.sql`${PRICE} IS NULL, ${PRICE}, a.id DESC`,
  price_desc: Prisma.sql`${PRICE} IS NULL, ${PRICE} DESC, a.id DESC`,
};

/** A number in the address arrives as text. */
const count = (value: unknown, field: string, min: number, max?: number) =>
  optionalWhole(typeof value === 'string' && /^\d{1,15}$/.test(value) ? Number(value) : value, field, min, max);

/**
 * Search in the public catalogue. It reads the artworks themselves through the full-text index of MariaDB,
 * so a change is visible at once and there is no second list that could fall behind.
 */
@Injectable()
export class SearchService {
  constructor(private readonly prisma: PrismaService, private readonly artworks: ArtworkService) {}

  async searchArtworks({ page = 1, perPage = 20, ...query }: SearchQuery = {}) {
    const q = optionalText(typeof query.q === 'string' ? query.q.trim() : query.q, 'q', 200);
    const sdg = count(query.sdg, 'sdg', 1, 17);
    const [min, max] = [count(query.min_price, 'min_price', 0), count(query.max_price, 'max_price', 0)];
    const order = ORDER[query.sort ? oneOf(query.sort, 'sort', ['newest', 'price_asc', 'price_desc']) : 'newest'];

    const conditions = [Prisma.sql`a.status = 'listed' AND a.deleted_at IS NULL`];
    if (query.medium) conditions.push(Prisma.sql`a.medium = ${oneOf(query.medium, 'medium', MEDIUMS)}`);
    // Signs such as + * " are operators there, and a wrong one is an error. Only words are searched.
    if (q) conditions.push(Prisma.sql`MATCH(a.title, a.description) AGAINST (${q.replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ')} IN BOOLEAN MODE)`);
    if (sdg !== null) conditions.push(Prisma.sql`EXISTS (SELECT 1 FROM artwork_sdg_claims c WHERE c.artwork_id = a.id AND c.sdg_number = ${sdg} AND c.status = 'approved')`);
    if (min !== null) conditions.push(Prisma.sql`${PRICE} >= ${min}`);
    if (max !== null) conditions.push(Prisma.sql`${PRICE} <= ${max}`);
    const where = Prisma.join(conditions, ' AND ');

    const [found, [{ total }]] = await Promise.all([
      this.prisma.$queryRaw<{ id: bigint }[]>`SELECT a.id FROM artworks a WHERE ${where} ORDER BY ${order} LIMIT ${perPage} OFFSET ${(page - 1) * perPage}`,
      this.prisma.$queryRaw<[{ total: bigint }]>`SELECT COUNT(*) AS total FROM artworks a WHERE ${where}`,
    ]);
    const rows = await this.prisma.artworks.findMany({ where: { id: { in: found.map(({ id }) => id) } }, select: ARTWORK_FIELDS });
    const byId = new Map(rows.map((row) => [row.id, artworkView(row)]));

    return {
      data: found.flatMap(({ id }) => byId.get(id) ?? []),
      meta: { current_page: page, last_page: Math.max(1, Math.ceil(Number(total) / perPage)), per_page: perPage, total: Number(total) },
    };
  }

  async getArtwork(idOrSlug: string) {
    const { id } = await this.artworks.getListed(idOrSlug);
    const { artwork_sdg_claims: claims, ...artwork } = await this.prisma.artworks.findUniqueOrThrow({
      where: { id },
      select: { ...ARTWORK_FIELDS, artwork_sdg_claims: { where: { status: 'approved' }, select: { sdg_number: true }, orderBy: { sdg_number: 'asc' } } },
    });
    return { data: artworkView(artwork), schema_org: schemaOrg(artwork, claims.map((claim) => claim.sdg_number)) };
  }
}
