import type { Prisma, PrismaClient } from '@prisma/client';
import { NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { PUBLIC_LOT_STATUSES } from '../art-lot/lot-rules';
import { imageCopies } from '../artwork/artwork-view';
import { whole } from '../common/input';
import { idOf, paged } from '../common/paged';

type Db = Pick<PrismaClient, 'watchlist' | 'artworks' | 'auctionItem' | 'art_lots'>;

/** Laravel stores the model class as the type. Both applications read the same rows. */
const CLASSES = { artwork: 'App\\Models\\Artwork', auction_item: 'App\\Models\\AuctionItem', art_lot: 'App\\Models\\ArtLot' } as const;
type Watched = keyof typeof CLASSES;
const NAMES = Object.fromEntries(Object.entries(CLASSES).map(([name, model]) => [model, name])) as Record<string, Watched>;

/** A work that visitors can see. */
const SHOWN = { deleted_at: null, status: { notIn: ['draft', 'archived'] } } satisfies Prisma.artworksWhereInput;
/** What everybody may see of each kind. */
const PUBLIC = {
  artwork: SHOWN,
  auction_item: { auction: { status: { not: 'draft' } }, art_lots: { artworks: SHOWN } },
  art_lot: { status: { in: [...PUBLIC_LOT_STATUSES] }, artworks: SHOWN },
} satisfies { artwork: Prisma.artworksWhereInput; auction_item: Prisma.AuctionItemWhereInput; art_lot: Prisma.art_lotsWhereInput };

export function watchedClass(subjectType: unknown): string {
  if (typeof subjectType !== 'string' || !Object.hasOwn(CLASSES, subjectType))
    throw new UnprocessableEntityException(`subject_type must be one of: ${Object.keys(CLASSES).join(', ')}.`);
  return CLASSES[subjectType as Watched];
}

const WORK = { select: { id: true, title: true, slug: true, image_derivatives: true } } as const;
const work = <T extends { image_derivatives: string | null }>({ image_derivatives, ...artwork }: T) => ({ ...artwork, image_derivatives: imageCopies(image_derivatives) });

/** What somebody watches, with its title. `subject` is null when it was deleted or is not public (any more). `subject_type` and `subject_id` ask about one thing. */
export async function watchlistPage(db: Db, userId: number, query: Record<string, unknown>) {
  const only = { ...(query.subject_type !== undefined ? { subject_type: watchedClass(query.subject_type) } : {}), ...idOf(query, 'subject_id') };
  const { data, meta } = await paged<{ id: bigint; subject_type: string; subject_id: bigint; created_at: Date | null }>(db.watchlist, {
    where: { user_id: BigInt(userId), ...only }, select: { id: true, subject_type: true, subject_id: true, created_at: true }, orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
  }, query);
  const ids = (name: Watched) => ({ in: data.filter((row) => row.subject_type === CLASSES[name]).map((row) => row.subject_id) });
  const [artworks, items, lots] = await Promise.all([
    db.artworks.findMany({ where: { id: ids('artwork'), ...PUBLIC.artwork }, select: { ...WORK.select, status: true } }),
    db.auctionItem.findMany({
      where: { id: ids('auction_item'), ...PUBLIC.auction_item },
      select: { id: true, lot_number: true, status: true, auction: { select: { id: true, title: true, slug: true } }, art_lots: { select: { artworks: WORK } } },
    }),
    db.art_lots.findMany({
      where: { id: ids('art_lot'), ...PUBLIC.art_lot }, select: { id: true, status: true, sale_mode: true, buy_now_price_cents: true, currency: true, artworks: WORK },
    }),
  ]);
  const subjects: Record<Watched, { id: bigint }[]> = {
    artwork: artworks.map(work),
    auction_item: items.map(({ art_lots, ...item }) => ({ ...item, artwork: work(art_lots.artworks) })),
    art_lot: lots.map(({ artworks: artwork, ...lot }) => ({ ...lot, artwork: work(artwork) })),
  };
  return {
    data: data.map((row) => {
      const name = NAMES[row.subject_type];
      return { ...row, subject_type: name ?? row.subject_type, subject: (name && subjects[name].find((subject) => subject.id === row.subject_id)) ?? null };
    }),
    meta,
  };
}

/** Watching the same thing twice returns the first entry. What is not public does not exist here either. */
export async function watch(db: Db, userId: number, subjectType: unknown, subjectId: unknown) {
  const subject_type = watchedClass(subjectType);
  const id = BigInt(whole(subjectId, 'subject_id', 1));
  const select = { id: true };
  const subject = subjectType === 'artwork' ? await db.artworks.findFirst({ where: { id, ...PUBLIC.artwork }, select })
    : subjectType === 'art_lot' ? await db.art_lots.findFirst({ where: { id, ...PUBLIC.art_lot }, select })
    : await db.auctionItem.findFirst({ where: { id, ...PUBLIC.auction_item }, select });
  if (!subject) throw new NotFoundException(`${subjectType} ${subjectId} not found`);

  const key = { user_id: BigInt(userId), subject_type, subject_id: id };
  const now = new Date();
  const save = () => db.watchlist.upsert({
    where: { user_id_subject_type_subject_id: key }, create: { ...key, created_at: now, updated_at: now }, update: {},
    select: { id: true, subject_type: true, subject_id: true, created_at: true },
  });
  const row = await save().catch((error) => { // two clicks at once: the other one has just saved it
    if (error?.code !== 'P2002') throw error;
    return save();
  });
  return { ...row, subject_type: subjectType };
}
