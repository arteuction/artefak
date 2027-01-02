import { AsyncLocalStorage } from 'node:async_hooks';
import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { Observable } from 'rxjs';
import type { PrismaService } from '../prisma.service';

/** The models that have an activity log, and the fields it keeps. The same as in Laravel, and of an artwork everything that its page shows. */
const LOGGED = {
  artworks:  { type: 'Artwork', log: 'artwork', table: 'artworks', fields: ['title', 'slug', 'medium', 'status', 'primary_image_status', 'description', 'dimensions', 'year_created', 'primary_image_key'] },
  art_lots:  { type: 'ArtLot',  log: 'art_lot', table: 'art_lots', fields: ['status', 'sale_mode', 'split_profile_key', 'reserve_price_cents', 'buy_now_price_cents'] },
  auction:   { type: 'Auction', log: 'auction', table: 'auctions', fields: ['title', 'status', 'starts_at', 'ends_at'] },
  galleries: { type: 'Gallery', log: 'gallery', table: 'galleries', fields: ['name', 'slug', 'type', 'status'] },
} as const;

type Tx = Prisma.TransactionClient;

const actor = new AsyncLocalStorage<number | null>();

/** Remembers who sent a request, so that the log can name them. Jobs and webhooks have nobody. */
@Injectable()
export class ActorInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const id = context.getType() === 'http' ? context.switchToHttp().getRequest().user?.id ?? null : null;
    return new Observable((subscriber) => actor.run(id, () => next.handle().subscribe(subscriber)));
  }
}

/**
 * Every write to one of these models goes through here (activity-log.spec.ts checks that). `write` must
 * use the client that it gets. The change and its log entry are saved together, or not at all.
 */
export async function logged<T>(db: Tx | PrismaService, model: keyof typeof LOGGED, id: bigint, write: (tx: Tx) => Promise<T>): Promise<T> {
  return inTransaction(db, async (tx) => {
    const before = await read(tx, model, id);
    const result = await write(tx);
    const after = await read(tx, model, id);
    const changed = Object.keys(after).filter((field) => after[field] !== before[field]);
    if (changed.length > 0) {
      const only = (row: Record<string, unknown>) => Object.fromEntries(changed.map((field) => [field, row[field]]));
      await store(tx, model, id, 'updated', { attributes: only(after), old: only(before) });
    }
    return result;
  });
}

/** As `logged`, for a new row. */
export async function loggedCreate<T extends { id: bigint }>(db: Tx | PrismaService, model: keyof typeof LOGGED, write: (tx: Tx) => Promise<T>): Promise<T> {
  return inTransaction(db, async (tx) => {
    const result = await write(tx);
    await store(tx, model, result.id, 'created', { attributes: await read(tx, model, result.id) });
    return result;
  });
}

function inTransaction<T>(db: Tx | PrismaService, work: (tx: Tx) => Promise<T>): Promise<T> {
  // Inside a transaction Prisma has no $transaction, and we take part in the one that runs.
  return typeof (db as PrismaService).$transaction === 'function'
    ? (db as PrismaService).$transaction(work, { isolationLevel: 'ReadCommitted' })
    : work(db as Tx);
}

/**
 * The logged fields as they are in JSON, with dates as Laravel writes them. The row is locked, so that
 * a change that somebody else saves at the same moment is not logged under this person's name.
 */
async function read(tx: Tx, model: keyof typeof LOGGED, id: bigint): Promise<Record<string, unknown>> {
  const { table, fields } = LOGGED[model];
  const [row = {}] = await tx.$queryRaw<Record<string, unknown>[]>`SELECT ${Prisma.raw(fields.join(', '))} FROM ${Prisma.raw(table)} WHERE id = ${id} FOR UPDATE`;
  return Object.fromEntries(Object.entries(row).map(([field, value]) => [
    field, value instanceof Date ? value.toISOString().replace('Z', '000Z') : typeof value === 'bigint' ? Number(value) : value,
  ]));
}

async function store(tx: Tx, model: keyof typeof LOGGED, id: bigint, event: 'created' | 'updated', changes: object): Promise<void> {
  const now = new Date(); const causer = actor.getStore() ?? null;
  await tx.activity_log.create({
    data: {
      log_name: LOGGED[model].log, description: event, event, subject_type: `App\\Models\\${LOGGED[model].type}`, subject_id: id,
      causer_type: causer === null ? null : 'App\\Models\\User', causer_id: causer === null ? null : BigInt(causer),
      attribute_changes: JSON.stringify(changes), properties: '[]', created_at: now, updated_at: now,
    },
  });
}
