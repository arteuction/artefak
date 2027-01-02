import { ForbiddenException, NotFoundException } from '@nestjs/common';
import type { Book, Prisma } from '@prisma/client';
import type { PrismaService } from '../prisma.service';

export const isLibraryStaff = (role: string) => role === 'admin' || role === 'operator';

/** Books are addressed by id, as in Laravel, or by slug, as the frontend does. */
export const byIdOrSlug = (key: string) => (/^\d{1,18}$/.test(key) ? { id: BigInt(key) } : { slug: key });

export async function findBook(db: Prisma.TransactionClient | PrismaService, key: string, publishedOnly = false): Promise<Book> {
  const book = await db.book.findFirst({ where: { ...byIdOrSlug(key), deleted_at: null, ...(publishedOnly ? { status: 'published' } : {}) } });
  if (!book) throw new NotFoundException(`Book "${key}" not found`);
  return book;
}

export function assertManages(book: { owner_id: bigint }, user: { id: number; role: string }): void {
  if (!isLibraryStaff(user.role) && book.owner_id !== BigInt(user.id))
    throw new ForbiddenException('Only the owner of the book or staff can do this.');
}

const HIDDEN = ['access_password', 'embed_code', 'review_note', 'reviewed_by', 'reviewed_at', 'deleted_at', 'owner_id', 'authors'] as const;

/** What the public sees of a book, in the shape of Laravel. Laravel also shows the access password. */
export function publicBook(book: any): Record<string, any> {
  const shown: Record<string, unknown> = { ...book };
  for (const field of HIDDEN) delete shown[field];
  return {
    ...shown,
    book_authors: (book.authors ?? []).map((a: any) => ({
      id: a.id, book_id: a.book_id, author_id: a.author_id, share_bps: a.share_bps, sort_order: a.sort_order,
      author: a.author ? { id: a.author.id, name: a.author.name } : null,
    })),
  };
}
