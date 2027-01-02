import { ForbiddenException, Injectable, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { nextBidCents } from '../auction/next-bid';
import { flag, optionalText, optionalWhole } from '../common/input';
import { PrismaService } from '../prisma.service';

type Json = Record<string, any>;
export interface Visitor { userId: number | null; ip?: string; userAgent?: string; referrer?: string; language?: string }

const cut = (value: unknown, max: number) => (typeof value === 'string' && value ? value.slice(0, max) : null);

/** The public side of ArtMetro: labels with a QR code next to physical artworks, and walking routes. */
@Injectable()
export class ArtmetroService {
  constructor(private readonly prisma: PrismaService) {}

  /** What a QR code points to. Reading it counts no scan. */
  async artifact(qrToken: string) {
    const artifact = await this.byToken(qrToken);
    const lot = artifact.art_lot_id && await this.prisma.art_lots.findUnique({
      where: { id: artifact.art_lot_id },
      include: {
        artworks: { select: { id: true, title: true, slug: true } },
        auction_items: { where: { auction: { status: { not: 'draft' } } }, orderBy: { id: 'desc' }, take: 1, include: { auction: { include: { auction_rulesets: true } } } },
      },
    });
    if (!lot) return { artifact: { ...label(artifact), sale: null }, artwork: await this.labelled(artifact) };

    const [item] = lot.auction_items;
    const best = item && (await this.prisma.bid.aggregate({ where: { auction_item_id: item.id, status: { in: ['accepted', 'won'] } }, _max: { amount_cents: true } }))._max.amount_cents;
    return {
      artifact: { ...label(artifact), sale: {
        lot_id: lot.id, status: lot.status, sale_mode: lot.sale_mode, currency: lot.currency,
        buy_now_price_cents: lot.buy_now_price_cents, buy_now_expires_at: lot.buy_now_expires_at,
        auction_item: item ? {
          id: item.id, status: item.status, current_bid_cents: best ?? null,
          next_bid_cents: nextBidCents(best ?? null, {
            startingBidCents: lot.starting_bid_cents, itemIncrementCents: item.bid_increment_cents,
            rulesetIncrementCents: item.auction.auction_rulesets?.default_bid_increment_cents ?? null,
          }),
          ends_at: item.auction.ends_at,
        } : null,
      } },
      artwork: lot.artworks,
    };
  }

  async recordScan(qrToken: string, visitor: Visitor, dto: Json = {}) {
    const artifact = await this.byToken(qrToken);
    await this.prisma.artmetro_artifact_scans.create({ data: {
      artifact_id: artifact.id, user_id: visitor.userId === null ? null : BigInt(visitor.userId),
      referrer: cut(dto?.referrer ?? visitor.referrer, 500), campaign: cut(dto?.campaign, 120), locale: cut(dto?.locale ?? visitor.language, 10),
      ip_address: cut(visitor.ip, 45), user_agent: cut(visitor.userAgent, 500), scanned_at: new Date(),
    } });
    return { artifact: label(artifact) };
  }

  async recordVisit(artifactId: number, userId: number | null, dto: Json = {}) {
    const did = (field: string) => (dto?.[field] == null ? false : flag(dto[field], field));
    const data = {
      session_id: optionalText(dto?.session_id, 'session_id', 64),
      time_on_page_seconds: optionalWhole(dto?.time_on_page_seconds, 'time_on_page_seconds', 0, 65_535) ?? 0, // the range of the column
      video_watched: did('video_watched'), ar_launched: did('ar_launched'), bid_clicked: did('bid_clicked'),
    };
    const { id } = await this.byId(artifactId);
    await this.prisma.artmetro_visits.create({ data: { ...data, artifact_id: id, user_id: userId === null ? null : BigInt(userId), visited_at: new Date() } });
    return { ok: true };
  }

  /** Staff, or a gallery at the venue of the exhibition, choose which lot a label sells. Null removes it. */
  async linkLot(artifactId: number, user: { id: number; role: string }, dto: Json) {
    if (dto?.art_lot_id === undefined) throw new UnprocessableEntityException('art_lot_id is required. Send null to remove the lot.');
    const lotId = optionalWhole(dto.art_lot_id, 'art_lot_id', 1);
    const artifact = await this.byId(artifactId);
    if (user.role !== 'admin' && user.role !== 'operator') {
      const member = await this.prisma.gallery_staff.findFirst({
        where: { user_id: BigInt(user.id), status: 'active', galleries: { venue_id: artifact.exhibitions.venue_id, status: 'active' } }, select: { id: true },
      });
      if (!member) throw new ForbiddenException('Gallery staff or admin required.');
    }
    if (lotId !== null) {
      const lot = await this.prisma.art_lots.findUnique({ where: { id: BigInt(lotId) }, select: { status: true } });
      if (lot?.status !== 'active') throw new UnprocessableEntityException(lot ? `The lot must be active (status: ${lot.status}).` : 'art_lot_id does not exist.');
    }
    return this.prisma.artmetro_artifacts.update({
      where: { id: artifact.id }, data: { art_lot_id: lotId === null ? null : BigInt(lotId), updated_at: new Date() }, select: { id: true, art_lot_id: true, title: true },
    });
  }

  async routes() {
    const routes = await this.prisma.artmetro_routes.findMany({ where: { is_published: true }, orderBy: [{ title: 'asc' }, { id: 'asc' }], include: { _count: { select: { artmetro_route_stops: true } } } });
    return { routes: routes.map(({ _count, ...route }) => ({ ...outline(route), stops_count: _count.artmetro_route_stops })) };
  }

  async route(id: number) {
    const route = await this.prisma.artmetro_routes.findFirst({
      where: { id: BigInt(id), is_published: true },
      include: { artmetro_route_stops: { orderBy: [{ sort_order: 'asc' }, { id: 'asc' }], include: { venues: { include: { geo_localities: { select: { name: true } } } } } } },
    });
    if (!route) throw new NotFoundException('Route not found.');
    return { route: { ...outline(route), description: route.description, stops: route.artmetro_route_stops.map(({ sort_order, notes, venues: venue }) => ({
      sort_order, notes, venue: { id: venue.id, name: venue.name, slug: venue.slug, type: venue.type, locality: venue.geo_localities.name },
    })) } };
  }

  /** The artwork that a label describes before it is for sale. */
  private labelled(artifact: { sellable_type: string | null; sellable_id: bigint | null }) {
    if (artifact.sellable_type !== 'App\\Models\\Artwork' || artifact.sellable_id === null) return null;
    return this.prisma.artworks.findFirst({ where: { id: artifact.sellable_id, status: { notIn: ['draft', 'archived'] }, deleted_at: null }, select: { id: true, title: true, slug: true } });
  }

  private async byToken(qrToken: string) {
    const artifact = await this.prisma.artmetro_artifacts.findFirst({ where: { qr_token: qrToken, is_active: true, deleted_at: null }, include: { exhibitions: { select: { title: true } } } });
    if (!artifact) throw new NotFoundException('Artifact not found.');
    return artifact;
  }

  private async byId(id: number) {
    const artifact = await this.prisma.artmetro_artifacts.findFirst({ where: { id: BigInt(id), deleted_at: null }, include: { exhibitions: { select: { venue_id: true } } } });
    if (!artifact) throw new NotFoundException('Artifact not found.');
    return artifact;
  }
}

const label = (a: Json) => ({ id: a.id, title: a.title, description: a.description, ar_model_url: a.ar_model_url, exhibition: { id: a.exhibition_id, title: a.exhibitions.title } });
const outline = (r: Json) => ({ id: r.id, title: r.title, slug: r.slug, difficulty: r.difficulty, walking_distance_km: r.walking_distance_km, accessible: r.accessible });
