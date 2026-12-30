import { Injectable, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { flag, oneOf, optionalDay, optionalEmail, optionalText, optionalUrl, text, whole } from '../common/input';
import { filterOf, paged } from '../common/paged';
import { slugify } from '../common/slug';
import { PrismaService } from '../prisma.service';

type Json = Record<string, unknown>;

const TYPES = ['museum', 'gallery', 'university', 'foundation', 'other'] as const;
const RELATIONSHIPS = ['loan', 'deposit', 'permanent_transfer', 'exhibition'] as const;
const FIELDS = {
  id: true, name: true, slug: true, type: true, country_code: true, website_url: true, is_active: true, created_at: true,
} satisfies Prisma.institutionsSelect;
/** The answer to an administrator. */
const ALL_FIELDS = { ...FIELDS, api_endpoint: true, europeana_provider_id: true, contact_email: true, updated_at: true } satisfies Prisma.institutionsSelect;

@Injectable()
export class InstitutionService {
  constructor(private readonly prisma: PrismaService) {}

  /** Public: the institutions that we work with now. */
  async listInstitutions(query: Json = {}) {
    const country = typeof query.country_code === 'string' && query.country_code !== '' ? { country_code: query.country_code } : {};
    return paged(this.prisma.institutions, {
      where: { deleted_at: null, is_active: true, ...filterOf(query, 'type', TYPES), ...country },
      select: FIELDS, orderBy: [{ name: 'asc' }, { id: 'asc' }],
    }, query);
  }

  /** Public: one institution with its works. Our own notes about a work stay inside. */
  async getInstitution(key: string) {
    const id = await this.find(key);
    const { institution_artworks: links, ...institution } = await this.prisma.institutions.findUniqueOrThrow({
      where: { id },
      select: {
        ...FIELDS, contact_email: true,
        institution_artworks: {
          where: { artworks: { deleted_at: null, status: { notIn: ['draft', 'archived'] } } }, orderBy: { id: 'asc' },
          select: { relationship: true, start_date: true, end_date: true, artworks: { select: { id: true, title: true, slug: true } } },
        },
      },
    });
    return { ...institution, artworks: links.map(({ artworks, ...link }) => ({ ...artworks, ...link })) };
  }

  async createInstitution(dto: Json) {
    const data = newInstitution(dto);
    return unique(this.prisma.institutions.create({ data, select: ALL_FIELDS }));
  }

  async updateInstitution(key: string, dto: Json) {
    const data = institutionFields(dto);
    const id = await this.find(key);
    return unique(this.prisma.institutions.update({ where: { id }, data: { ...data, updated_at: new Date() }, select: ALL_FIELDS }));
  }

  async attachArtwork(key: string, dto: Json) {
    const link = {
      artwork_id: BigInt(whole(dto?.artwork_id, 'artwork_id', 1)), relationship: oneOf(dto.relationship, 'relationship', RELATIONSHIPS),
      start_date: optionalDay(dto.start_date, 'start_date'),
    };
    const rest = { end_date: optionalDay(dto.end_date, 'end_date'), notes: optionalText(dto.notes, 'notes', 1000) };
    if (link.start_date && rest.end_date && rest.end_date < link.start_date) throw new UnprocessableEntityException('end_date must not be before start_date.');
    const institution_id = await this.find(key);
    if (!await this.prisma.artworks.findFirst({ where: { id: link.artwork_id, deleted_at: null }, select: { id: true } }))
      throw new UnprocessableEntityException('artwork_id: this work does not exist.');
    // The unique key of the table does not see two rows without a date as the same.
    if (await this.prisma.institution_artworks.findFirst({ where: { institution_id, ...link }, select: { id: true } })) throw new UnprocessableEntityException(LINKED);
    const now = new Date();
    return unique(this.prisma.institution_artworks.create({
      data: { institution_id, ...link, ...rest, created_at: now, updated_at: now },
      select: { id: true, institution_id: true, artwork_id: true, relationship: true, start_date: true, end_date: true, notes: true },
    }), LINKED);
  }

  /** By slug first, because a name of digits makes a slug of digits. */
  private async find(key: string): Promise<bigint> {
    const row = await this.prisma.institutions.findFirst({ where: { slug: key, deleted_at: null }, select: { id: true } })
      ?? (/^\d{1,18}$/.test(key) ? await this.prisma.institutions.findFirst({ where: { id: BigInt(key), deleted_at: null }, select: { id: true } }) : null);
    if (!row) throw new NotFoundException(`Institution ${key} not found`);
    return row.id;
  }
}

const LINKED = 'This work is already linked in the same way from the same day.';

async function unique<T>(write: Promise<T>, message = 'Another institution has this name or this Europeana number.'): Promise<T> {
  try { return await write; } catch (error: any) {
    if (error?.code === 'P2002') throw new UnprocessableEntityException(message);
    throw error;
  }
}

/** Also for a partner who gets a key for our API at the same time. */
export function newInstitution(dto: Json) {
  const name = text(dto?.name, 'name', 255);
  const type = oneOf(dto.type, 'type', TYPES);
  const slug = slugify(name).slice(0, 100);
  if (!slug) throw new UnprocessableEntityException('name must have a letter or a digit.');
  const now = new Date();
  return { ...institutionFields(dto), name, type, slug, created_at: now, updated_at: now };
}

/** The fields that were sent. The slug stays when the name changes, because other pages link to it. */
function institutionFields(dto: Json = {}) {
  const data: Prisma.institutionsUpdateInput = {};
  const set = <K extends keyof typeof data>(field: K, read: (value: unknown, name: string) => (typeof data)[K]) => {
    if (dto?.[field] !== undefined) data[field] = read(dto[field], field);
  };
  set('name', (v, f) => text(v, f, 255));
  set('type', (v, f) => oneOf(v, f, TYPES));
  set('country_code', (v, f) => {
    const code = optionalText(v, f, 10)?.toUpperCase() ?? null;
    if (code !== null && !/^[A-Z]{2}$/.test(code)) throw new UnprocessableEntityException('country_code must have two letters, such as BG.');
    return code;
  });
  set('website_url', (v, f) => optionalUrl(v, f, 512));
  set('api_endpoint', (v, f) => optionalUrl(v, f, 512));
  set('europeana_provider_id', (v, f) => optionalText(v, f, 255));
  set('contact_email', (v, f) => optionalEmail(v, f, 255));
  set('is_active', flag);
  return data as Pick<Prisma.institutionsUncheckedCreateInput, 'country_code' | 'website_url' | 'api_endpoint' | 'europeana_provider_id' | 'contact_email' | 'is_active'>;
}
