import { Injectable, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { flag, optionalText, optionalWhole, text } from '../common/input';
import { paged } from '../common/paged';
import { publicBook } from '../library/book-access';
import { byIdOrSlug, slugify } from '../common/slug';
import { WITH_AUTHORS } from '../library/library.service';
import { PrismaService } from '../prisma.service';

type Json = Record<string, any>;
const PUBLISHED = { status: 'published' as const, deleted_at: null };
const COUNT = { _count: { select: { book_category_book: { where: { books: PUBLISHED } } } } };
const ORDER = [{ sort_order: 'asc' as const }, { id: 'asc' as const }];

/** Two-level (or deeper) tree of library categories. Counts include only published books. */
@Injectable()
export class BookCategoryService {
  constructor(private readonly prisma: PrismaService) {}

  async listCategories() {
    const roots = await this.prisma.book_categories.findMany({
      where: { is_active: true, parent_id: null }, orderBy: ORDER,
      include: { ...COUNT, other_book_categories: { where: { is_active: true }, orderBy: ORDER, include: COUNT } },
    });
    return { data: roots.map(shown) };
  }

  async getCategory(key: string) {
    const category = await this.prisma.book_categories.findFirst({
      where: { ...byIdOrSlug(key), is_active: true },
      include: {
        ...COUNT, other_book_categories: { where: { is_active: true }, orderBy: ORDER, include: COUNT },
        book_categories: { select: { id: true, slug: true, name: true } },
      },
    });
    if (!category) throw new NotFoundException(`Category ${key} not found`);
    const { book_categories: parent, ...rest } = category;
    return { ...shown(rest), parent };
  }

  async getCategoryBooks(key: string, page = 1, perPage = 20) {
    const category = await this.prisma.book_categories.findFirst({ where: { ...byIdOrSlug(key), is_active: true }, select: { id: true } });
    if (!category) throw new NotFoundException(`Category ${key} not found`);
    const result = await paged(this.prisma.book, {
      where: { ...PUBLISHED, book_category_book: { some: { book_category_id: category.id } } },
      include: WITH_AUTHORS, orderBy: [{ is_featured: 'desc' }, { created_at: 'desc' }, { id: 'desc' }],
    }, { page, per_page: perPage });
    return { ...result, data: result.data.map(publicBook) };
  }

  // ── Staff ──────────────────────────────────────────────────────────────────

  async create(dto: Json) {
    const name = text(dto?.name, 'name', 120);
    const slug = optionalText(dto.slug, 'slug', 100) ?? slugify(name).slice(0, 100);
    if (!slug) throw new UnprocessableEntityException('slug is required.');
    const fields = await this.fields(dto);
    const now = new Date();
    return this.unique(() => this.prisma.book_categories.create({ data: { ...fields, name, slug, is_active: true, created_at: now, updated_at: now } }));
  }

  async update(key: string, dto: Json) {
    const category = await this.any(key);
    const data = {
      ...(await this.fields(dto, category.id)),
      ...(dto?.name === undefined ? {} : { name: text(dto.name, 'name', 120) }),
      ...(dto?.slug === undefined ? {} : { slug: text(dto.slug, 'slug', 100) }),
      ...(dto?.is_active === undefined ? {} : { is_active: flag(dto.is_active, 'is_active') }),
    };
    return this.unique(() => this.prisma.book_categories.update({ where: { id: category.id }, data: { ...data, updated_at: new Date() } }));
  }

  /** Hides the category. Its books stay. */
  async deactivate(key: string) {
    const { id } = await this.any(key);
    await this.prisma.book_categories.update({ where: { id }, data: { is_active: false, updated_at: new Date() } });
    return { deactivated: true };
  }

  private async any(key: string) {
    const category = await this.prisma.book_categories.findFirst({ where: byIdOrSlug(key), select: { id: true } });
    if (!category) throw new NotFoundException(`Category ${key} not found`);
    return category;
  }

  private async fields(dto: Json = {}, ownId?: bigint) {
    const parent = optionalWhole(dto.parent_id, 'parent_id', 1);
    // A category under itself, directly or through its children, would disappear from the tree.
    for (let next = parent === null ? null : BigInt(parent); next !== null;) {
      if (next === ownId) throw new UnprocessableEntityException('A category cannot be its own parent.');
      const row: { parent_id: bigint | null } | null = await this.prisma.book_categories.findUnique({ where: { id: next }, select: { parent_id: true } });
      if (!row) throw new UnprocessableEntityException('parent_id does not exist.');
      next = row.parent_id;
    }
    return {
      ...(dto.description === undefined ? {} : { description: optionalText(dto.description, 'description', 1000) }),
      ...(dto.parent_id === undefined ? {} : { parent_id: parent === null ? null : BigInt(parent) }),
      ...(dto.sort_order == null ? {} : { sort_order: optionalWhole(dto.sort_order, 'sort_order', 0, 65_535)! }),
    };
  }

  private async unique<T>(write: () => Promise<T>): Promise<T> {
    try { return await write(); } catch (err: any) {
      if (err?.code === 'P2002') throw new UnprocessableEntityException('This slug is already used.');
      throw err;
    }
  }
}

function shown({ _count, other_book_categories: children, ...category }: any): Json {
  return { ...category, book_count: _count.book_category_book, ...(children ? { children: children.map(shown) } : {}) };
}
