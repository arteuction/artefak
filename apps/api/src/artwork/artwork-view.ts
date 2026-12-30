/** The shape of an artwork in every list and page (Laravel ArtworkData). */
import { randomBytes } from 'node:crypto';
import { UnprocessableEntityException } from '@nestjs/common';
import type { artworks_medium, Prisma } from '@prisma/client';
import { flag, oneOf, optionalText, optionalWhole, text } from '../common/input';
import { slugify } from '../library/book-content.service';

export const MEDIUMS: artworks_medium[] = ['painting', 'sculpture', 'photography', 'digital', 'nft', 'mixed', 'other'];

export const WITH_ARTIST = {
  users: { select: { id: true, name: true, artist_profiles_artist_profiles_user_idTousers: { select: { slug: true, status: true } } } },
} satisfies Prisma.artworksInclude;

export const ARTWORK_FIELDS = {
  id: true, title: true, slug: true, status: true, medium: true, dimensions: true, year_created: true, description: true,
  is_original: true, edition_number: true, edition_total: true, created_at: true, updated_at: true,
  image_derivatives: true, primary_image_status: true, ...WITH_ARTIST,
} satisfies Prisma.artworksSelect;

interface Row {
  image_derivatives: string | null;
  users: { id: bigint; name: string; artist_profiles_artist_profiles_user_idTousers: { slug: string; status: string } | null };
}

/** The WebP copies by size: `thumb`, `medium` and `large`. The database stores them as JSON text. */
export function imageCopies(stored: string | null): Record<string, string> | null {
  try {
    const copies = JSON.parse(stored ?? 'null');
    return copies && typeof copies === 'object' && !Array.isArray(copies) ? copies : null;
  } catch { return null; }
}

export function artworkView<T extends Row>({ users, image_derivatives, ...artwork }: T) {
  const profile = users.artist_profiles_artist_profiles_user_idTousers;
  return {
    ...artwork,
    // Only an approved artist has a page to link to.
    artist: { id: users.id, name: users.name, profile_slug: profile?.status === 'approved' ? profile.slug : null },
    image_derivatives: imageCopies(image_derivatives),
  };
}

/** Reads the fields that the artist may change. Fields that were not sent stay out of the result. `stored` is the artwork before a change. */
export function artworkInput(dto: Record<string, unknown> = {}, stored?: { edition_number: number | null; edition_total: number | null }) {
  const data: Prisma.artworksUncheckedUpdateInput = {};
  const set = <K extends keyof typeof data>(field: K, read: (value: unknown, name: string) => (typeof data)[K]) => {
    if (dto[field] !== undefined) data[field] = read(dto[field], field);
  };
  set('title', (v, f) => text(v, f, 255));
  // The column cannot be empty. An artist who chose nothing keeps the current value.
  if (dto.medium) data.medium = oneOf(dto.medium, 'medium', MEDIUMS);
  set('dimensions', (v, f) => optionalText(v, f, 200));
  set('description', (v, f) => optionalText(v, f, 15_000)); // TEXT holds 65535 bytes
  set('year_created', (v, f) => optionalWhole(v, f, 1901, 2155)); // the range of the YEAR column
  set('is_original', flag);
  set('edition_number', (v, f) => optionalWhole(v, f, 1, 65_535));
  set('edition_total', (v, f) => optionalWhole(v, f, 1, 65_535));
  if (data.edition_number !== undefined || data.edition_total !== undefined) {
    const { edition_number: number = stored?.edition_number, edition_total: total = stored?.edition_total } = data;
    if (typeof number === 'number' && typeof total === 'number' && number > total)
      throw new UnprocessableEntityException('edition_number must not be more than edition_total.');
  }
  return data;
}

/** A slug that the artist chose must be free. One made from the title gets a random ending, so two works may have the same title. */
export function artworkSlug(chosen: unknown, title: string): string {
  const slug = optionalText(chosen, 'slug', 255);
  if (slug === null) return `${slugify(title).slice(0, 200) || 'artwork'}-${randomBytes(4).toString('hex')}`;
  // A number would be read as an id.
  if (slugify(slug) !== slug || /^\d+$/.test(slug)) throw new UnprocessableEntityException('slug may contain lower case letters, digits and single dashes, and not only digits.');
  return slug;
}

export const ARTWORK_EVIDENCE_TYPES = ['authenticity', 'provenance', 'condition', 'ownership', 'certificate', 'exhibition_history', 'restoration'] as const;
